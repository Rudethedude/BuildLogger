// synccheck.js — tools/sync.js against throwaway repository layouts.
//
// The sync check is the guard between the source page and three shipped
// copies. A guard that passes when a copy is missing, or that never fails, is
// worse than none, so every case here is something that must FAIL (or be
// reported as SKIPPED) as much as something that must pass.
//
// Each case builds its own <tmp>/buildlog-server + <tmp>/buildlog-app tree with
// a copy of the real tools/sync.js and the real capacitor.config.ts, so no
// file in the repository is touched.   node test/synccheck.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const SYNC = path.join(REPO, 'buildlog-server', 'tools', 'sync.js');
const CAP_TS = fs.readFileSync(path.join(REPO, 'buildlog-app', 'capacitor.config.ts'), 'utf8');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'blsync-'));

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(-600) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

const page = url => `<!doctype html><script>const BUILDLOG_SERVER_URL = '${url}';</script>\n`;
const CAP_JSON = { appId: 'com.buildlog.app', appName: 'Build Logger', webDir: 'www',
  backgroundColor: '#1a1f2e', android: { minWebViewVersion: 80 }, plugins: {} };
const NATIVE = {
  ios: { pub: 'buildlog-app/ios/App/App/public', cfg: 'buildlog-app/ios/App/App/capacitor.config.json' },
  android: { pub: 'buildlog-app/android/app/src/main/assets/public', cfg: 'buildlog-app/android/app/src/main/assets/capacitor.config.json' },
};

let n = 0;
// A repository as a fresh clone has it (native web assets are git-ignored),
// optionally with the result of `npx cap copy`.
function fixture({ url = '', native = false, app = true } = {}) {
  const root = path.join(TMP, 'case-' + (++n));
  const w = (p, c) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); };
  const html = page(url);
  w('buildlog-server/tools/sync.js', fs.readFileSync(SYNC));
  w('buildlog-server/public/index.html', html);
  if (app) {
    w('buildlog-app/capacitor.config.ts', CAP_TS);
    w('buildlog-app/www/index.html', html);
    w('buildlog-app/www/sw.js', '// sw\n');
    w('buildlog-app/ios/App/App/Info.plist', '<plist/>');
    w('buildlog-app/android/app/src/main/AndroidManifest.xml', '<manifest/>');
    if (native) for (const t of Object.values(NATIVE)) {
      w(t.pub + '/index.html', html); w(t.pub + '/sw.js', '// sw\n');
      w(t.pub + '/cordova.js', '//c'); w(t.pub + '/cordova_plugins.js', '//p');
      w(t.cfg, JSON.stringify(CAP_JSON, null, 2));
    }
  }
  return { root, w, p: rel => path.join(root, rel),
    rm: rel => fs.rmSync(path.join(root, rel), { recursive: true, force: true }),
    run: (args, env = {}) => {
      const r = spawnSync(process.execPath, [path.join(root, 'buildlog-server/tools/sync.js'), ...args],
        { cwd: path.join(root, 'buildlog-server'), encoding: 'utf8', timeout: 20000,
          env: { PATH: process.env.PATH, ...env } });
      const line = (r.stdout.match(/^SYNC_RESULT (.*)$/m) || [])[1];
      let result = null; try { result = JSON.parse(line); } catch (e) {}
      return { code: r.status, out: r.stdout + r.stderr, result, t: k => result && result.targets[k] && result.targets[k].status };
    } };
}

try {
  section('a fresh clone (native assets not generated)');
  let f = fixture(), r = f.run(['--check']);
  ok('--check passes', r.code === 0, r.out);
  ok('it prints a machine-readable result', !!r.result, r.out);
  ok('source, website and www are reported checked',
     r.t('source') === 'checked' && r.t('website') === 'checked' && r.t('www') === 'checked', r.result);
  ok('iOS and Android are reported SKIPPED, not passed', r.t('ios') === 'skipped' && r.t('android') === 'skipped', r.result);
  ok('...in words a person reading the log will see', /iOS — SKIPPED/.test(r.out) && /Android — SKIPPED/.test(r.out), r.out);
  ok('...and the summary does not claim the apps are in step', /NOT checked: ios, android/.test(r.out) && !/all in step/.test(r.out), r.out);
  r = f.run(['--check', '--native']);
  ok('--check --native fails when native assets are missing', r.code === 1 && r.t('ios') === 'failed' && r.t('android') === 'failed', r.out);
  r = f.run(['--release']);
  ok('--release fails when native assets are missing', r.code === 1 && r.t('ios') === 'failed' && r.t('android') === 'failed', r.out);

  section('every target present and in step');
  f = fixture({ native: true, url: 'https://api.example.com' });
  r = f.run(['--check']);
  ok('--check passes with all five targets checked',
     r.code === 0 && ['source', 'website', 'www', 'ios', 'android'].every(k => r.t(k) === 'checked'), r.out);
  ok('...and says so', /all in step/.test(r.out), r.out);
  r = f.run(['--release']);
  ok('--release passes with an https server and matching native config', r.code === 0, r.out);

  section('native drift must FAIL');
  f = fixture({ native: true }); f.w(NATIVE.ios.pub + '/index.html', page('') + '<!-- old -->');
  r = f.run(['--check']);
  ok('a stale iOS page fails --check', r.code === 1 && r.t('ios') === 'failed', r.out);
  ok('...while Android is still reported checked', r.t('android') === 'checked', r.result);
  f = fixture({ native: true }); f.rm(NATIVE.android.pub + '/sw.js');
  r = f.run(['--check']);
  ok('a www file missing from Android fails', r.code === 1 && r.t('android') === 'failed' && /public\/sw\.js is missing/.test(r.out), r.out);
  f = fixture({ native: true }); f.w(NATIVE.ios.pub + '/old-bundle.js', '//');
  r = f.run(['--check']);
  ok('a left-over native file not in www fails', r.code === 1 && /old-bundle\.js is not in www/.test(r.out), r.out);
  f = fixture({ native: true }); f.rm(NATIVE.ios.pub + '/cordova.js');
  r = f.run(['--check']);
  ok('a missing Capacitor-generated cordova.js fails', r.code === 1 && /cordova\.js \(generated by Capacitor\) is missing/.test(r.out), r.out);

  section('generated native config must match capacitor.config.ts');
  f = fixture({ native: true }); f.rm(NATIVE.android.cfg);
  r = f.run(['--check']);
  ok('a missing Android capacitor.config.json fails', r.code === 1 && r.t('android') === 'failed', r.out);
  f = fixture({ native: true }); f.w(NATIVE.ios.cfg, JSON.stringify({ ...CAP_JSON, appId: 'com.other.app' }));
  r = f.run(['--check']);
  ok('a different appId in the iOS config fails', r.code === 1 && /appId is "com\.other\.app"/.test(r.out), r.out);
  f = fixture({ native: true }); f.w(NATIVE.android.cfg, JSON.stringify({ ...CAP_JSON, android: { minWebViewVersion: 60 } }));
  r = f.run(['--check']);
  ok('a lowered Android minWebViewVersion fails', r.code === 1 && /minWebViewVersion is 60/.test(r.out), r.out);
  f = fixture({ native: true }); f.w(NATIVE.ios.cfg, '{ not json');
  r = f.run(['--check']);
  ok('an unreadable native config fails', r.code === 1 && /not valid JSON/.test(r.out), r.out);
  f = fixture({ native: true, url: 'https://api.example.com' });
  f.w(NATIVE.ios.cfg, JSON.stringify({ ...CAP_JSON, server: { url: 'http://192.168.1.5:3000', cleartext: true } }));
  r = f.run(['--release']);
  ok('a live-reload server.url in the generated config fails --release', r.code === 1 && /server\.url\/cleartext override/.test(r.out), r.out);
  f = fixture({ native: true, url: 'https://api.example.com' });
  f.w('buildlog-app/capacitor.config.ts', CAP_TS.replace('webDir:', "server: { url: 'http://10.0.0.2:3000' },\n  webDir:"));
  r = f.run(['--release']);
  ok('a server block in capacitor.config.ts fails --release', r.code === 1 && /has a server block/.test(r.out), r.out);

  section('web copies');
  f = fixture({ native: true }); f.w('buildlog-app/www/index.html', page('') + '<!-- edited copy -->');
  r = f.run(['--check']);
  ok('an edited www copy fails --check', r.code === 1 && r.t('www') === 'failed', r.out);
  const edited = page('') + '<!-- source edited -->';
  f.w('buildlog-server/public/index.html', edited);
  r = f.run([]);
  ok('sync mode rewrites www from the source', r.code === 0 && r.t('www') === 'written' &&
     fs.readFileSync(f.p('buildlog-app/www/index.html'), 'utf8') === edited, r.out);
  ok('...reports native as stale rather than in step', r.t('ios') === 'stale' && r.t('android') === 'stale', r.result);
  ok('...and never writes native folders itself (that is `npx cap sync`)',
     fs.readFileSync(f.p(NATIVE.ios.pub + '/index.html'), 'utf8') === page(''), 'native file changed');
  f = fixture(); const other = path.join(f.root, 'elsewhere.html'); fs.writeFileSync(other, page('') + '<!-- newer -->');
  r = f.run(['--check'], { OWNER_SRC: other });
  ok('a website copy behind OWNER_SRC fails --check', r.code === 1 && r.t('website') === 'failed', r.out);
  r = f.run(['--check'], { OWNER_SRC: path.join(f.root, 'nope.html') });
  ok('a missing source exits 2 with a failed source target', r.code === 2 && r.t('source') === 'failed', r.out);

  section('server-only checkout');
  f = fixture({ app: false });
  r = f.run(['--check']);
  ok('--check passes but reports www/iOS/Android skipped',
     r.code === 0 && ['www', 'ios', 'android'].every(k => r.t(k) === 'skipped'), r.out);
  r = f.run(['--release']);
  ok('--release fails without the app folder', r.code === 1 && r.t('www') === 'failed', r.out);

  section('release https guard');
  for (const [url, why] of [['', 'empty'], ['http://api.example.com', 'plain http'],
                            ['https://localhost:3000', 'localhost'], ['https://192.168.1.20', 'private address'],
                            ["https://a b", 'malformed']]) {
    f = fixture({ native: true, url });
    r = f.run(['--release']);
    ok(`--release refuses ${why} server URL`, r.code === 1 && r.t('source') === 'failed' && /no public https server/.test(r.out), r.out);
  }
  f = fixture({ native: true, url: 'https://api.example.com' });
  r = f.run(['--check']);
  ok('--check does not apply the release guard', r.code === 0, r.out);
  f = fixture({ native: true, url: 'https://api.example.com' });
  f.w(NATIVE.android.pub + '/index.html', page('https://staging.example.com'));
  r = f.run(['--release']);
  ok('--release fails when a native copy points at another server', r.code === 1 && r.t('android') === 'failed', r.out);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
