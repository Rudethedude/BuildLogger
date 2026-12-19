'use strict';
// regression-baseline.js — every local regression suite, isolated, in one run.
//
//   node test/regression-baseline.js              all suites; skips are reported
//   node test/regression-baseline.js --release    nothing may be skipped, and the
//                                                 sync check runs in --release mode
//   node test/regression-baseline.js --list       show what would run, and how
//   node test/regression-baseline.js --only a,b   just those suites (plus nothing else)
//
// Local only. Children never inherit service credentials or a caller's BASE:
// each API suite gets its own fresh server, SQLite/photo directory, free ports
// and (where it needs one) its own Stripe/R2 mock. Each suite runs in its own
// process group, and that group — and nothing else on the machine — is killed
// when the suite ends, so a server a suite forgot to stop cannot leak into the
// next one. Raw logs and results.json are kept in .regression-runs/run-*;
// per-suite data folders (which hold generated admin credentials and customer
// fixtures) are deleted after a passing suite and kept, private, after a
// failing one.
//
// New suites are discovered: any test/*.js not listed below (and not a helper)
// runs automatically — against a fresh server if it reads process.env.BASE,
// otherwise on its own — and is labelled "discovered" in the results.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const RELEASE = argv.includes('--release');
const LIST = argv.includes('--list');
const onlyArg = argv[argv.indexOf('--only') + 1];
const ONLY = argv.includes('--only') && onlyArg ? new Set(onlyArg.split(',')) : null;
const TIMEOUT_MS = Number(process.env.REGRESSION_TIMEOUT_MS || 120000);

// ── what runs, and how ─────────────────────────────────────────────────────
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_buildlogger',
  STRIPE_WEBHOOK_SECRET: 'whsec_test_secret_for_buildlogger',
  STRIPE_PRICE_FEE_CREW: 'price_fee_crew', STRIPE_PRICE_SEAT_CREW: 'price_seat_crew',
  STRIPE_PRICE_FEE_COMPANY: 'price_fee_co', STRIPE_PRICE_SEAT_COMPANY: 'price_seat_co',
  STRIPE_PRICE_FEE_ENTERPRISE: 'price_fee_ent', STRIPE_PRICE_SEAT_ENTERPRISE: 'price_seat_ent',
  STRIPE_PRICE_STORAGE: 'price_storage',
};
const R2_ENV = { R2_BUCKET: 'buildlogger-photos', R2_ACCESS_KEY_ID: 'test-access-key', R2_SECRET_ACCESS_KEY: 'test-secret-key' };
const HELPERS = new Set(['audit_frag.js', 'r2mock.js', 'stripemock.js', 'shots.js', 'regression-baseline.js',
                         'billingharness.js', 'mailsink.js']);

// kind:
//   static     no server            api      one fresh plain server (BASE)
//   dom        jsdom, no server     self     starts its own servers; given free ports
//   browser    needs Playwright     setup    custom (function below)
const SUITES = [
  { name: 'synccheck', kind: 'static' },
  { name: 'journeycheck', kind: 'api' },
  { name: 'securitycheck', kind: 'api' },
  { name: 'accesscheck', kind: 'api' },
  { name: 'memberrulescheck', kind: 'api' },
  { name: 'reliabilitycheck', kind: 'api' },
  { name: 'seatcheck', kind: 'api' },
  { name: 'billcheck', kind: 'api' },
  { name: 'videocheck', kind: 'api' },
  { name: 'stripecheck', kind: 'setup', setup: async ctx => {
      const mock = await ctx.port();
      return { env: { BASE: (await ctx.server({ ...STRIPE_ENV, STRIPE_API_BASE: 'http://127.0.0.1:' + mock })).base, STRIPE_MOCK_PORT: String(mock) } };
    } },
  { name: 'seatsynccheck', kind: 'setup', setup: async ctx => {
      const mock = await ctx.port();
      const s = await ctx.server({ ...STRIPE_ENV, STRIPE_API_BASE: 'http://127.0.0.1:' + mock, SEAT_SYNC_RETRY_MS: '1000' });
      return { env: { BASE: s.base, DATA_DIR: s.data, STRIPE_MOCK_PORT: String(mock) } };
    } },
  { name: 'headcheck', kind: 'setup', setup: async ctx => {
      const mock = await ctx.port();
      const plain = await ctx.server({});
      const paid = await ctx.server({ ...STRIPE_ENV, STRIPE_API_BASE: 'http://127.0.0.1:' + mock, TRIAL_DAYS: '0' });
      return { env: { BASE: plain.base, BASE_PAID: paid.base, STRIPE_MOCK_PORT: String(mock) } };
    } },
  { name: 'r2check', kind: 'setup', setup: async ctx => {
      const mock = await ctx.port();
      const admin = crypto.randomBytes(18).toString('base64url');   // never printed
      const s = await ctx.server({ ...R2_ENV, R2_ENDPOINT: 'http://127.0.0.1:' + mock, ADMIN_PASSWORD: admin });
      return { env: { BASE: s.base, R2_MOCK_PORT: String(mock), ADMIN_PASSWORD: admin } };
    } },
  { name: 'seatconfigcheck', kind: 'self', ports: ['SEATCFG_PORT', 'STRIPE_MOCK_PORT'] },
  { name: 'opscheck', kind: 'self', ports: ['OPS_PORT', 'OPS_MOCK_PORT'], data: 'OPS_DATA', timeout: 300000 },
  { name: 'migratecheck', kind: 'setup', timeout: 300000, setup: async ctx => {
      const mock = await ctx.port();
      await ctx.child('r2mock', ['test/r2mock.js'], { PORT: String(mock) }, 'http://127.0.0.1:' + mock + '/__objects');
      return { env: { MOCK: 'http://127.0.0.1:' + mock, MIG_DATA: ctx.dataDir(),
                      MIG_PORT_DISK: String(await ctx.port()), MIG_PORT_R2: String(await ctx.port()) } };
    } },
  { name: 'sigv4check', kind: 'static', needs: 'aws4', partialIf: /aws4 not installed/ },
  { name: 'smoke', kind: 'dom' },
  { name: 'clientcheck', kind: 'dom' },
  { name: 'stripeui', kind: 'dom' },
  { name: 'isolationcheck', kind: 'dom' },
  { name: 'memberuicheck', kind: 'dom' },
  { name: 'checklistcheck', kind: 'dom' },
  { name: 'growthcheck', kind: 'dom' },
  { name: 'contrast-light', file: 'contrast', args: ['light'], kind: 'browser', needs: 'playwright' },
  { name: 'contrast-dark', file: 'contrast', args: ['dark'], kind: 'browser', needs: 'playwright' },
  { name: 'helpui', kind: 'browser', needs: 'playwright' },
];
const known = new Set(SUITES.map(s => (s.file || s.name) + '.js'));
for (const f of fs.readdirSync(__dirname).filter(f => f.endsWith('.js')).sort()) {
  if (known.has(f) || HELPERS.has(f)) continue;
  const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
  SUITES.push({ name: f.replace(/\.js$/, ''), discovered: true,
    kind: /process\.env\.BASE\b/.test(src) ? 'api' : /require\(['"]playwright['"]\)/.test(src) ? 'browser' : 'static',
    needs: /require\(['"]playwright['"]\)/.test(src) ? 'playwright' : undefined });
}
const resolvable = id => { try { require.resolve(id, { paths: [root, __dirname] }); return true; } catch { return false; } };
// Why a suite's prerequisite is missing, or null when it is usable. Playwright
// counts only when its Chromium build is installed too (`npx playwright install
// chromium`); a package without a browser is an environment gap, not a failure.
function missing(id) {
  if (!resolvable(id)) return `needs ${id} (not installed)`;
  if (id === 'playwright') {
    try {
      const exe = require(require.resolve('playwright', { paths: [root, __dirname] })).chromium.executablePath();
      if (!exe || !fs.existsSync(exe)) return 'needs a Playwright Chromium build (run: npx playwright install chromium)';
    } catch (e) { return 'needs a usable Playwright (' + e.message.split('\n')[0] + ')'; }
  }
  return null;
}

if (LIST) {
  for (const s of SUITES) console.log(`${s.name.padEnd(18)} ${s.kind.padEnd(8)}${s.discovered ? ' discovered' : ''}${s.needs ? ' needs ' + s.needs + (missing(s.needs) ? ' (missing: ' + missing(s.needs) + ')' : '') : ''}`);
  process.exit(0);
}

// ── run folder ─────────────────────────────────────────────────────────────
const runs = path.join(root, '.regression-runs');
fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
const output = fs.mkdtempSync(path.join(runs, 'run-'));
fs.chmodSync(output, 0o700);
const tmp = path.join(output, 'tmp');
fs.mkdirSync(tmp, { mode: 0o700 });
// The only things passed through: how to find node/npm modules, and a private TMPDIR.
const env = { PATH: process.env.PATH, NODE_ENV: 'test', TMPDIR: tmp,
  ...(process.env.HOME ? { HOME: process.env.HOME } : {}),   // Playwright finds its browsers here
  ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
  ...(process.env.OPENSSL_CONF ? { OPENSSL_CONF: process.env.OPENSSL_CONF } : {}),
  ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}) };

const results = [];
const owned = new Set();          // live process groups this run started
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Kill a whole process group this run created (never a name pattern).
function killGroup(child, signal = 'SIGKILL') {
  try { process.kill(-child.pid, signal); } catch {}
}
function spawnOwned(args, extra, log) {
  const fd = fs.openSync(log, 'a', 0o600);
  const child = spawn(process.execPath, args, { cwd: root, env: { ...env, ...extra }, stdio: ['ignore', fd, fd], detached: true });
  fs.closeSync(fd);
  owned.add(child);
  child.closed = new Promise(resolve => { child.once('error', () => resolve(null)); child.once('close', resolve); });
  child.closed.then(() => owned.delete(child));
  return child;
}
async function stopGroup(child) {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    killGroup(child, 'SIGTERM');
    const timer = setTimeout(() => killGroup(child), 3000);
    await child.closed;
    clearTimeout(timer);
  }
  killGroup(child);              // anything it spawned and left behind
  owned.delete(child);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const c of owned) killGroup(c); process.exit(130); });

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}
async function waitFor(url, child, log) {
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error('process exited before it was ready; see ' + path.basename(log));
    try { if ((await fetch(url, { signal: AbortSignal.timeout(500) })).ok) return; } catch {}
    await delay(100);
  }
  throw new Error('not ready: ' + url + '; see ' + path.basename(log));
}

// Per-suite context: everything it starts is stopped and its data removed
// (after a pass) when the suite ends.
function context(name) {
  const children = [], dirs = [];
  const ctx = {
    port: freePort,
    dataDir() { const d = fs.mkdtempSync(path.join(output, name + '-data-')); fs.chmodSync(d, 0o700); dirs.push(d); return d; },
    async child(label, args, extra, readyUrl) {
      const log = path.join(output, `${name}.${label}.log`);
      const c = spawnOwned(args, extra, log);
      children.push(c);
      if (readyUrl) await waitFor(readyUrl, c, log);
      return c;
    },
    async server(extra) {
      const port = await freePort();
      const data = ctx.dataDir();
      await ctx.child('server-' + port, ['server.js'],
        { PORT: String(port), DATA_DIR: data, SWEEP_GRACE_DAYS: '0', ...extra }, `http://127.0.0.1:${port}/api/ping`);
      return { base: `http://127.0.0.1:${port}`, data };
    },
    async close(passed) {
      for (const c of children.reverse()) await stopGroup(c);
      for (const d of dirs) if (passed) fs.rmSync(d, { recursive: true, force: true });
    },
  };
  return ctx;
}

async function runSuite(s) {
  const started = Date.now();
  const file = 'test/' + (s.file || s.name) + '.js';
  const record = extra => {
    const r = { name: s.name, kind: s.kind, ...(s.discovered ? { discovered: true } : {}), ...extra, durationMs: Date.now() - started };
    results.push(r);
    const counts = r.total !== undefined ? ` (${r.passed}/${r.total})` : '';
    console.log(`${s.name.padEnd(18)} ${r.status}${counts}${r.reason ? ' — ' + r.reason : ''}`);
    return r;
  };
  const gap = s.needs && !s.partialIf ? missing(s.needs) : null;
  if (gap) return record({ status: 'skipped', reason: gap });
  const ctx = context(s.name);
  let status = 'failed', reason, log = path.join(output, s.name + '.log');
  try {
    let extra = {};
    if (s.kind === 'api') extra = { BASE: (await ctx.server({})).base };
    else if (s.kind === 'self') {
      for (const k of s.ports || []) extra[k] = String(await freePort());
      if (s.data) extra[s.data] = ctx.dataDir();
    } else if (s.kind === 'setup') extra = (await s.setup(ctx)).env;
    fs.writeFileSync(log, '', { mode: 0o600 });
    const child = spawnOwned([file, ...(s.args || [])], extra, log);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, s.timeout || TIMEOUT_MS);
    const code = await child.closed;
    clearTimeout(timer);
    await stopGroup(child);
    status = timedOut ? 'timeout' : code === 0 ? 'passed' : 'failed';
    if (timedOut) reason = `no result after ${(s.timeout || TIMEOUT_MS) / 1000}s`;
    else if (code !== 0) reason = 'exit ' + code;
  } catch (e) {
    reason = 'harness: ' + e.message;
  }
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  // "N/M passed" (or a bare "N/M" summary line); the last one is the suite's total.
  const all = [...text.matchAll(/(?:^|\s)(\d+)\/(\d+)(?: passed)?\s*$/gm)];
  const last = all[all.length - 1];
  if (status === 'passed' && last && Number(last[1]) !== Number(last[2])) { status = 'failed'; reason = `exited 0 but reported ${last[1]}/${last[2]}`; }
  if (status === 'passed' && s.partialIf && s.partialIf.test(text)) { status = 'partial'; reason = `ran without ${s.needs}; independent cross-check not run`; }
  if (status === 'passed' && !last && s.kind !== 'browser') { status = 'failed'; reason = 'exited 0 but printed no "N/M passed" line'; }
  await ctx.close(status === 'passed' || status === 'partial');
  return record({ status, ...(reason ? { reason } : {}),
    ...(last ? { passed: Number(last[1]), total: Number(last[2]) } : {}), log: path.basename(log) });
}

(async () => {
  let commit = 'unknown', dirty = null;
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
        dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() !== ''; } catch {}
  console.log(`Regression run ${RELEASE ? '(release: no skips allowed) ' : ''}at ${commit.slice(0, 7)}${dirty ? ' + uncommitted changes' : ''}, node ${process.version}\n`);

  // 1. Syntax: one parse error in the page's single global scope blanks every app.
  if (!ONLY || ONLY.has('syntax')) {
    let n = 0;
    for (const page of fs.readdirSync(path.join(root, 'public')).filter(f => f.endsWith('.html')).sort()) {
      const html = fs.readFileSync(path.join(root, 'public', page), 'utf8');
      let i = 0;
      for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (/\bsrc\s*=/.test(m[1]) || /type\s*=\s*["']?(application\/(ld\+)?json|text\/template)/i.test(m[1]) || !m[2].trim()) continue;
        const name = `syntax:${page.replace(/\.html$/, '')}:${++i}`;
        const file = path.join(tmp, `${page}.${i}.js`);
        fs.writeFileSync(file, m[2]);
        n++;
        try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); results.push({ name, kind: 'syntax', status: 'passed' }); }
        catch (e) { results.push({ name, kind: 'syntax', status: 'failed', reason: String(e.stderr).split('\n').slice(0, 5).join(' ') }); }
      }
    }
    const bad = results.filter(r => r.kind === 'syntax' && r.status !== 'passed');
    console.log(`${'syntax'.padEnd(18)} ${n && !bad.length ? 'passed' : 'failed'} (${n - bad.length}/${n} inline scripts in public/*.html)`);
    for (const b of bad) console.log('  ✗ ' + b.name + ' ' + b.reason);
    if (!n) results.push({ name: 'syntax', kind: 'syntax', status: 'failed', reason: 'no inline scripts found' });
  }

  // 2. Sync: every target reported individually.
  let sync = null;
  if (!ONLY || ONLY.has('sync')) {
    const log = path.join(output, 'sync.log');
    let out = '', code = 0;
    try { out = execFileSync(process.execPath, ['tools/sync.js', RELEASE ? '--release' : '--check'], { cwd: root, env, encoding: 'utf8' }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); code = e.status; }
    fs.writeFileSync(log, out, { mode: 0o600 });
    try { sync = JSON.parse((out.match(/^SYNC_RESULT (.*)$/m) || [])[1]); } catch {}
    const status = code === 0 && sync && sync.ok ? 'passed' : 'failed';
    const targets = sync ? Object.entries(sync.targets).map(([k, v]) => `${k}=${v.status}`).join(' ') : 'no SYNC_RESULT line';
    results.push({ name: 'sync', kind: 'sync', status, mode: RELEASE ? 'release' : 'check', targets: sync && sync.targets, log: 'sync.log' });
    console.log(`${'sync'.padEnd(18)} ${status} — ${targets}`);
  }

  // 3. Suites, one at a time (they share nothing, but timings stay readable).
  for (const s of SUITES) if (!ONLY || ONLY.has(s.name)) await runSuite(s);
})().catch(error => {
  results.push({ name: 'harness', status: 'failed', reason: error.stack || error.message });
  console.error(error);
}).finally(async () => {
  for (const c of [...owned]) await stopGroup(c);
  fs.rmSync(tmp, { recursive: true, force: true });
  const count = st => results.filter(r => r.status === st).length;
  const assertions = results.reduce((n, r) => n + (r.passed || 0), 0);
  const totals = results.reduce((n, r) => n + (r.total || 0), 0);
  const skipped = results.filter(r => r.status === 'skipped' || r.status === 'partial');
  const syncSkips = (results.find(r => r.name === 'sync') || {}).targets || {};
  const syncSkipped = Object.entries(syncSkips).filter(([, v]) => v.status === 'skipped').map(([k]) => k);
  const failed = results.filter(r => !['passed', 'skipped', 'partial'].includes(r.status));
  const summary = { passed: count('passed'), failed: failed.length, skipped: count('skipped'), partial: count('partial'),
    assertionsPassed: assertions, assertionsTotal: totals, syncTargetsSkipped: syncSkipped };
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ node: process.version, release: RELEASE, summary, results }, null, 2), { mode: 0o600 });
  console.log(`\n${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped, ${summary.partial} partial — ${assertions}/${totals} assertions`);
  if (skipped.length) console.log('NOT verified by this run: ' + skipped.map(r => `${r.name} (${r.reason})`).join('; '));
  if (syncSkipped.length) console.log('Sync targets NOT checked: ' + syncSkipped.join(', ') + ' (run `npx cap sync` in buildlog-app, or use --release to require them)');
  console.log('Evidence: ' + path.relative(process.cwd(), output) + '/results.json');
  process.exitCode = failed.length || (RELEASE && (skipped.length || syncSkipped.length)) ? 1 : 0;
});
