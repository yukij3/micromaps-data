// Offline workerd/SQLite integration; outbound calls are replaced by fixtures.
"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const {makeRelay, ID, TOPIC, ORIGIN} = require("./fixture.cjs");
function harness(t, handler, persist) {
  const relay = makeRelay(handler, persist);
  t.after(relay.close);
  return relay;
}
test("concurrent requests get a receipt only after one fixed upstream publish", async t => {
  const {post,calls,mf} = harness(t);
  const rs = await Promise.all([post(ID),post(ID),post(ID)]);
  for (const resp of rs) {
    assert.equal(resp.status,202); assert.equal(await resp.text(),ID);
    assert.equal(resp.headers.get("Access-Control-Allow-Origin"),ORIGIN);
  }
  const pre = await mf.dispatchFetch("https://relay.invalid/request",{method:"OPTIONS",headers:{Origin:ORIGIN}});
  assert.equal(pre.status,204);
  assert.deepEqual(calls,[["https://ntfy.sh/"+TOPIC,"POST",ID,null]]);
});
test("rejects noncanonical ID, wrong origin/path/content and oversized body", async t => {
  const {post,calls} = harness(t);
  assert.equal((await post("20-0-0")).status,400);
  assert.equal((await post(ID+"\n")).status,400);
  assert.equal((await post(ID,{},"/other")).status,404);
  const f = await post(ID,{Origin:"https://example.com"});
  assert.equal(f.status,403); assert.equal(f.headers.get("Access-Control-Allow-Origin"),null);
  assert.equal((await post(ID,{"Content-Type":"application/json"})).status,415);
  assert.equal((await post(ID.repeat(5))).status,413);
  assert.equal(calls.length,0);
});
test("failure, incorrect receipts and upstream throttling never confirm; retry is possible", async t => {
  let n=0;
  const {post} = harness(t, body => {
    switch (++n) {
      case 1: return new Response(null,{status:503});
      case 2: return Response.json({event:"message",topic:"wrong",message:body});
      case 3: return new Response(null,{status:429});
      default:return Response.json({event:"message",topic:TOPIC,message:body});
    }
  });
  for (const code of [502,502,429,202]) assert.equal((await post(ID)).status,code);
});
test("global ceiling applies to valid IDs from multiple clients, including failures", async t => {
  const {post,calls} = harness(t, () => new Response(null,{status:503}));
  for (let i=1; i<=30; i++)
    assert.equal((await post(ID,{"CF-Connecting-IP":"192.0.2."+i})).status,502);
  assert.equal((await post(ID,{"CF-Connecting-IP":"192.0.2.70"})).status,429);
  assert.equal(calls.length,30);
});

test("acknowledgements survive a worker restart", async t => {
  const fs = require("node:fs"), os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"mm-test-"));
  try {
    const first=harness(t,null,dir);
    assert.equal((await first.post(ID)).status,202);
    assert.equal(first.calls.length,1);
    await first.close();
    const next=harness(t,null,dir);
    assert.equal((await next.post(ID)).status,202);
    assert.equal(next.calls.length,0);
    await next.close();
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test("a spent UTC-day budget refuses a new ID and preserves a prior receipt", async t => {
  const {post,calls,mf}=harness(t);
  assert.equal((await post(ID)).status,202);
  const db=await mf.unsafeGetDurableObjectStorage("micromaps-block-requests","RequestGate",{name: TOPIC});
  await db.exec("UPDATE budget SET n=120 WHERE period='utc-day'");
  assert.equal((await post("10-3147-4216")).status,429);
  assert.equal((await post(ID)).status,202);
  assert.equal(calls.length,1);
});
