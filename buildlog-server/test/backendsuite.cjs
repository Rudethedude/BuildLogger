// backendsuite.cjs — runs the server test suites one after another, each
// against a fresh server and data directory. All service keys are dummy
// fixtures and every service request goes to a local mock; inherited
// Stripe/R2/SMTP/admin settings are removed first, so a developer's real
// keys can never reach a test.
//
//   node test/backendsuite.cjs                 every suite
//   node test/backendsuite.cjs stripecheck r2check   just these
//
// Sequential on purpose: the fixtures use fixed ports (4242 Stripe mock,
// 4569 R2 mock, 18113 server, plus the self-starting suites' own).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const cwd = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlog-backend-'));
const baseEnv = { ...process.env, TMPDIR: temp };
for (const key of Object.keys(baseEnv)) {
  if (/^(STRIPE_|R2_|SMTP_|ADMIN_|ALERT_|DATA_DIR$|SERVER_JS$|BASE$|BASE_PAID$|PUBLIC_URL$|NODE_ENV$)/.test(key)) delete baseEnv[key];
}
const stripe = {
  STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_buildlogger',
  STRIPE_WEBHOOK_SECRET: 'whsec_test_secret_for_buildlogger', STRIPE_API_BASE: 'http://localhost:4242',
  STRIPE_PRICE_FEE_CREW: 'price_fee_crew', STRIPE_PRICE_SEAT_CREW: 'price_seat_crew',
  STRIPE_PRICE_FEE_COMPANY: 'price_fee_co', STRIPE_PRICE_SEAT_COMPANY: 'price_seat_co',
  STRIPE_PRICE_FEE_ENTERPRISE: 'price_fee_ent', STRIPE_PRICE_SEAT_ENTERPRISE: 'price_seat_ent',
  STRIPE_PRICE_STORAGE: 'price_storage',
};
// Suites that need this harness to start the server for them.
const SERVED = ['securitycheck', 'accesscheck', 'memberrulescheck', 'stripecheck', 'seatsynccheck',
                'r2check', 'billcheck', 'reliabilitycheck', 'videocheck', 'seatcheck', 'headcheck'];
// Suites that start (and restart) their own servers.
const SELF = ['sigv4check', 'migratecheck', 'opscheck', 'seatconfigcheck', 'billingguardcheck', 'checkoutcheck', 'lifecyclecheck', 'mailcheck'];

async function stop(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
  }
}

async function run(suite) {
  const selfStarts = SELF.includes(suite);
  const dir = fs.mkdtempSync(path.join(temp, suite + '-'));
  const env = { ...baseEnv, PORT: '18113', BASE: 'http://localhost:18113', DATA_DIR: dir,
    SERVER_LOG: path.join(dir, 'server.log'), SWEEP_GRACE_DAYS: '0', SEAT_SYNC_RETRY_MS: '1000' };
  if (['stripecheck', 'seatsynccheck'].includes(suite)) Object.assign(env, stripe);
  if (suite === 'r2check') Object.assign(env, {
    R2_ACCOUNT_ID: 'test', R2_ACCESS_KEY_ID: 'test-access-key', R2_SECRET_ACCESS_KEY: 'test-secret-key',
    R2_BUCKET: 'buildlogger-photos', R2_ENDPOINT: 'http://localhost:4569', ADMIN_PASSWORD: 'r2-local-test-password',
  });
  const fd = fs.openSync(env.SERVER_LOG, 'w');
  let server, paid;
  try {
    if (suite === 'migratecheck') {
      // migratecheck boots its own servers but needs the R2 mock standalone.
      Object.assign(env, { MOCK: 'http://localhost:4570', MIG_DATA: path.join(dir, 'migdata') });
      paid = spawn(process.execPath, ['test/r2mock.js'], { cwd, stdio: ['ignore', fd, fd], env: { ...env, PORT: '4570' } });
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (suite === 'headcheck') {
      // headcheck compares an ordinary server with one billed through the
      // Stripe mock and no trial.
      const paidDir = fs.mkdtempSync(path.join(temp, suite + '-paid-'));
      Object.assign(env, { BASE_PAID: 'http://localhost:18117' });
      paid = spawn(process.execPath, ['server.js'], { cwd, stdio: ['ignore', fd, fd],
        env: { ...env, ...stripe, PORT: '18117', DATA_DIR: paidDir, TRIAL_DAYS: '0' } });
      let up = false;
      for (let attempt = 0; attempt < 80 && !up; attempt++) {
        try { up = (await fetch(env.BASE_PAID + '/api/ping')).ok; } catch {}
        if (!up) await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!up) throw new Error('Paid server did not start; see ' + env.SERVER_LOG);
    }
    if (!selfStarts) {
      server = spawn(process.execPath, ['server.js'], { cwd, env, stdio: ['ignore', fd, fd] });
      let ready = false;
      for (let attempt = 0; attempt < 80; attempt++) {
        if (server.exitCode !== null) break;
        try { if ((await fetch(env.BASE + '/api/ping')).ok) { ready = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!ready) throw new Error('Server did not start; see ' + env.SERVER_LOG);
    }
    const code = await new Promise((resolve, reject) => {
      const test = spawn(process.execPath, ['test/' + suite + '.js'], { cwd, env, stdio: 'inherit' });
      test.once('error', reject);
      test.once('exit', resolve);
    });
    // The server must still be alive at the end: a suite that "passes" while
    // the process has crashed underneath it proves nothing.
    const alive = selfStarts || (server.exitCode === null && server.signalCode === null);
    console.log('RESULT', suite, code === 0 && alive ? 'PASS' : `FAIL (exit ${code}${alive ? '' : ', server died'})`);
    return code === 0 && alive;
  } finally {
    await stop(server);
    await stop(paid);
    fs.closeSync(fd);
  }
}

(async () => {
  const wanted = process.argv.slice(2);
  const suites = wanted.length ? wanted : [...SERVED, ...SELF];
  const failed = [];
  for (const s of suites) if (!(await run(s))) failed.push(s);
  if (failed.length) {
    console.log('\nFAILED:', failed.join(', '), '— server logs kept under', temp);
    process.exitCode = 1;
  } else {
    console.log('\nALL PASSED:', suites.join(', '));
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
