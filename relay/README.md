# Anonymous map requests (optional)

Static GitHub Pages cannot accept writes. The basic request link opens a GitHub issue for the
visitor to sign in and submit. This links their GitHub username with the block. The normal build
queue reads it without maintainer approval. **No backend or new resource is required for this mode.**

For a single anonymous click, the project's serverless Worker accepts only a canonical
on-grid block ID. It commits the ID to one SQLite-backed Durable Object and only then
returns a matching 202 receipt. Its CORS-exposed `X-Queue-Expires` header records the
actual queue expiry, so duplicate acknowledgements do not extend the browser's timer. No third-party write service is on the acceptance path.
Public ntfy currently returns 429 to the former relay, so ntfy remains a legacy request
source and notice channel, not a dependency of this new submission. There is no GitHub
write token, ntfy credential, mail access, general proxy, or user account.

The normal build clock reads a bounded snapshot from `GET /queue`. The response is
`{"v":1,"ids":[...]}` with public block IDs only: no times, IPs, or caller identities.
Reading does not consume the queue. A crash or failed build leaves the ID available;
the published map index suppresses completed or refused blocks. IDs stay eligible for seven
days, are deleted on the next write after expiry, and occupy at most 960 rows. A 202 is not a
promise of completion under sustained overload: the builder can attempt 40 blocks per UTC
day, and requests can expire before their turn. Duplicate IDs
do not consume the admission budget again during their retention window. The list is cached
for 20 seconds; cache misses have a common edge-location rate limit and failures are retried
by the normal clock. No extra namespace or credential is required.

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
   Wrangler's pinned Miniflare and esbuild dependencies and reject **any outbound call**.
   Optional UI smoke: make `playwright-core` available in the same test environment, set
   `CHROME_PATH` to Chromium/Chrome and run `node browser.test.cjs`. It loads the real page
   with local fixtures and never files a real GitHub issue.
3. After explicit deployment approval, run `npx wrangler deploy` here and record the HTTPS
   workers.dev address actually printed. Check `OPTIONS /request` with
   `Origin: https://yukij3.github.io`: expect 204 and that exact allow-origin header. A
   different origin must get 403. Check that `GET /queue` has the JSON schema above.
   These checks do not request a map.
4. In the canonical `web/index.html`, set the `micromaps-request-endpoint` meta content to
   `https://<actual-worker-host>/request`, then export and publish the page. Do not put a
   placeholder or unavailable endpoint there. To roll back, empty the setting. Confirm the
   full path with one authorised missing test block after deployment; a 202 is a persisted
   queue receipt, not a completed map. The map index is the source of truth.

The [edge per-source rate limiter](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
is approximate: six per minute **per location**. It is not the global safety control. All
locations share one SQLite-backed gate: at most 30 new admitted IDs per minute and 120 per UTC
day. Limits and insertion are committed atomically. A storage failure returns an error, not a receipt.
A 50 ms per-invocation CPU limit is configured; it does not cap billable public invocations on
a Workers Paid account. The relay refuses oversized payloads, off-grid IDs and foreign origins; CORS is not authentication.
It makes no outbound publish. The existing
builder still applies all deduplication, queue, retry and build budgets (8 per round / 40 per
UTC day). During outages or exhausted budgets, a request can wait; a rate limit is not an invitation
to submit it through another channel. No GitHub workflow is invoked directly by the browser or relay.
