# Anonymous map requests (optional)

Static GitHub Pages cannot accept writes. The basic request link opens a GitHub issue for the
visitor to sign in and submit. This links their GitHub username with the block. The normal build
queue reads it without maintainer approval. **No backend or new resource is required for this mode.**

For a single anonymous click, the project can deploy this small serverless Worker. It accepts
only a single on-grid block ID, then publishes it to the project's one fixed, public ntfy topic.
ntfy.sh [supports server-side publishing, not cross-origin browser publishes](https://docs.ntfy.sh/publish/#publishing-from-a-website).
Do not put a token in Pages. The relay itself needs **no** GitHub token, ntfy credentials, mail
access, user account or general-purpose proxy endpoint.

## Before going live

1. The owner chooses a Cloudflare account and approves creating one Workers service, its
   SQLite-backed Durable Object namespace and a workers.dev endpoint. No VPS, custom domain,
   DNS edit or account upgrade is part of this patch. Check the target plan’s quotas before enabling it. Use a deployment identity with Workers edit/deploy
   authority for the target account/service, not an account-wide admin key.
   [Permissions](https://developers.cloudflare.com/workers/authorization/durable-objects/).
   Check that the example rate-limit namespace ID in `wrangler.jsonc` is unused in that account;
   give this project a different unique integer if necessary.
2. Locally, in this directory: `npm install --no-save wrangler@4.177.0`,
   `node --test worker.test.cjs`, then `npx wrangler deploy --dry-run`. The tests use
   Wrangler's pinned Miniflare and esbuild dependencies and replace **all outbound calls**.
   Optional UI smoke: make `playwright-core` available in the same test environment, set
   `CHROME_PATH` to Chromium/Chrome and run `node browser.test.cjs`. It loads the real page
   with local fixtures and never files a real GitHub issue.
3. After explicit deployment approval, run `npx wrangler deploy` here and record the HTTPS
   workers.dev address actually printed. Check `OPTIONS /request` with
   `Origin: https://yukij3.github.io`: expect 204 and that exact allow-origin header. A
   different origin must get 403. These checks do not request a map.
4. In the canonical `web/index.html`, set the `micromaps-request-endpoint` meta content to
   `https://<actual-worker-host>/request`, then export and publish the page. Do not put a
   placeholder or unavailable endpoint there. To roll back, empty the setting. Confirm the
   full path with one authorised missing test block after deployment; a 202 is an upstream
   queue receipt, not a completed map. The map index is the source of truth.

The [edge per-source rate limiter](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
is approximate: six per minute **per location**. It is not the global safety control. All
locations share one SQLite-backed gate: at most 30 upstream attempts per minute and 120 per UTC
day, including failed attempts; successful repeats within ten minutes are coalesced by ID.
A 50 ms per-invocation CPU limit is configured; it does not cap billable public invocations on
a Workers Paid account. The relay refuses oversized payloads, off-grid IDs and foreign origins; CORS is not authentication.
It forwards no client-supplied headers. There is a seven-second upstream deadline. The existing
builder still applies all deduplication, queue, retry and build budgets (8 per round / 40 per
UTC day). During outages or exhausted budgets, a request can wait; a rate limit is not an invitation
to submit it through another channel. No GitHub workflow is invoked directly by the browser or relay.
