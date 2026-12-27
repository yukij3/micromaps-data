// Optional browser smoke. All page assets are local; no public map, issue, email, or topic is touched.
"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {chromium} = require("playwright-core");
const {makeRelay,ID} = require("./fixture.cjs");
const BASE = "https://yukij3.github.io/micromaps-data/", ENDPOINT = "https://relay.invalid/request";
const root = path.resolve(__dirname,"..");
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || undefined,headless:true});
  const relay=makeRelay();
  try {
    for (const mode of [...(process.env.BEFORE_REQUEST_UI ? ["before"] : []),"pages","relay","no-receipt","wrong-id","outage","limited"]) {
      const ctx = await browser.newContext({viewport:{width:1050,height:900},serviceWorkers:"block"});
      try {
        let posted = 0; const page = await ctx.newPage();
        page.setDefaultTimeout(7000);
        await ctx.route("**/*",async route => {
          const q=route.request(), url=new URL(q.url());
          if ((url.href===ENDPOINT || (mode==="before" && url.hostname==="ntfy.sh")) && q.method()==="POST") {
            posted++; assert.equal(q.postData(),ID);
            if (mode==="relay") {
              const response=await relay.post(q.postData(), {Origin:q.headers().origin});
              return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
            }
            return route.fulfill({status:({"no-receipt":200,"wrong-id":202,outage:502,limited:429,before:403})[mode]||500,
              headers:{"Access-Control-Allow-Origin":"https://yukij3.github.io"},body:mode==="wrong-id"?"10-3147-4216":ID});
          }
          if (url.host==="github.com") return route.fulfill({status:200,body:"Mock issue form."});
          if (!url.href.startsWith(BASE)) return route.abort();
          let file=decodeURIComponent(url.pathname.slice(new URL(BASE).pathname.length))||"index.html";
          if (file==="blocks/index.json") return route.fulfill({json:{v:1,b:{},x:{},q:{}}});
          if (file==="catalog.json") return route.fulfill({json:{packs:[]}});
          if (!/^[a-z0-9._/-]+$/i.test(file) || file.split("/").includes("..")) return route.abort();
          const base=mode==="before" && ["index.html","app.js"].includes(file) ? process.env.BEFORE_REQUEST_UI : root;
          if (!fs.existsSync(path.join(base,file))) return route.fulfill({status:404,body:""});
          if (file==="index.html" && mode!=="before") {
            const html=fs.readFileSync(path.join(base,file),"utf8").replace(/name="micromaps-request-endpoint" content="[^"]*"/,'name="micromaps-request-endpoint" content="'+(mode==="pages"?"":ENDPOINT)+'"');
            return route.fulfill({contentType:"text/html",body:html});
          }
          return route.fulfill({path:path.join(base,file)});
        });
        await page.goto(BASE+"#"+ID,{waitUntil:"domcontentloaded"});
        const saved=()=>page.evaluate(() => JSON.parse(localStorage.getItem("mm.requests")||"{}"));
        if (mode==="pages") {
          const a=page.locator("#requestIssue"); await a.waitFor({state:"visible"});
          assert.match(await page.locator("#stNote").textContent(),/sign-in.*public/i);
          const opened=ctx.waitForEvent("page");
          await a.click(); const popup=await opened; await popup.waitForLoadState("domcontentloaded");
          const url=new URL(popup.url()); assert.equal(url.origin+url.pathname,"https://github.com/yukij3/micromaps-data/issues/new");
          assert.equal(url.searchParams.get("title"),"microMAPS block: "+ID);
          assert.equal(posted,0); assert.equal((await saved())[ID],undefined);
        } else {
          const act=page.locator("#act"); await page.waitForFunction(() => document.querySelector("#act").textContent==="Request this block");
          await act.click();
          if (mode==="relay") {
            await page.waitForFunction(bid=>JSON.parse(localStorage.getItem("mm.requests")||"{}")[bid],ID);
            assert.ok((await saved())[ID]); assert.equal(posted,1);
            assert.equal(relay.calls.length,0);
            const snapshot=await relay.get(); assert.equal(snapshot.status,200);
            assert.deepEqual(await snapshot.json(),{v:1,ids:[ID]});
            // A stored direct receipt remains acknowledged past legacy ntfy's 13-hour lifetime.
            await page.evaluate(id=>{const r=JSON.parse(localStorage.getItem("mm.requests"));r[id]=Date.now()-14*3600000;localStorage.setItem("mm.requests",JSON.stringify(r));},ID);
            await page.reload({waitUntil:"domcontentloaded"});
            await page.waitForFunction(()=>document.querySelector("#stWord").textContent==="Requested");
            assert.equal(posted,1);
          } else {
            await page.locator("#flash:not([hidden])").waitFor();
            assert.equal((await saved())[ID],undefined); assert.equal(posted,1);
            if (mode==="limited") {
              assert.equal(await page.locator("#flashLink").isVisible(),false);
              assert.match(await page.locator("#flashText").textContent(),/limit/i);
            } else {
              const href=await page.locator("#flashLink").getAttribute("href");
              if(mode==="before") assert.match(href,/^mailto:/);
              else assert.equal(new URL(href).searchParams.get("title"),"microMAPS block: "+ID);
            }
          }
        }
        console.log("PASS",mode);
      } finally { await ctx.close(); }
    }
  } finally { await relay.close(); await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
