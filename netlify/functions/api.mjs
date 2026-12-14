// KUSH — Netlify Function для Telegram, бронирований и платежей.
// Переменные окружения задаются в Netlify: Site configuration → Environment variables
//   TG_BOT_TOKEN   — токен бота от @BotFather
//   TG_ADMIN_ID    — твой chat id (бот скажет его по команде /myid)
//   TG_SECRET      — любая длинная строка, своя, для защиты вебхука и /setup
//   ANTHROPIC_API_KEY — необязательно: ключ Claude API. С ним ИИ разбирает пожелания и отвечает в поддержке
//   BOT_BOOKING    — необязательно: off выключает «Бот бронирует», гости звонят сами
//   AI_MODEL       — необязательно: модель, по умолчанию claude-haiku-5-5
import crypto from "node:crypto";
import { account, change, packs as PACKS, settle, sync, uuid, wallets } from "../lib/wallet.mjs";

const TOKEN = process.env.TG_BOT_TOKEN || "";
const ADMIN = process.env.TG_ADMIN_ID || "";
const SECRET = process.env.TG_SECRET || "";
const AI_KEY = process.env.ANTHROPIC_API_KEY || "";
const YK_SHOP = process.env.YOOKASSA_SHOP_ID || "";
const YK_KEY = process.env.YOOKASSA_SECRET_KEY || "";
// Пакеты должны совпадать с TOKEN_PACKS в index.html: цену считает сервер, а не браузер
async function yk(path, method = "GET", body, requestId = crypto.randomUUID()) {
  const r = await fetch("https://api.yookassa.ru/v3" + path, {
    method,
    headers: {
      Authorization: "Basic " + Buffer.from(YK_SHOP + ":" + YK_KEY).toString("base64"),
      "Content-Type": "application/json",
      "Idempotence-Key": requestId,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = {};
  try { j = await r.json(); } catch (_) {}
  return { ok: r.ok, status: r.status, data: j };
}
const AI_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
const API = (m) => `https://api.telegram.org/bot${TOKEN}/${m}`;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function tg(method, payload) {
  if (!TOKEN) return { ok: false, description: "TG_BOT_TOKEN не задан" };
  try {
    const r = await fetch(API(method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e) };
  }
}

const esc = (s) =>
  String(s == null ? "" : s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
const cut = (s, n) => String(s == null ? "" : s).slice(0, n);

// Проверка подписи Telegram Mini App: данные точно от Telegram и не подделаны
function checkInitData(initData) {
  if (!initData || !TOKEN) return null;
  try {
    const p = new URLSearchParams(initData);
    const hash = p.get("hash");
    if (!hash) return null;
    p.delete("hash");
    const check = [...p.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}=${v}`).join("\n");
    const key = crypto.createHmac("sha256", "WebAppData").update(TOKEN).digest();
    const mine = crypto.createHmac("sha256", key).update(check).digest("hex");
    if (mine.length !== hash.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(mine), Buffer.from(hash))) return null;
    const age = Date.now() / 1000 - Number(p.get("auth_date") || 0);
    if (!(age >= -300 && age < 86400)) return null;
    return JSON.parse(p.get("user") || "null");
  } catch (_) {
    return null;
  }
}

const who = (u) =>
  ({ date: "свидание", friends: "компания друзей", solo: "один" }[u] || "—");

function guestLine(user, tgUser) {
  const parts = [];
  if (user && user.name) parts.push(esc(cut(user.name, 40)));
  if (user && user.phone) parts.push(esc(cut(user.phone, 20)));
  if (tgUser) {
    const at = tgUser.username ? `@${esc(tgUser.username)}` : `id ${tgUser.id}`;
    parts.push(`Telegram: ${at}`);
  }
  return parts.join(", ") || "гость не представился";
}


function audience() {
  return wallets(YK_SHOP || "kush");
}

const STATS_BUTTON = "📊 Статистика KUSH";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

async function audienceSummary(now) {
  const store = audience();
  let members = 0, activeWeek = 0, online = 0;
  for await (const page of store.list({prefix:"member/", paginate:true})) {
    members += page.blobs.length;
    for (let k = 0; k < page.blobs.length; k += 30) {
      const seen = await Promise.all(page.blobs.slice(k,k+30).map(b => store.get(b.key)));
      for (const value of seen) {
        const time = Number(value);
        if (time >= now - WEEK_MS && time <= now) activeWeek++;
        if (time >= now - 300000 && time <= now) online++;
      }
    }
  }
  return `Пользователей Mini App в учёте: ${members}\nЗаходили за 7 дней: ${activeWeek}\nЗа последние 5 минут: ${online}`;
}

async function paymentSummary(now) {
  const rub = cents => (cents / 100).toLocaleString("ru-RU") + " ₽";
  let total = 0, weekly = 0, count = 0, cursor;
  do {
    const query = new URLSearchParams({status:"succeeded",limit:"100"});
    if (cursor) query.set("cursor",cursor);
    const page = await yk("/payments?" + query);
    if (!page.ok || !Array.isArray(page.data.items)) throw Error("ЮKassa недоступна");
    for (const p of page.data.items) {
      if (p.test || p.amount?.currency !== "RUB" || !Object.hasOwn(PACKS, p.metadata?.pack)) continue;
      const cents = Math.round(Number(p.amount.value) * 100);
      const captured = Date.parse(p.captured_at);
      if (!Number.isSafeInteger(cents) || !Number.isFinite(captured)) throw Error("Неполные данные оплаты");
      if (captured > now) continue;
      total += cents;
      if (captured >= now - WEEK_MS) {
        weekly += cents;
        count++;
      }
    }
    cursor = page.data.next_cursor;
  } while (cursor);
  return `💳 За последние 7 дней: ${rub(weekly)}\nУспешных оплат: ${count}\nЗа всё время: ${rub(total)}\nОплаты пакетов до комиссий и возвратов.`;
}

async function sendStats(chat) {
  const now = Date.now();
  const [people, money] = await Promise.allSettled([audienceSummary(now), paymentSummary(now)]);
  const stamp = new Date(now).toLocaleString("ru-RU",{timeZone:"Europe/Moscow",dateStyle:"short",timeStyle:"short"});
  const text = ["📊 KUSH · " + stamp + " МСК",
    money.status === "fulfilled" ? money.value : "ЮKassa временно не вернула данные об оплатах.",
    people.status === "fulfilled" ? people.value : "Статистика пользователей временно недоступна."
  ].join("\n\n");
  await tg("sendMessage",{chat_id:chat,text,reply_markup:{
    keyboard:[[{text:STATS_BUTTON}]],resize_keyboard:true,is_persistent:true
  }});
}

async function adminCall(updateId, base) {
  const credentials = process.env.VOX_SERVICE_ACCOUNT;
  const phone = process.env.VOX_TEST_PHONE;
  if (!credentials || !/^\+7\d{10}$/.test(phone || "")) return "Телефония ещё не настроена на сервере.";
  const key = JSON.parse(credentials);
  const now = Math.floor(Date.now()/1000);
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const token = encode({alg:"RS256",typ:"JWT",kid:key.key_id}) + "." +
    encode({iss:String(key.account_id),iat:now,exp:now+90});
  const signature = crypto.sign("RSA-SHA256",Buffer.from(token),key.private_key).toString("base64url");
  const claim = await audience().set("call-update/" + updateId,"started",{onlyIfNew:true});
  if (!claim.modified) return "Эта команда уже обработана.";
  const proof = crypto.createHmac("sha256",SECRET).update("voice-result/"+updateId).digest("hex");
  const callback = base + "/api/call-result";
  const response = await fetch("https://api-node8.voximplant.com/platform_api/StartScenarios/",{
    method:"POST",headers:{authorization:"Bearer " + token + "." + signature},
    body:new URLSearchParams({rule_id:"3860655",script_custom_data:JSON.stringify({testPhone:phone,callerId:"default",callback,updateId,proof})})
  });
  const result = await response.json();
  return response.ok && result.result === 1 ? "Voximplant принял тестовый звонок." : "Voximplant отклонил запуск. Проверь журнал.";
}

// ---------- регистрация ----------
async function onRegister(body) {
  const tgUser = checkInitData(body.initData);
  const u = body.user || {};
  const text =
    `<b>Новая регистрация</b>\n` +
    `${guestLine(u, tgUser)}\n` +
    `Откуда: ${tgUser ? "Telegram" : "сайт"}`;
  const r = await tg("sendMessage", { chat_id: ADMIN, text, parse_mode: "HTML" });
  return json({ ok: !!r.ok });
}

// ---------- заявка на бронь ----------
async function onBooking(body, base0 = "") {
  if ((process.env.BOT_BOOKING || "").toLowerCase() === "off") return json({ ok: false, off: true });
  const tgUser = checkInitData(body.initData);
  const u = body.user || {};
  const f = body.form || {};
  const items = Array.isArray(body.items) ? body.items.slice(0, 10) : [];
  if (!items.length) return json({ ok: false, error: "нечего бронировать" }, 400);

  const n = Math.max(1, Math.min(50, Number(f.n) || 1));
  const head =
    `<b>Гость просит забронировать места</b>\n` +
    `Гость: ${guestLine(u, tgUser)}\n` +
    `Повод: ${who(f.who)}, ${n} чел.\n` +
    `${esc(cut(f.dateText || "Сегодня", 30))}, выход в ${esc(cut(f.startText, 10))}\n` +
    `Мест забронировать: ${items.length}\n\n` +
    `Гость нажал «Бот бронирует». Робот-звонарь ещё не подключён, поэтому звонишь ты: набери каждое место ниже и нажми результат. ` +
    (tgUser ? `Гостю сразу придёт ответ в Telegram.` : `Гость с сайта: результат сообщи ему по телефону.`) +
    `\n\nЕсли не хочешь получать такие заявки, поставь в Netlify переменную BOT_BOOKING = off.`;
  const first = await tg("sendMessage", { chat_id: ADMIN, text: head, parse_mode: "HTML" });
  if (!first.ok) return json({ ok: false, error: first.description || "Telegram не ответил" }, 502);

  const gid = tgUser ? String(tgUser.id) : "0";
  const dt = f.who === "date" ? "d" : "";
  const ref = Buffer.from(body.requestId.replaceAll("-", ""), "hex").toString("base64url");
  const routeCode = /^[\w.~:-]{5,600}$/.test(String(body.route || "")) ? String(body.route) : "";
  const accepted = [];
  for (const [index,it] of items.entries()) {
    const phone = cut(it.phone, 24);
    const body2 =
      `<b><i>${esc(cut(it.name, 60))}</i></b>\n` +
      `${esc(cut(it.area, 80))}\n` +
      `<b>Бронь на ${esc(cut(it.time, 10))}</b>, ${esc(cut(f.dateText || "Сегодня", 30)).toLowerCase()}, ${n} чел., на имя ${esc(cut(u.name || "гость", 40))}\n` +
      // телефон отдельной строкой без скобок: Telegram сам сделает его кнопкой вызова
      (phone ? esc(phone.replace(/[^\d+]/g, "")) : `Телефона в базе нет`) +
      (routeCode ? `\nМаршрут гостя: ${esc(base0 + "/?r=" + encodeURIComponent(routeCode))}` : "");
    const delivered = await tg("sendMessage", {
      chat_id: ADMIN,
      text: body2,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: [[
          { text: "Забронировал", callback_data: `bk:ok:${gid}:${dt}:${ref}:${index}` },
          { text: "Мест нет", callback_data: `bk:no:${gid}:${dt}:${ref}:${index}` },
        ]],
      },
    });
    if (delivered.ok) accepted.push(index);
  }
  return json({ ok: true, accepted, notified: accepted.length, canReply: gid !== "0" });
}

// ---------- поддержка и партнёрство ----------
async function onSupport(body) {
  const tgUser = checkInitData(body.initData);
  const text = cut(body.text, 1200).trim();
  if (!text) return json({ ok: false, error: "пустое сообщение" }, 400);
  const partner = body.kind === "partner";
  const hist = Array.isArray(body.history) ? body.history.slice(-6) : [];
  const talk = hist
    .filter((m) => m && typeof m.text === "string" && m.text !== text)
    .map((m) => (m.who === "me" ? "Гость: " : "Бот: ") + esc(cut(m.text, 200)))
    .join("\n");
  const msg =
    `<b>${partner ? "Партнёрство: заведение хочет в KUSH" : "Поддержка: нужен человек"}</b>\n` +
    `От: ${guestLine(body.user || {}, tgUser)}\n\n` +
    `${esc(text)}` +
    (talk && !partner ? `\n\n<i>До этого в чате:</i>\n${talk}` : "") +
    (tgUser ? `\n\n#id${tgUser.id}` : `\n\nГость с сайта, без Telegram: свяжись по телефону.`);
  const r = await tg("sendMessage", {
    chat_id: ADMIN, text: msg, parse_mode: "HTML",
    reply_markup: tgUser ? { inline_keyboard: [[{ text: "Ответить", callback_data: `rp:${tgUser.id}` }]] } : undefined,
  });
  return json({ ok: !!r.ok, canReply: !!tgUser });
}

// ---------- ИИ ----------
const aiHits = new Map();
function aiAllowed(ip) {
  const now = Date.now(), rec = aiHits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 3600000) { rec.n = 0; rec.t = now; }
  rec.n++; aiHits.set(ip, rec);
  if (aiHits.size > 5000) aiHits.clear();
  return rec.n <= 40;
}
async function onAI(req, body, url) {
  if (!AI_KEY) return json({ ok: false, error: "no_ai" }, 503);
  const origin = req.headers.get("origin") || req.headers.get("referer") || "";
  if (!origin.includes(url.host)) return json({ ok: false, error: "чужой сайт" }, 403);
  const ip = req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for") || "?";
  if (!aiAllowed(ip)) return json({ ok: false, error: "слишком часто" }, 429);
  const prompt = cut(body.prompt, 14000);
  if (!prompt.trim()) return json({ ok: false, error: "пустой запрос" }, 400);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": AI_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: AI_MODEL,
        max_tokens: 700,
        system: "Отвечай только одним JSON-объектом, без текста до и после.",
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const j = await r.json();
    const text = j && Array.isArray(j.content) ? j.content.map((c) => c.text || "").join("") : "";
    const a = text.indexOf("{"), b = text.lastIndexOf("}");
    if (a < 0 || b <= a) return json({ ok: false, error: (j && j.error && j.error.message) || "ИИ не ответил" }, 502);
    return json({ ok: true, json: JSON.parse(text.slice(a, b + 1)) });
  } catch (e) {
    return json({ ok: false, error: "ИИ недоступен" }, 502);
  }
}

// ---------- вебхук бота ----------
const PARTNER_MAIL = process.env.PARTNER_EMAIL || "kushcollabspb@gmail.com";
const ASK_SUPPORT = "Вопрос в поддержку KUSH";
const ASK_PARTNER = "Заявка заведения в KUSH";
const ASK_REPLY = "Ответ гостю";

function siteBase(req) {
  const u = new URL(req.url);
  return `https://${u.host}`;
}
function userName(u) {
  u = u || {};
  return cut([u.first_name, u.last_name].filter(Boolean).join(" ") || "гость", 60);
}
function startKeyboard(base) {
  return {
    inline_keyboard: [
      [{ text: "Собрать маршрут", web_app: { url: base } }],
      [{ text: "Задать вопрос", callback_data: "ask:sup" }, { text: "Как это работает", callback_data: "ask:how" }],
      [{ text: "Я представляю заведение", callback_data: "ask:partner" }],
    ],
  };
}
const HOW =
  "<b>Как устроен KUSH</b>\n\n" +
  "1. Отвечаешь на 4 вопроса: с кем идёшь, когда, бюджет и чего хочется. Можно голосом.\n" +
  "2. Получаешь маршрут на вечер: места, время, переходы и карта.\n" +
  "3. Бронируешь сам по открытым номерам или жмёшь «Запустить бота», и брони берём на себя.\n\n" +
  "Подтверждения приходят сюда, в этот чат.";

async function forwardToAdmin(msg, kind) {
  const u = msg.from || {};
  const chat = msg.chat.id;
  const who = esc(userName(u)) + (u.username ? ` @${esc(u.username)}` : "");
  const title = kind === "partner" ? "Заявка заведения" : kind === "support" ? "Вопрос в поддержку" : "Сообщение боту";
  const head = await tg("sendMessage", {
    chat_id: ADMIN,
    parse_mode: "HTML",
    text: `<b>${title}</b>\nОт: ${who}\n#id${chat}` + (msg.text ? `\n\n${esc(cut(msg.text, 3000))}` : ""),
    reply_markup: { inline_keyboard: [[{ text: "Ответить", callback_data: `rp:${chat}` }]] },
  });
  // фото, голосовые, файлы — пересылаем копией
  if (!msg.text) await tg("copyMessage", { chat_id: ADMIN, from_chat_id: chat, message_id: msg.message_id, reply_parameters: head.ok ? { message_id: head.result.message_id } : undefined });
  return head.ok;
}

async function replyToGuest(msg, gid) {
  const chat = msg.chat.id;
  let r;
  if (msg.text) r = await tg("sendMessage", { chat_id: gid, parse_mode: "HTML", text: `<b>Поддержка KUSH</b>\n${esc(cut(msg.text, 3500))}` });
  else r = await tg("copyMessage", { chat_id: gid, from_chat_id: chat, message_id: msg.message_id });
  await tg("sendMessage", {
    chat_id: chat,
    text: r.ok ? "Доставлено гостю." : "Не доставлено: " + (r.description === "Forbidden: bot was blocked by the user" ? "гость заблокировал бота" : r.description || "нет ответа"),
  });
}

async function onWebhook(req, body) {
  if (!SECRET || req.headers.get("x-telegram-bot-api-secret-token") !== SECRET) return json({ ok: false }, 401);
  const base = siteBase(req);
  const msg = body.message;
  const cq = body.callback_query;

  if (cq) {
    const [kind, act, gid, flag, ref, slot] = String(cq.data || "").split(":");
    const isDate = flag === "d";
    const chat = cq.message ? cq.message.chat.id : cq.from.id;
    const isAdmin = String(cq.from && cq.from.id) === String(ADMIN);

    if (kind === "stats" && isAdmin && cq.message?.chat.type === "private" && String(chat) === String(ADMIN)) {
      await tg("answerCallbackQuery", {callback_query_id:cq.id});
      await sendStats(chat);
      return json({ok:true});
    }
    if (kind === "bk" && isAdmin) {
      const done = act === "ok";
      if (ref && /^[A-Za-z0-9_-]{22}$/.test(ref) && /^[0-9]$/.test(slot)) {
        const store = wallets(YK_SHOP);
        const hex = Buffer.from(ref,"base64url").toString("hex");
        const id = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,"$1-$2-$3-$4-$5");
        const owner = await store.get("booking-" + id);
        if (!owner) return json({ok:false},503);
        const result = await change(store,owner,w => {
          const b = w.bookings[id];
          if (!b || b.state === "processing") return {write:false,retry:true};
          if (!b.accepted.includes(Number(slot)) || b.results?.[slot]) return {write:false};
          b.results ||= {};
          b.results[slot] = done ? "ok" : "no";
          if (!done) w.balance++;
          return {write:true};
        });
        if (result.retry) return json({ok:false},503);
        if (!result.write) return json({ok:true});
      }
      const lines = cq.message && cq.message.text ? cq.message.text.split("\n") : [];
      const title = lines[0] || "место";
      const all = lines.join("\n");
      const tm = (/Бронь на (\d{1,2}:\d{2})/.exec(all) || [])[1] || "";
      const bl = lines.find((l) => l.startsWith("Бронь на")) || "";
      const parts = bl.split(",").map((x) => x.trim());
      const day = parts.length >= 4 ? parts[1] : "сегодня";
      const ppl = (/(\d+) чел/.exec(bl) || [])[1] || "";
      const nameFor = (/на имя (.+)$/.exec(bl) || [])[1] || "";
      const area = lines[1] && !lines[1].startsWith("Бронь") ? lines[1] : "";
      const rl = (/Маршрут гостя: (\S+)/.exec(all) || [])[1] || "";
      const routeUrl = /^https:\/\/[^\s]+\?r=[\w.~%:-]+$/.test(rl) ? rl : base;
      const place = `<b><i>${esc(title)}</i></b>` + (tm ? ` — <b>${esc(tm)}</b>` : "");
      const guests = (k) => { const x = Number(k) % 100, y = x % 10; return k + " " + (x > 10 && x < 20 ? "гостей" : y === 1 ? "гость" : y >= 2 && y <= 4 ? "гостя" : "гостей"); };
      const pretty =
        `✨ <b>Бронь подтверждена!</b> ✨\n\n` +
        `📍 <b><i>${esc(title)}</i></b>\n` +
        (area ? `<i>${esc(area)}</i>\n` : "") +
        `\n🗓 <b>${esc(day.charAt(0).toUpperCase() + day.slice(1))}</b>` + (tm ? `   🕖 <b>${esc(tm)}</b>` : "") + `\n` +
        (ppl ? `👥 ${guests(ppl)}` + (nameFor ? ` · на имя ${esc(nameFor)}` : "") + `\n` : "") +
        `\nВас уже ждут — всё готово к вашему приходу 🥂\nОтличного вечера!\n\n<i>— твой KUSH</i>` +
        (isDate ? `\n\n💐 <b>А цветы?</b> Букет к началу свидания — и вечер начнётся с улыбки. Florcat привезёт его прямо к месту встречи.` : "");
      await tg("answerCallbackQuery", { callback_query_id: cq.id, text: done ? "Отметил: забронировано" : "Отметил: не вышло" });
      if (cq.message) await tg("editMessageText", { chat_id: chat, message_id: cq.message.message_id, text: cq.message.text + "\n\n" + (done ? "✅ Забронировано" : "❌ Не получилось"), entities: cq.message.entities || undefined });
      if (gid && gid !== "0") {
        // одно эмодзи отдельным сообщением Telegram показывает крупно и с анимацией
        if (done) await tg("sendMessage", { chat_id: gid, text: isDate ? "💖" : "🎉" });
        await tg("sendMessage", {
          chat_id: gid,
          parse_mode: "HTML",
          text: done
            ? pretty
            : `😔 <b>Не получилось</b>\n\n${place}\nМест нет. Открой KUSH и выбери замену, это полминуты.`,
          reply_markup: done
            ? { inline_keyboard: [
                ...(isDate ? [[{ text: "💐 Выбрать букет во Florcat", url: "https://florcat.ru/?utm_source=kush&utm_medium=bot" }]] : []),
                [{ text: "🗺 Открыть маршрут", web_app: { url: routeUrl } }],
              ] }
            : { inline_keyboard: [[{ text: "Открыть KUSH", web_app: { url: base } }]] },
        });
      }
      return json({ ok: true });
    }
    if (kind === "rp" && isAdmin) {
      await tg("answerCallbackQuery", { callback_query_id: cq.id });
      await tg("sendMessage", {
        chat_id: chat,
        text: `${ASK_REPLY} #id${act}\nНапиши ответ сюда. Можно текст, фото или голосовое.`,
        reply_markup: { force_reply: true, input_field_placeholder: "Ответ гостю" },
      });
      return json({ ok: true });
    }
    if (kind === "ask") {
      await tg("answerCallbackQuery", { callback_query_id: cq.id });
      if (act === "how") await tg("sendMessage", { chat_id: chat, parse_mode: "HTML", text: HOW, reply_markup: { inline_keyboard: [[{ text: "Собрать маршрут", web_app: { url: base } }]] } });
      if (act === "sup") await tg("sendMessage", { chat_id: chat, text: `${ASK_SUPPORT}\nНапиши одним сообщением, что случилось. Ответим здесь.`, reply_markup: { force_reply: true, input_field_placeholder: "Твой вопрос" } });
      if (act === "partner") await tg("sendMessage", { chat_id: chat, text: `${ASK_PARTNER}\nНапишите название, адрес и как с вами связаться. Или на почту: ${PARTNER_MAIL}`, reply_markup: { force_reply: true, input_field_placeholder: "Название, адрес, контакт" } });
      return json({ ok: true });
    }
    await tg("answerCallbackQuery", { callback_query_id: cq.id });
    return json({ ok: true });
  }

  if (!msg || !msg.chat || msg.chat.type !== "private") return json({ ok: true });
  const chat = msg.chat.id;
  const isAdmin = String(chat) === String(ADMIN);
  const t = (msg.text || "").trim();
  const cmd = t.startsWith("/") ? t.split(/[\s@]/)[0].toLowerCase() : "";
  if (isAdmin && (cmd === "/stats" || (t === STATS_BUTTON && !msg.reply_to_message))) {
    await sendStats(chat);
    return json({ok:true});
  }
  if (isAdmin && cmd === "/calltest") {
    let text;
    try { text = await adminCall(body.update_id,base); }
    catch { text = "Статус звонка неизвестен. Проверь журнал Voximplant."; }
    await tg("sendMessage",{chat_id:chat,text});
    return json({ok:true});
  }
  const replyText = (msg.reply_to_message && (msg.reply_to_message.text || msg.reply_to_message.caption)) || "";

  // команды
  if (cmd === "/start" || cmd === "/menu") {
    const keyboard = startKeyboard(base);
    if (isAdmin) keyboard.inline_keyboard.unshift([{text:STATS_BUTTON,callback_data:"stats:open"}]);
    const text = isAdmin
      ? `👋 Привет, ${esc(userName(msg.from))}!\n\nЭто пульт KUSH. /stats — аудитория и оплаты. /calltest — один звонок на тестовый номер. Сюда приходят регистрации, заявки на бронь и вопросы гостей. Чтобы ответить гостю, жми «Ответить» под его сообщением.`
      : `👋 <b>Привет, ${esc(userName(msg.from))}!</b>\n\n` +
        `Я KUSH, твой гид по вечернему Питеру. Скажи, с кем идёшь, во сколько и на какой бюджет, и я соберу вечер за минуту:\n\n` +
        `🍽 рестораны, бары, бани и спа, шоу и прогулки рядом друг с другом\n` +
        `💸 средний чек каждого места и что там взять\n` +
        `📞 брони возьмём на себя, подтверждение придёт сюда\n\n` +
        `Жми <b>«Собрать маршрут»</b>, четыре вопроса, и вечер готов ✨`;
    await tg("sendMessage", {
      chat_id: chat,
      parse_mode: "HTML",
      text,
      reply_markup: keyboard,
    });
    return json({ ok: true });
  }
  if (cmd === "/route") {
    await tg("sendMessage", { chat_id: chat, text: "Открывай, 4 вопроса и маршрут готов.", reply_markup: { inline_keyboard: [[{ text: "Собрать маршрут", web_app: { url: base } }]] } });
    return json({ ok: true });
  }
  if (cmd === "/help") {
    await tg("sendMessage", { chat_id: chat, parse_mode: "HTML", text: HOW, reply_markup: startKeyboard(base) });
    return json({ ok: true });
  }
  if (cmd === "/support") {
    await tg("sendMessage", { chat_id: chat, text: `${ASK_SUPPORT}\nНапиши одним сообщением, что случилось. Ответим здесь.`, reply_markup: { force_reply: true, input_field_placeholder: "Твой вопрос" } });
    return json({ ok: true });
  }
  if (cmd === "/partner") {
    await tg("sendMessage", { chat_id: chat, text: `${ASK_PARTNER}\nНапишите название, адрес и как с вами связаться. Или на почту: ${PARTNER_MAIL}`, reply_markup: { force_reply: true, input_field_placeholder: "Название, адрес, контакт" } });
    return json({ ok: true });
  }
  if (cmd === "/myid") {
    await tg("sendMessage", { chat_id: chat, text: `Твой chat id: ${chat}` });
    return json({ ok: true });
  }

  // админ отвечает гостю: ответом на любое сообщение, где есть #id
  if (isAdmin) {
    const m = /#id(\d+)/.exec(replyText);
    if (m && !cmd) { await replyToGuest(msg, m[1]); return json({ ok: true }); }
    if (!cmd) {
      await tg("sendMessage", { chat_id: chat, text: "Не понял, кому это. Чтобы ответить гостю, нажми «Ответить» под его сообщением или ответь на него свайпом." });
    }
    return json({ ok: true });
  }

  // гость пишет боту
  if (cmd) {
    await tg("sendMessage", { chat_id: chat, text: "Такой команды нет. Вот что умею:", reply_markup: startKeyboard(base) });
    return json({ ok: true });
  }
  if (!ADMIN) return json({ ok: true });
  const kind = replyText.startsWith(ASK_PARTNER) ? "partner" : replyText.startsWith(ASK_SUPPORT) ? "support" : "msg";
  const ok = await forwardToAdmin(msg, kind);
  await tg("sendMessage", {
    chat_id: chat,
    text: ok ? (kind === "partner" ? "Спасибо, передал. Свяжемся с вами." : "Передал команде KUSH. Ответ придёт сюда.") : "Не получилось передать. Попробуй ещё раз чуть позже.",
  });
  return json({ ok: true });
}

// ---------- первичная настройка ----------
async function onSetup(url) {
  if (!SECRET || url.searchParams.get("secret") !== SECRET) return json({ ok: false, error: "нужен ?secret=" }, 401);
  const base = `https://${url.host}`;
  const me = await tg("getMe", {});
  const hook = await tg("setWebhook", {
    url: `${base}/api/tg`,
    secret_token: SECRET,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  const menu = await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "Маршрут", web_app: { url: base } } });
  const pub = [
    { command: "start", description: "Главное меню" },
    { command: "route", description: "Собрать маршрут на любой день" },
    { command: "support", description: "Задать вопрос поддержке" },
    { command: "partner", description: "Для заведений: попасть в KUSH" },
    { command: "help", description: "Как это работает" },
  ];
  const cmds = await tg("setMyCommands", { commands: pub });
  if (ADMIN) await tg("setMyCommands", { commands: [...pub, { command: "myid", description: "Мой chat id" }], scope: { type: "chat", chat_id: Number(ADMIN) } });
  const desc = await tg("setMyDescription", {
    description: "👋 Привет! Я KUSH — гид по вечернему Питеру.\n\n🍽 Соберу маршрут на сегодня или любой другой день: рестораны, бары, бани и спа, шоу и прогулки рядом друг с другом.\n💸 Покажу средний чек и что взять.\n📞 Брони возьмём на себя.\n\nЖми «Старт» и поехали ✨",
  });
  await tg("setMyShortDescription", { short_description: "Маршрут по Питеру на любой день и брони без звонков. Сотрудничество: " + PARTNER_MAIL });
  return json({
    bot: me.ok ? me.result.username : me.description,
    webhook: hook.ok ? `${base}/api/tg` : hook.description,
    menuButton: menu.ok ? "готово" : menu.description,
    commands: cmds.ok ? "готово" : cmds.description,
    description: desc.ok ? "готово" : desc.description,
    adminSet: !!ADMIN,
  });
}

export default async function handler(req) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/(api|\.netlify\/functions\/api)/, "") || "/";

  if (path === "/health" || path === "/") {
    return json({
      ok: true,
      botToken: TOKEN ? "задан" : "НЕ ЗАДАН",
      ai: AI_KEY ? "включён" : "выключен (нет ANTHROPIC_API_KEY)",
      adminId: ADMIN ? "задан" : "НЕ ЗАДАН",
      secret: SECRET ? "задан" : "НЕ ЗАДАН",
      instagram: process.env.IG_USER_ID && process.env.IG_TOKEN ? "подключён" : "не подключён (ролики приходят в Telegram)",
      payments: YK_SHOP && YK_KEY ? "ЮKassa подключена" : "не подключены (нет YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY)",
    });
  }
  if (path === "/setup") return onSetup(url);

  // Проверка доставки: открой /api/test?secret=ТВОЙ_СЕКРЕТ
  if (path === "/test") {
    if (!SECRET || url.searchParams.get("secret") !== SECRET) return json({ ok: false, error: "нужен ?secret=" }, 401);
    if (!TOKEN) return json({ ok: false, error: "TG_BOT_TOKEN не задан" }, 503);
    if (!ADMIN) return json({ ok: false, error: "TG_ADMIN_ID не задан" }, 503);
    const r = await tg("sendMessage", { chat_id: ADMIN, text: "Проверка связи. Если ты видишь это сообщение, уведомления работают." });
    return json({
      sentTo: ADMIN,
      telegramOk: !!r.ok,
      telegramSays: r.ok ? "доставлено" : r.description || "нет ответа",
      hint: r.ok ? "всё хорошо" : "проверь TG_ADMIN_ID и что ты писал боту /start",
    });
  }

  // Проверка оплаты. Платёж создаётся двухстадийным: деньги только замораживаются,
  // а списываются здесь, ровно один раз. Повторная проверка того же платежа токенов не даёт.
  if (path === "/pay/check") {
    if (!YK_SHOP || !YK_KEY) return json({ ok: false, error: "оплата не подключена" }, 503);
    const id = (url.searchParams.get("id") || "").replace(/[^a-z0-9-]/gi, "").slice(0, 60);
    if (!id) return json({ ok: false, error: "нет id" }, 400);
    const g = await yk("/payments/" + id);
    if (!g.ok) return json({ ok: false, error: "платёж не найден" }, 404);
    const pay = g.data;
    if (pay.metadata?.owner || id === (process.env.KUSH_LEGACY_CREDIT || "").split(":")[0]) return json({ok:false, used:true});
    const tokens = Number(pay.metadata && pay.metadata.tokens) || 0;
    if (pay.status === "pending") return json({ ok: false, pending: true });
    if (pay.status === "canceled") return json({ ok: false, canceled: true });
    if (pay.status === "succeeded") return json({ ok: false, used: true });
    if (pay.status === "waiting_for_capture") {
      const c = await yk("/payments/" + id + "/capture", "POST", { amount: pay.amount });
      if (c.ok && c.data.status === "succeeded") return json({ ok: true, tokens });
      return json({ ok: false, pending: true });
    }
    return json({ ok: false, status: pay.status });
  }

  if (req.method !== "POST") return json({ ok: false, error: "нужен POST" }, 405);
  let body = {};
  try {
    const raw = await req.text();
    if (raw.length > 20000) return json({ ok: false, error: "слишком большой запрос" }, 413);
    body = raw ? JSON.parse(raw) : {};
  } catch (_) {
    return json({ ok: false, error: "плохой JSON" }, 400);
  }

  if (path === "/tg") return onWebhook(req, body);
  if (path === "/ai") return onAI(req, body, url);
  if (["/wallet", "/pay", "/wallet/recover", "/pay/notify"].includes(path)) {
    if (!YK_SHOP || !YK_KEY) return json({ok:false, error:"Оплата недоступна."},503);
    const store = wallets(YK_SHOP);
    if (path === "/wallet/recover") {
      const [id, tgId] = (process.env.KUSH_LEGACY_CREDIT || "").split(":");
      if (!uuid.test(id) || !/^[0-9]{1,16}$/.test(tgId) || body.id !== id) return json({ok:false},404);
      const owner = "tg-" + tgId;
      const claim = "legacy-" + id;
      await store.set(claim,owner,{onlyIfNew:true});
      if (await store.get(claim) !== owner) return json({ok:false},409);
      const result = await settle(store,YK_SHOP,owner,id,yk,true);
      return json({ok:result.settled, credited:result.credited});
    }
    if (path === "/pay/notify") {
      const id = body.object?.id;
      const owner = body.object?.metadata?.owner;
      if (!uuid.test(id) || !/^(tg-[0-9]{1,16}|web-[a-f0-9]{64})$/.test(owner)) return json({ok:true});
      const w = await store.get(owner,{type:"json"});
      if (w?.pending[id]) await settle(store,YK_SHOP,owner,id,yk);
      return json({ok:true});
    }
    const owner = account(req,checkInitData(body.initData),body.initData);
    if (!owner && !body.initData && path === "/wallet") {
      const r = json({ok:true,balance:0,pending:0});
      r.headers.set("set-cookie","__Host-kush_wallet=" + crypto.randomBytes(32).toString("hex") + "; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax");
      return r;
    }
    if (!owner) return json({ok:false,error:"Откройте KUSH заново."},401);
    if (path === "/wallet") return json({ok:true,...await sync(store,YK_SHOP,owner,yk)});
    const pk = Object.hasOwn(PACKS,body.pack) && PACKS[body.pack];
    if (!pk || !uuid.test(body.requestId)) return json({ok:false,error:"Обновите приложение."},400);
    const key = crypto.createHash("sha256").update(owner + "/" + body.requestId + "/" + body.pack).digest("hex");
    const r = await yk("/payments","POST",{
      amount:{value:pk.price.toFixed(2),currency:"RUB"}, capture:true,
      confirmation:{type:"redirect",return_url:siteBase(req) + "/?paid=1"},
      description:`KUSH: ${pk.tokens} броней`,
      metadata:{owner,pack:body.pack,tokens:pk.tokens}
    },key);
    if (!r.ok || !r.data.confirmation?.confirmation_url || !uuid.test(r.data.id)) return json({ok:false,error:"ЮKassa не открыла оплату."},502);
    await change(store,owner,w => {
      if (w.pending[r.data.id] || w.receipts[r.data.id]) return {write:false};
      w.pending[r.data.id] = body.pack;
      return {write:true};
    });
    return json({ok:true,id:r.data.id,url:r.data.confirmation.confirmation_url});
  }
  if (!TOKEN || !ADMIN) return json({ ok: false, error: "бот не настроен" }, 503);
  if (path === "/call-result") {
    if (!SECRET || !Number.isSafeInteger(body.updateId) || !/^[a-f0-9]{64}$/.test(body.proof || "")) return json({ok:false},403);
    const expected = crypto.createHmac("sha256",SECRET).update("voice-result/"+body.updateId).digest();
    if (!crypto.timingSafeEqual(expected,Buffer.from(body.proof,"hex"))) return json({ok:false},403);
    const store = audience();
    if (!await store.get("call-update/"+body.updateId)) return json({ok:false},404);
    const notes = (Array.isArray(body.notes) ? body.notes : []).slice(-12).map(x=>cut(x,220)).join("\n");
    const result = cut(body.result,350);
    const saved = await store.setJSON("call-result/"+body.updateId,{notes,result,time:Date.now()},{onlyIfNew:true});
    if (saved.modified) await tg("sendMessage",{chat_id:ADMIN,text:"Тестовый звонок KUSH\n" + result + "\nРаспознанные реплики:\n" + (notes || "Нет распознанных реплик")});
    return json({ok:true});
  }
  if (path === "/presence") {
    const user = checkInitData(body.initData);
    if (!Number.isSafeInteger(user?.id)) return json({ok:false},401);
    await audience().set("member/" + user.id,String(Date.now()));
    return json({ok:true});
  }
  if (path === "/register") return onRegister(body);
  if (path === "/booking") {
    if ((process.env.BOT_BOOKING || "").toLowerCase() === "off") return json({ok:false,off:true});
    const owner = account(req,checkInitData(body.initData),body.initData);
    const clientId = body.requestId;
    if (!owner || !uuid.test(clientId) || !Array.isArray(body.items) || !body.items.length || body.items.length > 10) return json({ok:false,error:"Обновите страницу перед бронированием."},400);
    const store = wallets(YK_SHOP);
    const hash = crypto.createHash("sha256").update(owner + "/" + clientId).digest("hex").slice(0,32);
    const id = hash.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,"$1-$2-$3-$4-$5");
    body.requestId = id;
    const count = body.items.length;
    const reserved = await change(store,owner,w => {
      if (w.bookings[id]) return {write:false,state:w.bookings[id].state, accepted:w.bookings[id].accepted};
      if (w.balance < count) return {write:false,state:"insufficient"};
      w.balance -= count;
      w.bookings[id] = {state:"processing",count};
      return {write:true,state:"new"};
    });
    if (reserved.state !== "new") return json({ok:reserved.state === "sent",state:reserved.state,
      accepted:reserved.accepted, balance:reserved.balance, canReply:owner.startsWith("tg-")});
    await store.set("booking-" + id,owner,{onlyIfNew:true});
    const booking = await onBooking(body,siteBase(req));
    const result = await booking.json();
    const accepted = result.accepted || [];
    const state = accepted.length ? "sent" : "failed";
    const updated = await change(store,owner,w => {
      const record = w.bookings[id];
      if (record.state !== "processing") return {write:false};
      record.state = state;
      record.accepted = accepted;
      w.balance += count - accepted.length;
      return {write:true};
    });
    return json({...result,ok:!!accepted.length,state,accepted,balance:updated.balance});
  }

  if (path === "/support") return onSupport(body);
  return json({ ok: false, error: "не знаю такой адрес" }, 404);
}
