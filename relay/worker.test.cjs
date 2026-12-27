// Offline, actual workerd/SQLite; any unexpected outbound network use is trapped.
"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const {makeRelay, ID, ORIGIN} = require("./fixture.cjs");
function harness(t, persist) {
  const relay = makeRelay(persist);
  t.after(relay.close);
  return relay;
}
test("concurrent duplicates are acknowledged once durably; reads do not dequeue", async t => {
  const {post,get,db,calls,mf} = harness(t);
  const rs=await Promise.all([post(ID),post(ID),post(ID)]);
  const expiration=rs[0].headers.get("X-Queue-Expires");
  assert.ok(Number(expiration)>Date.now()+6*86400000);
  for (const resp of rs) {
    assert.equal(resp.status,202); assert.equal(await resp.text(),ID);
    assert.equal(resp.headers.get("Access-Control-Allow-Origin"),ORIGIN);
    assert.equal(resp.headers.get("X-Queue-Expires"),expiration);
  }
  const pre=await mf.dispatchFetch("https://relay.invalid/request",{method:"OPTIONS",headers:{Origin:ORIGIN}});
  assert.equal(pre.status,204);
  for(let i=0;i<2;i++) {
    const r=await get(); assert.equal(r.status,200); assert.deepEqual(await r.json(),{v:1,ids:[ID]});
  }
  assert.equal((await (await db()).exec("SELECT n FROM budget WHERE period='utc-day'"))[0].n,1);
  assert.equal(calls.length,0);
});
test("invalid IDs, origin, route/query, content, and oversized payload cannot insert", async t => {
  const {post,get,mf,calls} = harness(t);
  assert.equal((await post("20-0-0")).status,400);
  assert.equal((await post(ID+"\n")).status,400);
  assert.equal((await post(ID,{},"/other")).status,404);
  assert.equal((await post(ID,{},"/queue")).status,405);
  assert.equal((await post(ID,{},"/request?bad=1")).status,404);
  assert.equal((await mf.dispatchFetch("https://relay.invalid/queue?foo=1")).status,404);
  const f=await post(ID,{Origin:"https://example.com"});
  assert.equal(f.status,403); assert.equal(f.headers.get("Access-Control-Allow-Origin"),null);
  assert.equal((await post(ID,{"Content-Type":"application/json"})).status,415);
  assert.equal((await post(ID.repeat(5))).status,413);
  assert.deepEqual(await (await get()).json(),{v:1,ids:[]});
  assert.equal(calls.length,0);
});
test("SQLite insert failure rolls back counters and returns no false receipt", async t => {
  const {post,db}=harness(t);
  assert.equal((await post(ID)).status,202);
  const storage=await db(), next="10-3147-4216";
  await storage.exec("CREATE TRIGGER simulate_failure BEFORE INSERT ON queue BEGIN SELECT RAISE(ABORT,'test fixture'); END");
  assert.equal((await post(next)).status,503);
  assert.equal((await storage.exec("SELECT n FROM budget WHERE period='utc-day'"))[0].n,1);
  await storage.exec("DROP TRIGGER simulate_failure");
  assert.equal((await post(next)).status,202);
  assert.equal((await storage.exec("SELECT n FROM budget WHERE period='utc-day'"))[0].n,2);
});
test("global minute ceiling and daily ceiling cannot be exceeded; duplicate remains accepted", async t => {
  const {post,db}=harness(t);
  assert.equal((await post(ID)).status,202);
  const storage=await db(), next="10-3147-4216";
  await storage.exec("UPDATE budget SET n=30 WHERE period='minute'");
  assert.equal((await post(next)).status,429);
  await storage.exec("UPDATE budget SET n=1 WHERE period='minute'");
  await storage.exec("UPDATE budget SET n=120 WHERE period='utc-day'");
  assert.equal((await post(next)).status,429);
  assert.equal((await post(ID)).status,202);
  assert.equal((await storage.exec("SELECT COUNT(*) AS n FROM queue"))[0].n,1);
});
test("queue read survives a runtime restart; TTL removes old IDs and allows re-request", async t => {
  const fs=require("node:fs"), os=require("node:os"), dir=fs.mkdtempSync(path.join(os.tmpdir(),"mm-test-"));
  try {
    const first=harness(t,dir);
    assert.equal((await first.post(ID)).status,202);
    await first.close();
    const next=harness(t,dir);
    assert.deepEqual(await (await next.get()).json(),{v:1,ids:[ID]});
    assert.equal((await next.post(ID)).status,202);
    const db=await next.db();
    assert.equal((await db.exec("SELECT n FROM budget WHERE period='utc-day'"))[0].n,1);
    const old=Date.now()-8*86400000;
    await db.exec("UPDATE queue SET created_ms=?",old);
    const replacement="10-3147-4216";
    assert.equal((await next.post(replacement)).status,202);
    assert.equal((await db.exec("SELECT COUNT(*) AS n FROM queue"))[0].n,1);
    await next.close();
    const third=harness(t,dir);
    await third.mf.purgeCache(); // simulated cache expiry; persistence was checked above
    assert.deepEqual(await (await third.get()).json(),{v:1,ids:[replacement]});
    assert.equal((await third.post(ID)).status,202);
    await third.close();
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test("full durable queue returns 429 without losing older accepted records", async t => {
  const {post,db}=harness(t);
  assert.equal((await post(ID)).status,202);
  const storage=await db();
  await storage.exec("WITH RECURSIVE nums(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n<958) INSERT INTO queue SELECT '10-3147-' || (2000+n), ? FROM nums",Date.now());
  assert.equal((await storage.exec("SELECT COUNT(*) AS n FROM queue"))[0].n,960);
  assert.equal((await post("10-3147-4216")).status,429);
  assert.equal((await post(ID)).status,202);
  assert.equal((await storage.exec("SELECT COUNT(*) AS n FROM queue"))[0].n,960);
});
