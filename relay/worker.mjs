// A bounded request queue, stored before acknowledgement. No outbound publishes or credentials.
import { DurableObject } from "cloudflare:workers";
import Blocks from "../blocks.js";
const ORIGIN = "https://yukij3.github.io", TOPIC = "micromaps-blocks-v1";
const MIN = 60000, DAY = 86400000, TTL = 7 * DAY;
const MAX_QUEUE = 960; // at most eight UTC calendar days intersect any rolling seven days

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
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/queue" && !url.search) {
      if (req.method !== "GET") return new Response(null, {status: 405, headers: {Allow: "GET", "Cache-Control": "no-store"}});
      try {
        // All anonymous reads at a given edge location share one key. Cache hits never call
        // the Durable Object. No credentials, query parameters, source IP, or submitted times
        // are returned. A cache miss that cannot be served fails honestly; it is not an empty queue.
        const key = new Request(url.origin + "/queue");
        const cache = caches.default;
        const saved = await cache.match(key);
        if (saved) return saved;
        if (!(await env.SOURCE_LIMIT.limit({key: "queue-read"})).success) return reply(429, "", false);
        const ids = await env.REQUESTS.getByName(TOPIC).list();
        const response = Response.json({v: 1, ids}, {headers: {"Cache-Control": "public, max-age=20"}});
        ctx.waitUntil(cache.put(key, response.clone()).catch(() => {}));
        return response;
      } catch { return reply(503, "", false); }
    }
    if (url.pathname !== "/request" || url.search) return reply(404, "", false);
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
      const result = await env.REQUESTS.getByName(TOPIC).enqueue(id);
      const response = reply(result.code, result.code === 202 ? id : "");
      if (result.code === 202) {
        response.headers.set("X-Queue-Expires", String(result.expires));
        response.headers.set("Access-Control-Expose-Headers", "X-Queue-Expires");
      }
      return response;
    } catch { return reply(503); }
  }
};

export class RequestGate extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS budget (period TEXT PRIMARY KEY, window INTEGER NOT NULL, n INTEGER NOT NULL)");
    // Previous version used receipts for ntfy; keep its schema unchanged on upgrades.
    this.sql.exec("CREATE TABLE IF NOT EXISTS queue (id TEXT PRIMARY KEY, created_ms INTEGER NOT NULL)");
    this.storage = ctx.storage;
  }
  used(period, window) {
    return this.sql.exec("SELECT n FROM budget WHERE period=? AND window=?", period, window).toArray()[0]?.n || 0;
  }
  debit(period, window, n) {
    this.sql.exec("INSERT OR REPLACE INTO budget (period, window, n) VALUES (?, ?, ?)", period, window, n + 1);
  }
  enqueue(id) {
    if (!Blocks.parse(id)) return {code: 400};
    const now = Date.now(), minute = Math.floor(now / MIN), day = Math.floor(now / DAY);
    return this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM queue WHERE created_ms<=?", now - TTL);
      const existing = this.sql.exec("SELECT created_ms FROM queue WHERE id=?", id).toArray()[0];
      if (existing) return {code: 202, expires: existing.created_ms + TTL};
      const m = this.used("minute", minute), d = this.used("utc-day", day);
      if (m >= 30 || d >= 120 || this.sql.exec("SELECT COUNT(*) AS n FROM queue").one().n >= MAX_QUEUE) return {code: 429};
      this.debit("minute", minute, m); this.debit("utc-day", day, d);
      this.sql.exec("INSERT INTO queue VALUES (?, ?)", id, now);
      return {code: 202, expires: now + TTL}; // DO output gate waits for committed persistence.
    });
  }
  list() {
    // Repeatable, read-only, bounded snapshot. The consumer never deletes an item merely
    // because it polled; its persistent map index handles successful/refused IDs.
    return this.sql.exec("SELECT id FROM queue WHERE created_ms>? ORDER BY created_ms, id LIMIT ?", Date.now() - TTL, MAX_QUEUE)
      .toArray().map(row => row.id);
  }
}
