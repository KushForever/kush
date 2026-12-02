import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function account(req, tgUser, initData) {
  if (Number.isSafeInteger(tgUser?.id) && tgUser.id > 0) return "tg-" + tgUser.id;
  if (initData) return null;
  const cookie = /(?:^|; *)__Host-kush_wallet=([a-f0-9]{64})(?:;|$)/.exec(req.headers.get("cookie") || "");
  return cookie ? "web-" + crypto.createHash("sha256").update(cookie[1]).digest("hex") : null;
}

export const packs = { t5: { tokens:5, price:149 }, t20:{ tokens:20, price:500 }, t50:{ tokens:50, price:1090 }, t120:{ tokens:120, price:2290 } };

function empty() { return { balance:0, pending:{}, receipts:{}, bookings:{} }; }
export function wallets(shop) {
  return getStore({name:"kush-wallet-" + shop, consistency:"strong"});
}

// The mutation and its receipt share one conditional write.
export async function change(store, owner, mutate) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await store.getWithMetadata(owner, {type:"json"});
    const data = row?.data || empty();
    const result = mutate(data);
    if (!result.write) return { ...result, balance:data.balance };
    const saved = await store.setJSON(owner, data, row ? {onlyIfMatch:row.etag} : {onlyIfNew:true});
    if (saved.modified) return { ...result, balance:data.balance };
  }
  throw new Error("Concurrent wallet update; retry");
}

export async function settle(store, shop, owner, id, fetchPayment, legacy = false) {
  const r = await fetchPayment("/payments/" + id);
  if (!r.ok) throw new Error("Payment service unavailable");
  const p = r.data;
  if (p.id !== id || String(p.recipient?.account_id) !== shop ||
      (legacy ? !!p.metadata?.owner : p.metadata?.owner !== owner)) throw new Error("Payment owner mismatch");
  const code = p.metadata?.pack;
  const pack = Object.hasOwn(packs,code) && packs[code];
  if (!pack || p.amount?.currency !== "RUB" || p.amount.value !== pack.price.toFixed(2) ||
      Number(p.metadata.tokens) !== pack.tokens) throw new Error("Unexpected amount");
  return change(store,owner,w => {
    if (Object.hasOwn(w.receipts,id)) return {write:false, credited:false, settled:true};
    if (!legacy && w.pending[id] !== code) return {write:false,settled:false};
    if (p.status === "canceled") { delete w.pending[id]; return {write:true,settled:false}; }
    if (p.status !== "succeeded" || !p.paid || Number(p.refunded_amount?.value || 0) !== 0) return {write:false,settled:false};
    w.balance += pack.tokens;
    w.receipts[id] = pack.tokens;
    delete w.pending[id];
    return {write:true, credited:true, settled:true};
  });
}

export async function sync(store, shop, owner, fetchPayment) {
  const w = await store.get(owner,{type:"json"}) || empty();
  await Promise.allSettled(Object.keys(w.pending).map(id => settle(store,shop,owner,id,fetchPayment)));
  const updated = await store.get(owner,{type:"json"}) || empty();
  return {balance:updated.balance, pending:Object.keys(updated.pending).length};
}
