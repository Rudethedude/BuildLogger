# RUD-9 integrated candidate — independent QA (RUD-16)

- **Commit under test:** `eb026f12f89366ff190fd5585026dd1a6a1c6e65` (`integration/rud9`, draft PR #2). Nothing else was tested; no product code was edited.
- **Tester:** QA Lead (independent of the RUD-9 developers). Date: 2026-12-19/20.
- **Environment:** macOS (Darwin 27.2), Node v26.14.0, Playwright 1.66.1 + Chromium headless shell 161, Xcode 27.2, JDK 21, Gradle 9.6.0, Android SDK at `/Users/rudykim/Library/Android/sdk`. Isolated `git worktree` under a private `mktemp` dir, free ports picked at random, throwaway `DATA_DIR`s. No deployment, no paid or hosted service, no live Stripe/R2/SMTP, no Render change, no store upload.
- **Method:** I ran the developers' suites to compare with their numbers, **and** wrote my own probes (kept out of the repo): `backend.js` (real server + Stripe/R2 mocks + local SMTP sink), `frontend.js` (the real `index.html` in jsdom talking to a **real** local server, not the fake API the developer suite uses, with my own fault injection), and `ops.sh` (scheduler, SIGTERM, maintenance server, restore-apply on a scratch disk). Raw logs are kept privately because they hold generated admin credentials and test tokens.

## Verdict

**The fixes hold up. I found no new defect that blocks release.** Every RUD-6 finding and every listed fix (F1–F4, B1–B9, ops, harness/sync, native share) is **verified fixed**, with two exceptions: the open native-share memory risk, which is characterised below and **not fixed** (as expected), and the parts that need real devices, signed builds or hosted services, which are listed under limits. I found two new low-severity issues and three documentation nits.

## Per-finding verdicts

| ID | Claim | Verdict | Independent evidence |
|---|---|---|---|
| F1 | Revoke keeps the link until the server confirms `{ok:true}`, with retry on HTTP or network failure | **Verified fixed** | Against a real server: on a network reject, HTTP 503 and a 200 without `ok`, the link stays (locally, in saved data and live on the server) and the window says "still on" with the retry button enabled. A double press while a revoke is in flight sends **1** request, and the button is disabled while busy. On `{ok:true}` the link is removed and the server returns 404 for it. |
| F2 | Late answers from a previous session or report are ignored (poll/create/revoke) | **Verified fixed** | I held each answer, switched from company A to company B (same project/report ids) and then released it. A's late create, late `/api/shares` poll and late revoke did not touch B. B's own link survived A's late revoke. |
| F3 | Enter/Space toggles the account menu once | **Verified fixed** | Enter → 1 toggle (`aria-expanded` false→true). Space → 1 toggle (true→false). An auto-repeat keydown → 0 toggles. |
| F4 | Login/signup/legal links are keyboard-reachable with real hrefs | **Verified fixed** | All 12 login, sign-up, back and legal anchors have an `href`. The page has **0** `<a onclick>` left without an `href`. Legal hrefs resolve to `/privacy` and `/terms`, which return 200. Activating one calls `openLegalPage` once and prevents the default navigation. |
| B1 | Malformed signup/login does not crash the server | **Verified fixed** | Signup with `password` set to `{}`, `[]`, `123` or `null`, and with an object `email`, `name` or `company` → 400. Login with an object or array email/password → 401. A truncated JSON body → 400. The process stayed up. |
| B2 | A failed R2 delete keeps the metadata and is retried | **Verified fixed** | With an R2 mock DELETE returning 503: sweep → 502 `retryable:true, failed:1`, the row is still listed and the object is still in the bucket. The next sweep → 200 `removed:1`, and both the row and the object are gone. |
| B3 | One durable checkout per account, with reuse, expiry, idempotency and no duplicate customers | **Verified fixed** | 5 parallel checkouts → 1 session and 1 customer create. A repeat checkout → same session, `reused:true`. Changing the basket → old session `expired` and a new one opened, with only 1 open at a time. A lost create (3× 500, more than the SDK's 2 retries) → 502, then the retry → 200 with **1** session in total, all under **1** idempotency key across 4 attempts. |
| B4 | A late `invoice.paid`/`payment_failed` cannot reactivate a cancelled subscription | **Verified fixed** | After `customer.subscription.deleted`, a late `invoice.paid`, a late `invoice.payment_failed` and a stale `subscription.updated` that carries `status:active` all left the account `canceled`. Handlers re-read the subscription from Stripe. |
| B5 | Checkout is refused without `STRIPE_WEBHOOK_SECRET` | **Verified fixed** | → 503 `missing:["STRIPE_WEBHOOK_SECRET"]` with **0** Stripe calls. The portal is also refused (503). |
| B6 | A member's billing refresh is refused before any Stripe call | **Verified fixed** | A signed-in member gets 403 on `/api/billing/refresh`, `/checkout`, `/portal` and `/cancel`, with **0** Stripe calls. |
| B7 | CORS preflight allows `X-Blob-Mime` | **Verified fixed** | `capacitor://localhost` and `https://localhost` → 204 with `x-blob-mime` allowed. A foreign origin gets no `Access-Control-Allow-Origin`. |
| B8 | README and `.env.example` list the seven prices | **Verified fixed** (nit D1) | `.env.example` has exactly 7 `STRIPE_PRICE_*`. The README table has 7 rows, but the storage row does not name its variable (see D1). |
| B9 | nodemailer declared and locked; SMTP success and failure via a local sink; invites say "emailed" only when the SMTP server accepted the message | **Verified fixed** | `nodemailer@10.6.8` is in `package.json` and the lockfile (with integrity), and installs from `npm ci`. Sink accepting → member invite `emailed:true` and the message is in the sink. Recipient or DATA rejected → `emailed:false` with the link still returned, and `/api/health` shows the mail failure. Recovery → `emailed:true`. An invited sign-up within 1 minute of a failed send → `emailed:false`. |
| Ops | Same-disk scheduler wired; health warning; clean SIGTERM; guarded restore | **Verified fixed** (Render itself not exercised) | `OPS_SCHEDULER=on` → log `scheduler on: backup, restore-check, watchdog`, `ops-schedule.json` persisted, and `/api/health` reports `scheduler: warn` ("no alert channel"). The scheduler is off by default outside production. SIGTERM → rc 0 within 1 s. `restore-apply --confirm` is refused (rc 1, DB byte-identical) with no maintenance lock and with a stale (dead-pid) lock. The maintenance server returns 200 `maintenance` on health and 503 on the API, holds `MAINTENANCE`, and removes it on SIGTERM. A corrupt candidate is refused. With no `--confirm` it does a dry run only. `--confirm` swaps the DB in and keeps the old live DB **byte-identical** in `pre-restore-<time>/`; nothing is deleted. Developer `opsschedulecheck` 76/76 and `opswirecheck` 14/14 cover non-overlap, timeouts and queued alerts; I did not re-derive those with a separate probe. |
| OPERATIONS.md | Render rollback/restore steps | **Reviewed — sound** (nits D2, D3) | The Render sections match the tools' real behaviour as probed above: Start Command swap to the maintenance server, verify with `restore-check --keep`, dry run, then `--confirm`, undo by moving `pre-restore-*` back. |
| Harness/sync | Portable; per-target checked/skipped; `--release` fails without an HTTPS URL | **Verified fixed** | No `/home/claude`, fixed `/tmp` or broad `pkill` in `test/`, `tools/` or `ios/tests`. The runner uses a private per-run TMPDIR and kills by process group. `sync --check` before `cap sync`: website/www checked, ios/android **skipped** (stated, rc 0). After `npx cap sync`: all five checked. `--release`: rc 1, and after `cap sync` the only problem left is "no public https server". `assembleRelease` is refused: "BUILDLOG_SERVER_URL is empty or not https". |
| iOS share | Per-share dirs, a slow receiver's files never deleted, busy on overlap, aged cleanup | **Verified fixed** (logic only) | `ios/tests/photosharecheck.sh` 24/24 on this Mac, including 64 concurrent requests → exactly 1 enters. Code review: the busy answer *resolves* `{busy:true}`, so the page does not fall through to Web Share. The unsigned simulator build is `BUILD SUCCEEDED`. |
| Android share | Same | **Verified fixed** (logic only) | `testDebugUnitTest`: `ShareFilesTest` 5/5 plus the example test 1/1. `assembleDebug` OK. Busy is handled with `AtomicBoolean` and resolves `{busy:true}`. Base64 is decoded in a streamed 64 KB chunk per file. |
| Memory risk | All photos in one base64 bridge message | **Not fixed — confirmed** | See below. |

### Native share memory risk (open, not fixed)

`sharePhotoFiles` (`public/index.html` ~22660) converts **every** selected photo to base64 at once (`Promise.all(files.map(blobToBase64))`). It sends them as one `PhotoShare.share({files:[...]})` call, which Capacitor serialises into a single JSON bridge message. The native side then materialises the whole array (`call.getArray("files")`) before decoding. Per-file decoding is now incremental, but the peak is still set by the bridge.

At the same moment the WebView holds the File blobs (1×), the base64 strings (~1.33×, stored as UTF-16 in the JS heap) and the serialised message, and native holds the parsed copy. That is very roughly 4–6× the total photo bytes. 40 photos × 3 MB (120 MB) could mean about 0.5–0.7 GB of transient memory, which is enough to get a WebView or app killed on older phones. This is a characterisation from the code; no device measurement was made. Suggested fix: send files one at a time (begin/append/finish) or by blob URL/path.

## New issues found

**N1 — Low (UX). A revoke can get stuck on a link the server has already replaced.**

`POST /api/reports/share` deletes that report's earlier share rows (`server.js` ~3438). Once a report's link has been rebuilt elsewhere (another device or tab), the old token gets 404 on revoke. The client deliberately treats every non-`ok` answer as "still on", so the stale copy can never be cleared.

*Reproduce:*
1. Make a link for report r1.
2. Rebuild r1's link through the API (same account).
3. Press "Turn it off" in the first window twice.

*Result:* both attempts leave the old token in place. The window says "The link is still on: No such link Try again when you are back online." That is wrong on two counts: the link is already dead, and the user is not offline.

*Impact:* no security exposure, because the old link no longer works. It is a confusing state that clears only when the state sync brings in the new token.

*Suggestion:* on 404 for a token this account issued, drop the local copy (or re-fetch `/api/shares`), and word the message by status.

**N2 — Low (docs). The self-managed restore conflicts with the guarded tool.**

OPERATIONS.md "Restoring from a backup" (self-managed box) still tells you to `cp` the backup over the live `buildlog.db`. It does not use `restore-apply.js`, even though the tool now handles integrity checks and safe moves of the sidecar files. The server does not use WAL mode, so the risk is small: a hot `-journal` after a crash. But the two procedures disagree. Suggestion: point the self-managed path at `restore-apply.js` as well.

### Nits

- **D1** — README price table: the "Extra Storage" row does not name `STRIPE_PRICE_STORAGE`, unlike the other six rows.
- **D2** — OPERATIONS.md Render rollback: rolling code back to a commit **before** RUD-9 also removes the in-process backup scheduler and watchdog. Backups would then stop until the rollback is undone. Worth a line in step 2.
- **D3** — `tools/sync.js` release URL check rejects `localhost`, `127.*`, `10.*` and `192.168.*`, but not `172.16–31.*` private addresses.

Not a defect: when an invited person signs up within one minute of a **successful** invite email, the response says `emailed:true` without sending again. That is the one-email-a-minute throttle (`server.js` ~691), and it refers to the email that did go out.

## Commands and counts

| Command | Result |
|---|---|
| `npm ci` (buildlog-server) | OK. `npm ls nodemailer` → 10.6.8 |
| `node test/regression-baseline.js` (first run, no Chromium installed) | 36 passed, 1 timeout (`stripeui`, slow under CPU load from my parallel jobs), 3 skipped (browser) — 1154/1154 assertions |
| `--only stripeui,contrast-light,contrast-dark,helpui` after `npx playwright install chromium`, timeout 400 s | stripeui 80/80, contrast-dark passed, helpui 43/43. contrast-light timed out under load, then passed alone. |
| `npm run test:release` | **39 passed, 1 failed (sync), 0 skipped — 1277/1277 assertions**. Matches the developers' 39/40. In this run the sync step also listed ios/android because it started before my `cap sync` finished. Re-run after: the only problem is the missing HTTPS URL. |
| `node tools/sync.js --check` (after `npm ci && npx cap sync` in buildlog-app) | all five targets checked, rc 0 |
| `node tools/sync.js --release --check` | rc 1, 1 problem: no public https server URL |
| QA `backend.js` | **45/45** |
| QA `frontend.js` (real server) | **24/24**, plus the N1 reproduction |
| QA `ops.sh` | **13/13** |
| `sh ios/tests/photosharecheck.sh` | 24/24 |
| `xcodebuild -scheme "Buildlogger App" -sdk iphonesimulator CODE_SIGNING_ALLOWED=NO build` | BUILD SUCCEEDED |
| `./gradlew testDebugUnitTest assembleDebug` (JDK 21, ANDROID_HOME set) | ShareFilesTest 5/5, ExampleUnitTest 1/1, `app-debug.apk` built |
| `./gradlew assembleRelease` | refused at `preReleaseBuild` — BUILDLOG_SERVER_URL empty / not https |

## Limits (not verified here)

- **No real devices or emulators were run.** The iOS share sheet, the UIKit presentation, the Capacitor bridge, slow receivers in practice, and the Android `ShareFilesDeviceTest` (instrumented) are untested. The memory risk is not measured on hardware.
- **No signed archives.** iOS needs an Apple team and Android a keystore (owner inputs).
- **Hosted services:** no Render deploy, maintenance swap or Shell. No real Stripe test-mode webhooks: a mock was used, with real signature verification. No real R2: an S3 mock was used. No real SMTP provider: a local sink was used. No ntfy.
- **Scheduler:** non-overlap, the job timeout kill and the alert-queue retry are covered only by the developer suites (`opsschedulecheck`, `opswirecheck`). My probe covered wiring, health, persistence and SIGTERM.
- **Owner inputs still pending, which are release gates and not QA failures:** the HTTPS server URL, company/legal details, the Apple team and the Android keystore.
