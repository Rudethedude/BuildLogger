# Agent sync log — read this first, update it last

Every AI session on Build Logger (Claude or Codex) reads this file before
starting work and adds a line to the **Log** when it finishes. Claude finds its
instructions in `CLAUDE.md`, Codex and other agents in `AGENTS.md`. This covers:

| Session | Machine | Where its own transcript lives (not in git) |
|---|---|---|
| Claude in Xcode (iOS) | Mac | `~/Library/Developer/Xcode/CodingAssistant/ClaudeAgentConfig/projects/-Users-rudykim-Desktop-BuildLogger-buildlog-app-ios-App/*.jsonl` |
| Claude in Android Studio | Mac | `~/.claude/projects/-Users-rudykim-Desktop-BuildLogger-buildlog-app-android/*.jsonl` |
| Claude desktop / Claude Code | Mac | `~/.claude/projects/-Users-rudykim-Desktop-BuildLogger*/` |
| Any Claude session | PC | `%USERPROFILE%\.claude\projects\...` on the PC |
| OpenAI Codex (CLI or cloud) | Mac / GitHub | Codex's own history; reads root `AGENTS.md` |

Transcripts and memories stay on the machine that made them. **This file, in
git, is the only thing every session on every machine shares.** Anything
another session needs to know goes here, and gets committed and pushed.

## Source of truth

- **The Mac is the main work computer.** Its checkout at `~/Desktop/BuildLogger/`
  is the latest build of the website, server, iOS app, Android app and growth model.
- GitHub `https://github.com/Rudethedude/BuildLogger` branch `main` carries
  changes between machines. The PC is secondary: `git pull` before working
  there, commit and push when done, then pull on the Mac.
- What's in the repo:
  | Folder | What |
  |---|---|
  | `buildlog-server/` | Server, and the website (`public/index.html`) |
  | `buildlog-app/` | The app (iOS + Android) — office and field crew alike |
  | `growth-model/buildlogger-growth-model.html` | Growth model (standalone page) |
- Keep one file name per document and let git keep the versions. Don't save
  `_v2` / `_14_6` copies or edit stray copies in Downloads.
- Old copies in `~/Downloads/buildlog-*` and `~/Downloads/buildlogger-growth-model_14_6.html`
  on the Mac are obsolete; the repo is the copy to edit.

## Rules for every session

1. **Start:** `git pull` and read this file and `buildlog-app/AGENTS.md`.
2. Change the shared page (`buildlog-server/public/index.html`), not native
   code, then `node tools/sync.js` and `npx cap sync` so the website, iOS and
   Android stay identical. Native changes go to both platforms.
3. After editing the page, `node --check` each inline `<script>` block: one
   duplicate top-level name (e.g. `blobToBase64`, Dec 6) kills the whole app.
4. **Finish:** add a Log line (date, machine/session, what changed, what the
   other platform still needs), commit, push.
5. If the Log shows another session mid-task on the same files, don't edit them.

## Machine notes

- **Mac / Xcode session:** since 2026-12-14 it can write to the home folder,
  so it can run Gradle (`JAVA_HOME=~/.local/jdk-21 ./gradlew assembleDebug`)
  and the `BuildLog_Test` emulator itself. If `touch ~/.gradle/x` ever hangs
  again, Android builds go back to the Android Studio session.
- **Checking the Android app's page:** `adb forward tcp:9333
  localabstract:webview_devtools_remote_<pid>` then drive it over the DevTools
  protocol. To reach a local test server from the app use `adb reverse
  tcp:<port> tcp:<port>` and `http://localhost:<port>` (`10.0.2.2` is blocked
  as mixed content from the app's https page). A saved fingerprint sign-in
  opens Android's fingerprint prompt on launch, which blanks screenshots.
- **Mac / Android Studio session:** can run Gradle and the `BuildLog_Test`
  emulator; its edit tool runs out of memory on `index.html` (~24k lines),
  so page edits there go through an exact-match Node script.
- **PC:** Windows checkouts need `git config core.symlinks true` (and Developer
  Mode on) or the `AGENTS.md` / `CLAUDE.md` links become one-line text files.
  Mac-only paths in `AGENTS.md` (`~/.local/node`, `~/.local/jdk-21`) don't apply.

## Current state (2026-12-13)

- `main` at `c4a62f9` ("Sign-up by an invited team member joins that team"),
  level with GitHub; working tree clean.
- All page copies identical (server `public/`, `www/`, iOS, Android).
- Android debug build rebuilt Dec 12 with that page and checked on
  `BuildLog_Test` (fingerprint sign-in).
- iOS: last build attempt stopped on signing because Xcode's run destination
  was a real iPhone; pick a simulator (or set a development team) and rebuild.
- Open items: launch screens; Render deployment URL for `BUILDLOG_SERVER_URL`.

## Log

Newest last. One line each: `date · machine/session · what changed · follow-up`.

- 2026-12-04/05 · Mac/Xcode · login-first, biometric sign-in, Back button,
  project moved to `~/Desktop/BuildLogger` as one repo, renamed Build Logger,
  BL icons, crew app fixed.
- 2026-12-06/07 · Mac/Xcode · Photos tab: icons, tap-to-preview, long-press
  select, keyboard lift, PhotoShare plugin (iOS + Android), blobToBase64 fix.
- 2026-12-07 · Mac/Android Studio · Photos hint now has a Select button;
  Android verified. iOS needed a rebuild.
- 2026-12-10 · Mac/Xcode · `3c920f9`, `6d4f50b`, `c4a62f9` pushed (phone
  layout, photo selection/sharing, Gradle 9.6, invited sign-up joins team).
- 2026-12-12 · Mac/Android Studio · synced Xcode through 12-12 22:15Z,
  Android rebuilt and checked. Nothing for iOS.
- 2026-12-13 · Mac/Claude desktop · added this file so PC and Mac sessions
  share one log; no code changes.
- 2026-12-13 · Mac/Claude desktop · Mac made the main work computer; growth
  model (Dec 2 version, from `~/Downloads/..._14_6.html`) added as
  `growth-model/buildlogger-growth-model.html`. Nothing new on GitHub from the PC.
- 2026-12-13 · Mac/Xcode · readiness check, no code changes. Not store-ready:
  `BUILDLOG_SERVER_URL` empty (no Render deploy), demo accounts on sign-in,
  no in-app account deletion, no privacy/terms pages, no iOS team / Android
  release signing, Capacitor launch screens, no release builds (AAB/IPA).
- 2026-12-13 · Mac/Xcode · store prep: demo accounts hidden unless local-only
  (`html.local-only`); in-app account deletion (Security → Delete my account,
  `POST /api/account/delete`; owner = whole account via `purgeAccount`, which
  admin delete now uses too and which also clears members/shares and cancels
  Stripe; member = own sign-in only); draft `/privacy` and `/terms` pages with
  highlighted placeholders + links on sign-in, sign-up, Security; location
  permission declared (iOS owner Info.plist, owner + crew Android manifests);
  BL launch screens (iOS Splash.imageset, Android splash.png ×11, Android 12+
  `windowSplashScreenBackground`). seat/bill/field tests pass; iOS builds.
  **Android Studio: rebuild + check launch screen, location prompt, Delete
  account.** No iOS simulators installed on the Mac (Xcode → Settings →
  Components) so the sign-in screen wasn't checked visually.
- 2026-12-14 · Mac/Xcode · checked store prep on both apps. iOS (iPhone 18 Pro
  sim + Safari against a test server): sign-in hides demo accounts with a
  server and shows Privacy · Terms; sign-up agreement line; Security → Delete
  my account works (owner account removed, login 401); location string in the
  built app. iOS launch screen changed to a small centred BL mark
  (Splash.imageset 160pt @1x/2x/3x, contentMode center, brand-blue
  background): the simulator draws no launch screen at all (black even with
  a blue background), so **confirm it on a real iPhone**. Android rebuilt
  here (Gradle 9.6) and run on BuildLog_Test: BL launch screen shows; location
  prompt appears and returns a fix; server mode hides demo accounts, shows
  links; Delete account works. Deleting removed the emulator app's saved
  fingerprint sign-in (re-enable in Security if needed).
- 2026-12-14 · Mac/Xcode · older-phone gaps fixed. iOS 15.0–15.3: every
  unguarded `dvh` size in index.html now has a `vh` fallback before it, and
  the two rules that mixed `:focus-visible` with other selectors are split
  (pre-15.4 iOS drops a whole rule it can't parse). Android: owner app
  `capacitor.config.ts` sets `android.minWebViewVersion: 80` (the page uses
  `?.`), so an outdated WebView gets Capacitor's update message instead of a
  blank app. Crew app page doesn't use `?.`, left at the default. Both apps
  build; Android checked on BuildLog_Test. Not yet run on an iOS 15
  simulator or an Android 7 emulator.
- 2026-12-16 · Mac/Xcode · added root `AGENTS.md` so OpenAI Codex (and other
  AGENTS.md readers) get the same rules as `CLAUDE.md`: read this log and
  `buildlog-app/AGENTS.md` first, review-only unless asked, one source page,
  syntax-check, both platforms, log + commit + push when done. No code changes.

- 2026-12-16 · Mac/Codex · Verified GitHub access and all four project folders on main. No code changes or platform follow-up.

- 2026-12-16 · Mac/Xcode Claude · Fixed Codex review findings 1–23 (24 = privacy/terms need Rudy's company details). Server: admin = owner only; subs see only their projects' files/media tokens; role checks on storage blocks, invites, shares, crew code, uploads ack, sweep; admin password never logged (prod needs ADMIN_PASSWORD; render.yaml sets NODE_ENV=production); Sign Out All / password change end other sessions, sessions expire when idle (30 d owner, 90 d crew); sweep keeps trash/reports/shares/snapshots/pending crew files + 7-day grace; crew batches de-duplicated by batchId; video quota no longer blocks crew photos; Stripe cancel + media deletes retried via pending_cleanup; seat emails marked only when sent; company settings merged. Page: workspace cleared between accounts, failed load signs out instead of carrying data; outbox per account; local passwords salted-hashed; merge no longer skips local changes; crew uploads filed (GPS kept, unmatched → "Unfiled crew photos") before ack; settings synced; Export All includes media + settings. Crew app: queue tagged by company, sends locked, batchId. Share plugins (iOS + Android) keep duplicate names apart. Release guards: `node tools/sync.js --release`, Gradle preReleaseBuild and an Xcode Release run-script refuse builds without an https server URL. Growth model ceiling hidden when signups grow. New tests: test/securitycheck.js, test/reliabilitycheck.js (SWEEP_GRACE_DAYS=0). Both apps built here; nothing pending on the other platform.

- 2026-12-16 · Mac/Xcode Claude · Codex follow-up on e4f580e. Android release guard fixed (`m != null && m.find()`; tested missing/http refused, https passes). Server: raw uploads need write access (#6); a deleted account with a subscription always queues the cancellation, even with billing unconfigured (#13); videocheck counts video and photo bytes separately. Page: billing reset with the workspace, and every sign-in/out bumps a session number so late saves, pulls, crew-photo checks and photo uploads from the previous account are dropped (#3); local passwords now PBKDF2-SHA256 310k via WebCrypto, older hashes upgraded at sign-in (#8); restore stages and checks files, warns what's missing, keeps current data if applying fails (#23); old untagged photos are offered (only ones this account's jobs use) instead of left stranded. Crew app: a send is pinned to the sign-in it started under and stops on change (#12); batches are fixed and stored so a retry resends the same photos under the same id (#16); untagged photos are asked about, never claimed. Growth model: no ceiling with shrinking signups, new copy (#22). New test/clientcheck.js (36/36, jsdom like smoke.js); security 35/35. Still open: #19 needs the live https server address, #24 needs Rudy's company details. Both apps built here.

- 2026-12-17 · Mac/Xcode Claude · Retired the separate crew app (Rudy's choice, option 1): field crews use the one Build Logger app as team members with their own sign-in (one seat each, added in Your Team). Removed `buildlog-field-app/`, `public/field.html`, field icons/manifest, `/field`, `/api/field-login`, `/api/field-code*`, `/api/field/*`, crew-phone seat counting and the Team window's crew-phone rows; on start the server signs out leftover crew sessions and clears `field_devices`. New accounts start with billed_people=1 so the first person added is announced. Help (job-site articles rewritten for the main app), pricing copy, privacy/terms, sync.js (owner page only), docs and tests updated; fieldcheck/fieldui/e2e removed. All server suites pass (security 32, reliability 14, seats 103, bill 50, ops 60, video 33, sigv4 8, head 81, stripe 103, r2 33), smoke 53, clientcheck 27. iOS + Android built. Leftover untracked build output in `buildlog-field-app/` (node_modules, ios, android) can be deleted by hand; the crew app's store listings, if any were created, should be withdrawn.

- 2026-12-17 · Mac/Xcode Claude · Checklist tab fix: switchPhase() always drew the Photos view, so picking another phase (chips, phone picker, folder tree) while in Checklist threw you back to Photos. It now re-renders the current tab when not on Photos. Checklist with no phase picked shows the phase chips; the phone picker shows "Choose…" when nothing is picked (fsPickHTML). New test/checklistcheck.js (11/11; old page failed 7 of 9). smoke 53, clientcheck 27. iOS + Android built; nothing pending on the other platform.
- 2026-12-17 · Mac/Xcode Claude · Codex Dec 17 review A–G. A: sign-out now clears teamData and defaultCrew as well as the roster, so the next account inherits no people; B: billing left out of the shared document (serverPayload) and ignored in synced documents on a server; signed-in api() answers from an older session fail as "stale" and every team/billing call drops them; C: restoreBackup bound to the session that started it (stops after any wait if the account changed); D: server enforces Upload/View/None per member (stateForMember/memberWrite; files, video tokens, upload links, upload-link photos, report shares), and members sign in as themselves (`srv<memberId>`) so the app agrees; E: team add/remove/turn off/on reconciles the live Stripe subscription (reconcileSeats: compare-then-update, one at a time per account, `seat-sync` rows in pending_cleanup retried every SEAT_SYNC_RETRY_MS); F: send-only drain for phones still signed in to the retired crew app until CREW_DRAIN_UNTIL (default 2027-03-31), field_devices no longer deleted, recovery documented in README/OPERATIONS; G: growth-model break-even runs the simulation to 240 months (Codex case → month 41). New tests: isolationcheck 21, accesscheck 43, seatsynccheck 26, crewdraincheck 13+4, growthcheck 9 (all fail on a42c052). All suites pass; iOS + Android build · Rudy: (1) a member is now limited to jobs whose people list has them — use "Add to all projects" in Your Team for existing jobs; (2) confirm the drain end date; still needed: the real HTTPS server URL and company details for privacy/terms
- 2026-12-17 · Mac/Xcode Claude · Codex review of e4d241a, items 1–7. 1: a person's own None/View now travels roster → defaultCrew (m.access) → new jobs/phases (personDefaultLevel), and the server falls back to entry access → roster access → group default; 2: recycle bin filtered phase by phase (deleted jobs show only visible phases, deleted phases/photos follow their phase, files too) and a member's empty/restore never loses hidden data; 3: report links and upload links held to member access on create/list/revoke, and a link serves only files in its document, of the account, that the member may open; 4: isOwner() is the account owner only — canEditCompanySettings / canEditJob / canDeleteJob / phaseLevelFor gate the UI the way memberWrite does; 5: billing never read from, written to or returned in the shared document (stored legacy block left in place), /api/billing gives non-owners no card/subscription id/Stripe key; 6: reconcileSeats keeps seat changes owed while Stripe is unconfigured and retries at start-up and every interval; 7: recovery options for already-signed-out crew phones documented in README (not built). New tests: memberrulescheck 46, memberuicheck 20, seatconfigcheck 9 (all fail on e4d241a). All suites pass; iOS + Android build · Rudy: confirm CREW_DRAIN_UNTIL (2027-03-31 placeholder); decide on the owner-approved send-only recovery sign-in for signed-out crew phones, and whether 910085c ever ran on a real server; still needed: real HTTPS server URL, company details for privacy/terms
- 2026-12-17 · Mac/Xcode Claude · Removed the crew app completely (Rudy: never deployed, no crew app will be used): server drain routes (/api/field/bootstrap, /api/field/photos), CREW_DRAIN_UNTIL, field sessions, field_devices table, accounts.field_code, invite_uploads.batch_key, crew invite filter; restore-check no longer expects field_devices; crewdraincheck.js deleted; README/OPERATIONS/AGENTS recovery notes removed; untracked buildlog-field-app/ folder deleted. Tests now only assert the crew routes are gone (404). All suites pass; iOS + Android build · still needed: real HTTPS server URL, company details for privacy/terms

- 2026-12-18 · Mac/Paperclip Engineering Lead · Recorded clean e3f39aa review baseline and release gaps (empty server URL, legal placeholders); coordinated RUD-2–8 specialist reviews and prerequisites; no product changes · both platforms await fresh specialist verification and final regression after authorized fixes.
- 2026-12-18 · Mac/Paperclip iOS RUD-4 · Reviewed e3f39aa: source/www match, 2 inline scripts parse, Info.plist valid; no product edits. Xcode 27.2 project load blocked by sandbox CoreSimulator access (no fresh build verdict); generated native assets/dependencies absent. Release still needs HTTPS URL, Apple team, final policies, archive/privacy and device QA; both platforms must sync/rebuild after endpoint is set. Full evidence in RUD-4 ios-readiness-review document; Desktop not compared.

- 2026-12-18 · Mac/Paperclip QA Lead (RUD-6) · Independent QA baseline e3f39aa: 325 assertions pass; report/evidence in qa-reports/RUD-6-*. SMTP dependency omission and portable-test/sync-reporting gaps reproduced; no application edits · Both native platforms and hosted Render/R2/Stripe still need verification; real HTTPS URL and approved privacy/terms details remain release gates.
- 2026-12-19 · Mac/Paperclip Frontend Engineer (RUD-10, branch fix/rud9-frontend) · RUD-9 frontend F1–F4 in buildlog-server/public/index.html only. F1: revokeApprovalLink keeps the report's link until the server answers {ok:true}; HTTP/network/unconfirmed answers show a role=alert error and a "Try turning it off again" button; button disabled while sending, double press sends once; bound to the report/session it started on. F2: create/revoke/refreshApprovals check the session number after every await (and the share window's report), so A's late answers never touch B even with matching project/report ids; an older link list cannot bring back a link this session turned off. F3: account menu inline onkeydown removed and the delegated Enter/Space handler skips defaultPrevented/repeat keys, so one press = one toggle. F4: login/signup/back/landing anchors get href (+preventDefault); Privacy/Terms point at API_BASE + /privacy|/terms, open in a new tab with rel=noopener. New test/approvalkbcheck.js 75/75 (original page: 21 F1 failures, then hangs on the double-press check). smoke 53 (path-patched temp copy), clientcheck 27, isolationcheck 21, checklistcheck 11, memberuicheck 20; 2 inline scripts parse · Not run: tools/sync.js / npx cap sync (www copy is stale on purpose; parent regenerates when integrating), native builds, server suites that need a live :3000.
- 2026-12-19 · Mac/Paperclip Backend RUD-11 · Branch fix/rud9-backend from 6e34468 (eb4a020, d673a74, 87628fa, 6e78e4a): B1 signup/login input validation + async route guard; B2 R2 delete failures keep blob rows and retry; B3 durable one-checkout-per-account (checkout_attempts, idempotency keys, expire-before-replace); B4 webhooks re-read Stripe and apply only the current subscription (late invoice.paid/payment_failed cannot reactivate), per-account billing queue; B5 billing needs STRIPE_WEBHOOK_SECRET; B6 member refresh refused; B7 CORS X-Blob-Mime; B8 seven-price docs; B9 nodemailer ^10.6.8 declared, SMTP verified at boot, health mail check, emailed only on acceptance. test/backendsuite.cjs: 19 suites pass on local mocks only · not pushed (no GitHub credential in agent env); RUD-14 start-operations hook not wired (file not on this branch; deliverMail() is the confirmed-delivery adapter); live Stripe/SMTP/R2 untested; real HTTPS URL and legal details still release gates.
- 2026-12-19 · Mac/Paperclip Test Automation RUD-15 · fix/rud9-regression-harness (adopts d9603f9): `npm run test:regression` runs every local suite isolated (own servers/data/ports/mocks, process-group cleanup, no /home/claude, /tmp/claude-0 or pkill), discovers new test/*.js, skips missing Playwright/Chromium visibly; `test:release` fails on any skip. tools/sync.js reports source/website/www/iOS/Android checked/skipped/failed, verifies native public assets + capacitor config, --release requires all targets and the HTTPS URL. Dev deps pinned in an isolated package-only commit (jsdom 26.1.0, fake-indexeddb 6.2.4, playwright 1.66.1, aws4 1.13.2). 942/942 assertions, 30 suites pass on Node 26.14.0; contrast/helpui not run (no Chromium here); --release fails as expected (no HTTPS server URL). No app/native/server.js edits · still needed: HTTPS server URL, company details, browser + device runs, independent QA after integration.
- 2026-12-19 · Mac/Paperclip DevOps (RUD-14, branch fix/rud9-ops) · Render same-disk operations: new tools/operations.js + tools/start-operations.js run backup (nightly, off-host R2 only), restore drill (weekly) and watchdog (15 min) inside the web service, one at a time, with timeouts that kill the whole process group, a lock file on the data disk, state in DATA_DIR/ops-schedule.json and an alert outbox that is only cleared once delivery is confirmed; watchdog --emit-json + Render remedies; restore-check --server (rollback schema check), OPS_SCHEDULER=off for its throwaway server, temp copy cleaned up on failure; tools/maintenance-server.js + guarded tools/restore-apply.js (moves the live db/wal/shm aside, never deletes); OPERATIONS.md "Running on Render" (two monitors, code rollback vs data restore, R2 staging/prod); render.yaml alert envs/notes; opscheck no longer hardcodes /tmp/claude-0. New test/opsschedulecheck.js 76/76, opscheck 60/60. server.js NOT changed · backend must wire startOperations (OPERATIONS.md §6) and add package script; owner applies Render/R2/monitor config; nothing deployed.
- 2026-12-19 · Mac/Paperclip iOS RUD-12 · PhotoSharePlugin.swift: each share gets its own tmp/share/<secs>-<UUID>/ folder (later shares and sheet close no longer delete files a slow receiver may still read); folders >7 days removed once per launch by name-encoded age (no file-timestamp API); one share at a time (overlap resolves {shared:0,busy:true} so the page does not open a second sheet); topmost presenter + watchdog; per-file decode, payload dropped after write. New ios/tests/photosharecheck.sh (24/24); typecheck iOS 15, Debug sim build, simulator run pass. Evidence: qa-reports/RUD-12-ios-share-lifecycle.md · Android: same folder/cleanup/busy intent still needed; one-message base64 batch is the real memory risk → proposed begin/addFile/present bridge needs a shared-page change on both platforms.
- 2026-12-19 · Mac/Paperclip Android RUD-13 · PhotoShare: per-share `share/<unix-seconds>-<uuid>/` folders, no delete on close/next share, launch cleanup by folder-name age (>7 days old or ahead, other names kept), busy call resolves `{shared:0,busy:true}`, failed write/sheet removes its folder, streaming one-file-at-a-time decode; release versionCode/Name via Gradle properties and signing from owner-supplied keystore.properties/env (refuses unsigned release); see android/RELEASE.md. ShareFiles JVM tests pass via javac with android.util stubs; no Android SDK/emulator here, so Gradle build, plugin compile, instrumented and device Back/rotation/keyboard/offline/permission/share checks NOT run. Batch base64 bridge peak unchanged (needs shared-page begin/addFile/present change).
- 2026-12-19 · Mac/Paperclip Engineering Lead (RUD-9 integration, branch integration/rud9) · Merged frontend (main 35c2192), backend fix/rud9-backend e2984e6, harness fix/rud9-regression-harness ad9ba72, ops fix/rud9-ops 7c27f9e, iOS fix/rud9-ios 4c0f10b, Android fix/rud9-android f75abeb. Resolved package-lock (nodemailer 10.6.8 + pinned dev deps) and opscheck temp-dir conflicts. Wired tools/start-operations into server.js (alerts via deliverMail → ALERT_EMAIL, scheduler check in /api/health, SIGTERM stop); new test/opswirecheck.js 14/14 (6 fail unwired). Harness treats billingharness/mailsink as helpers. test:regression 37 suites 1234/1234; test:release with Chromium 39/40, only failure = no HTTPS server URL (intended guard). sync --check all five targets checked after npx cap sync. iOS simulator Debug build (unsigned) succeeded; iOS photosharecheck 24/24; Android assembleDebug + unit tests (ShareFilesTest 5/5) pass; assembleRelease refused without HTTPS URL (intended) · Not verified: devices, archive/signing, hosted Render/R2/Stripe/SMTP, independent QA pending on this exact commit. Still needed: HTTPS server URL, company/legal details, Apple team, Android keystore.
