# Local regression harness

From `buildlog-server`, with Node >=22.13 on PATH:

```sh
npm ci                              # dev, pinned: jsdom 26.1.0, fake-indexeddb 6.2.4, playwright 1.66.1, aws4 1.13.2
npx playwright install chromium     # optional: enables contrast-light/-dark and helpui
npm run test:regression             # every suite; missing prerequisites are reported as skipped
npm run test:release                # same, but any skip fails, and sync runs with --release
node test/regression-baseline.js --list          # what would run, how, and what is missing
node test/regression-baseline.js --only a,b      # just those suites
```

What the runner does:

- Each API suite gets its own fresh server, private SQLite/photo folder (inside
  the run folder), free ports and, where needed, its own Stripe/R2 mock. Children never
  inherit Stripe, R2, SMTP or `BASE` settings, so nothing can reach a deployed
  service.
- Each suite runs in its own process group. Only that group (never a name match
  such as `pkill -f`) is stopped at the end, so a forgotten server cannot leak
  into the next suite or touch another run on a shared host.
- Two-minute timeout per suite (`REGRESSION_TIMEOUT_MS`). A non-zero exit, a
  timeout, or an "N/M passed" line with N≠M fails the suite.
- New `test/*.js` files that are not helpers are discovered and run
  automatically: against a fresh server if they read `process.env.BASE`, in
  Playwright if they require it, otherwise on their own. They are labelled
  `discovered` in the results.
- Before the suites: inline `<script>` syntax of `public/*.html`, and
  `tools/sync.js --check` (or `--release`). The sync step must report every
  target (source, website, www, iOS, Android) as `checked`. A `skipped` target
  is listed as not verified, and fails `--release`.
- Raw logs and `results.json` go to the ignored `.regression-runs/run-*`
  folder (mode 0700). Per-suite data folders hold generated development admin
  credentials and customer fixtures. They are deleted after a passing suite and
  kept privately after a failing one. Do not paste their contents into tickets.

Prerequisites that count as skips (not failures) outside `--release`:

- `playwright` package or its Chromium build missing → contrast-light,
  contrast-dark, helpui are skipped.
- `aws4` missing (for example with `npm ci --omit=dev`) → sigv4check runs, but
  as `partial`: no independent cross-check.

## What this does NOT verify

- Native builds and device runs (Xcode/Gradle, camera, location, biometrics,
  sharing, offline/resume). The sync step checks only that the generated native
  `public/` assets and `capacitor.config` match `www`.
- Live Render/R2/Stripe/SMTP. Every suite uses local mocks. Live checks need a
  separately approved nonproduction setup and never use real payments.
- Release inputs: the public HTTPS `BUILDLOG_SERVER_URL` and the company
  details for privacy/terms. `npm run sync:release` / `test:release` fail until
  the owner provides them.

Passing this harness gives you local regression confidence. It does not make the
app ready to release.
