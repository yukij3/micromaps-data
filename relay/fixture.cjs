// Offline workerd/SQLite integration. Outbound service is a fixture: never publishes a map.
"use strict";
const path = require("node:path");
const {Miniflare, convertV4MiniflareOptions} = require("miniflare"), {buildSync} = require("esbuild");
const cfg = require("node:fs").readFileSync(path.join(__dirname,"wrangler.jsonc"), "utf8");
const config = JSON.parse(cfg), ORIGIN = "https://yukij3.github.io", ID = process.env.MM_TEST_BLOCK || "20-3011-2917", TOPIC = "micromaps-blocks-v1";
const script = buildSync({entryPoints: [path.join(__dirname,config.main)], bundle: true, write: false,
  platform: "browser", format: "esm", target: "es2022", external:["cloudflare:workers"]}).outputFiles[0].text;
function makeRelay(persist) {
  const calls = [];
  const r = config.ratelimits[0], binding = config.durable_objects.bindings[0];
  const mf = new Miniflare({...convertV4MiniflareOptions({name:config.name, modules: true, script, compatibilityDate: config.compatibility_date,
    cf: {}, durableObjects: {[binding.name]: {className: binding.class_name, useSQLite: true}},
    ratelimits: {[r.name]: {namespace_id:r.namespace_id, simple:r.simple}},
    outboundService: async req => {
      const body = await req.text(); calls.push([req.url, req.method, body, req.headers.get("origin")]);
      throw new Error("The queue must never publish upstream");
    }}), resourcePersistencePath: persist, unsafeInspectDurableObjects:true});
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await mf.dispose(); } };
  const post = (body, headers = {}, target = "/request") => mf.dispatchFetch("https://relay.invalid"+target,
    {method:"POST", body, headers:{"Content-Type":"text/plain;charset=UTF-8", Origin:ORIGIN, "CF-Connecting-IP":"192.0.2.1", ...headers}});
  const get = () => mf.dispatchFetch("https://relay.invalid/queue");
  const db = () => mf.unsafeGetDurableObjectStorage(config.name,"RequestGate",{name:TOPIC});
  return {post,get,db,calls,mf,close};
}
module.exports = {makeRelay, ID, TOPIC, ORIGIN};
