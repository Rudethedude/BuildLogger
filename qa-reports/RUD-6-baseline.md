# RUD-6 independent QA baseline — 2026-12-18
Baseline: main e3f39aa6fea3bd7a648bdc7bb87496469117342b. git pull: already up to date; initial tracked working tree clean. Shared checkout with other agents; no application changes. Node 26.14.0. Temporary dependencies installed separately (express 4.22.3, bcryptjs 2.4.3, stripe 22.6.0; current jsdom/fake-indexeddb). This is not a lockfile-reproducible complete CI run.

## Recommendation
**NO-GO for production/store release.** Local checks support the specific behaviors below only. No fix commit was supplied for a final independent retest. Engineering Lead should return exact candidate commits to RUD-6 for regression testing before readiness changes.

## Findings
### QA-1 — P2: SMTP configuration in Render cannot enable email on a clean deploy
Files: buildlog-server/render.yaml:24 (npm ci), :81; buildlog-server/package.json dependencies; buildlog-server/server.js:2797–2801.
Reproduce: install declared runtime packages; start isolated server with SMTP_URL=smtp://127.0.0.1:9; sign up and POST /api/members with a new test address.
Expected: installed mail transport attempts configured delivery (a deliberately unavailable transport can fail delivery).
Actual: status 200, emailed:false, joinUrl present; startup says "SMTP configured" but invitation logs "SMTP_URL is set but nodemailer is not installed". No transport is available. Declared package/lock omit nodemailer. Manual link fallback works.
Fix: declare and lock nodemailer as a runtime dependency; report mail readiness accurately; test with local SMTP sink. No real mail was sent. README's manual npm install workaround does not persist through the blueprint's clean npm ci.

### QA-2 — P2: UI regression commands are not portable or reproducible from checkout
Files: buildlog-server/test/smoke.js:13; stripeui.js:11; contrast.js:5–6; shots.js:4,11,43; package.json scripts/dependencies.
Reproduce: with jsdom/fake-indexeddb available, run smoke.js from this checkout. Actual: EPERM accessing /home/claude/build/main.html (ENOENT on machines without that path). contrast requires an absolute /home/claude Playwright installation. npm test:help also cannot resolve Playwright after installing declared packages; jsdom/fake-indexeddb are not declared either.
Expected: checked-in tests resolve repository fixtures and declared test dependencies.
Fix: resolve fixtures relative to __dirname, declare/pin dev dependencies and browser setup, document one executable test command. This is a test infrastructure defect, not evidence of broken customer UI.

### QA-3 — P3: sync check overstates native verification
File: buildlog-server/tools/sync.js:73–76,95–102.
Reproduce: run --check in a fixture containing buildlog-server/public/index.html and tools/sync.js but no app directory. Actual: exit 0, "not in this checkout" followed by "Website, iOS and Android copies are in step." In this checkout only server/public and app/www are compared; native packaged pages are never compared.
Expected: distinguish website/www agreement, skipped destinations and actual native-copy verification.
Fix: report checked/skipped targets explicitly; verify generated native pages when present and require applicable targets in release CI. Optional partial checkout support may remain.

### Release gaps confirmed, already documented in AGENT-SYNC
- P1 release gate: buildlog-server/public/index.html:12781 has empty BUILDLOG_SERVER_URL. Run node tools/sync.js --check --release: exit 1, no https server. Fix needs verified deployment address, then source update, sync, native builds and device checks. The gate itself works.
- P1 release content gap: privacy.html:40,43,85,98,108,128–130 and terms.html:39,41,52,61,110–111,119–121 expose highlighted company/contact/date/retention/jurisdiction placeholders. Owner supplies approved details; QA verifies rendered final content. No legal adequacy determination made.

## Journey map and evidence
| Journey | Evidence / verdict |
|---|---|
| Owner signup → team invite → member acceptance → sign-in → deactivate/remove; account boundaries | seatcheck 103/103 |
| Member project/phase View/None/Upload; inaccessible job preservation; upload/report links | accesscheck 43/43; memberrulescheck 46/46 |
| Same-device account switch; delayed team/billing answers; restore racing sign-out | isolationcheck 21/21 (jsdom) |
| Member UI defaults and edit/delete gates | memberuicheck 20/20 (jsdom) |
| Job → Checklist → select phases → add items, phone picker | checklistcheck 11/11 (jsdom) |
| Upload-link photo intake; stale settings merge; referenced-media sweep | reliabilitycheck 14/14; snapshot subcheck explicitly skipped by harness |
| Billing with processor disabled; quota, local card metadata, cancel/resume | billcheck 50/50; no actual processor or money |
| Owner/member self-delete → token invalidation, wrong password, owner survival after member deletion | independent API probe 8/8 |
| Growth-model month-41 break-even | growthcheck 9/9 (jsdom) |
Total: 325 assertions passed. No product assertion failures in these selected checks.
Syntax: all 3 inline classic-script blocks in index/help/privacy/terms pass node --check (privacy/terms have none). Source and www digest match f2a0cb86b644. Release guard correctly rejects empty URL.

## Verification limits / remaining retest
- No real browser visual/interaction, contrast, responsive screenshots or assistive-technology checks. jsdom does not verify layout.
- No iOS/Android build or device execution: fresh checkout lacks native dependencies; sandbox does not provide a usable configured SDK/device test environment. Historical build claims were not repeated as new verification. Camera, permissions, biometric storage, native sharing, launch screen, keyboard, Android Back, iOS 15 and old Android/WebView require platform retest.
- No hosted Render URL supplied/verified, no restart/persistent-volume/recovery check against hosting.
- No actual Cloudflare R2 upload/download/CORS or Stripe test-mode checkout/webhook/seat reconciliation exercised in this pass; local billing-disabled checks cannot establish integration readiness.
- No real SMTP delivery (intentionally used local unavailable endpoint); dependency omission reproduced before any network mail attempt.
- Original Desktop checkout not compared: outside available workspace access. Parent to coordinate accessible diff if owner reports additional changes.
- Untested journeys: full media capture/edit/export/restore round trip, offline/resume upload recovery in real WebViews, report rendering/approval recipient flow, full mocked integration suites.
- Engineer review/fix commits and a configured test environment are required for final retest. No deployment, merge, live payment, paid resource or signing action performed.

