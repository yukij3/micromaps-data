// One bounded server-side publisher. No GitHub credentials or arbitrary upstream targets.
import { DurableObject } from "cloudflare:workers";
import Blocks from "../blocks.js";
const ORIGIN = "https://yukij3.github.io", TOPIC = "micromaps-blocks-v1";
const MIN = 60000, DAY = 86400000;

function reply(status, text = "", allow = true) {
  const headers = {"Content-Type": "text/plain", "Cache-Control": "no-store", "Vary": "Origin"};
  if (allow) headers["Access-Control-Allow-Origin"] = ORIGIN;
  if (status === 204) Object.assign(headers, {
    "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type"});
  if (status === 405) headers.Allow = "POST, OPTIONS";
  return new Response(status === 204 ? null : text, {status, headers});
}

// Never buffer an unbounded/chunked body. Largest canonical id: "20-12345-12345".
async function body(req) {
  if (+req.headers.get("Content-Length") > 14) return null;
  if (!req.body) return "";
  const reader = req.body.getReader(), bytes = new Uint8Array(14);
  let n = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) return new TextDecoder("utf-8", {ignoreBOM:true}).decode(bytes.subarray(0, n));
      if (value.length + n > 14) { await reader.cancel(); return null; }
      bytes.set(value, n); n += value.length;
    }
  } finally { reader.releaseLock(); }
}
export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname !== "/request") return reply(404, "", false);
    if (req.headers.get("Origin") !== ORIGIN) return reply(403, "", false);
    if (req.method === "OPTIONS") return reply(204);
    if (req.method !== "POST") return reply(405);
    if ((req.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase() !== "text/plain") return reply(415);
    // Cloudflare supplies this header. Do not use caller-controlled X-Forwarded-For as an identity.
    const ip = req.headers.get("CF-Connecting-IP");
    if (!ip) return reply(503);
    try {
      if (!(await env.SOURCE_LIMIT.limit({key: ip})).success) return reply(429);
      const id = await body(req);
      if (id === null) return reply(413);
      if (!Blocks.parse(id)) return reply(400);
      const code = await env.REQUESTS.getByName(TOPIC).enqueue(id);
      return reply(code, code === 202 ? id : "");
    } catch { return reply(503); }
  }
};

export class RequestGate extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS budget (period TEXT PRIMARY KEY, window INTEGER NOT NULL, n INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    this.inFlight = new Map();
  }
  used(period, window) {
    return this.sql.exec("SELECT n FROM budget WHERE period=? AND window=?", period, window).toArray()[0]?.n || 0;
  }
  debit(period, window, n) {
    this.sql.exec("INSERT OR REPLACE INTO budget (period, window, n) VALUES (?, ?, ?)", period, window, n + 1);
  }
  async enqueue(id) {
    if (!Blocks.parse(id)) return 400;
    const now = Date.now(), minute = Math.floor(now / MIN), day = Math.floor(now / DAY);
    if (this.sql.exec("SELECT id FROM receipts WHERE id=? AND expires>?", id, now).toArray().length) return 202;
    if (this.inFlight.has(id)) return this.inFlight.get(id);
    // No await between reading and debiting in this single object. The caps survive eviction,
    // limit failed attempts too, and are independent of Workers' approximate per-location bound.
    const m = this.used("minute", minute), d = this.used("utc-day", day);
    if (m >= 30 || d >= 120) return 429;
    this.debit("minute", minute, m); this.debit("utc-day", day, d);
    this.sql.exec("DELETE FROM receipts WHERE expires<=?", now);
    const job = this.publish(id);
    this.inFlight.set(id, job);
    try { return await job; } finally { this.inFlight.delete(id); }
  }
  async publish(id) {
    try {
      const r = await fetch("https://ntfy.sh/" + TOPIC, {
        method: "POST", body: id, headers: {"Content-Type": "text/plain"},
        redirect: "manual", signal: AbortSignal.timeout(7000)
      });
      if (r.status === 429) return 429;
      if (!r.ok) return 502;
      const event = await r.json();
      if (event.event !== "message" || event.topic !== TOPIC || event.message !== id) return 502;
      this.sql.exec("INSERT OR REPLACE INTO receipts VALUES (?,?)", id, Date.now() + 10 * MIN);
      return 202;
    } catch { return 502; }
  }
}
