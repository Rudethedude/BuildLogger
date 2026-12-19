// Customer separation and sign-in security (Codex review, Dec 2026: findings
// 1, 2, 5, 6, 7, 9). Every check uses a real token against a running server.
//   BASE=http://localhost:3111 DATA_DIR=<the server's data dir> node test/securitycheck.js
// DATA_DIR lets the admin checks read the development admin password file; without
// it they are skipped.
const fs = require('fs'), path = require('path');
const BASE = process.env.BASE || 'http://localhost:3111';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

async function req(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let out = null;
  try { out = await r.json(); } catch (e) {}
  return { status: r.status, body: out };
}
const join = async (joinUrl, password) =>
  (await req('POST', '/api/join/' + joinUrl.split('/join/')[1], { password })).body.token;

(async () => {
  const stamp = Date.now();
  const mail = n => `sec${n}.${stamp}@test.local`;
  const own = (await req('POST', '/api/signup', { company: 'Sec Co', name: 'Owner',
                 email: mail('owner'), password: 'pw123456' })).body.token;
  ok('owner signs up', !!own);

  section('9 · sign out everywhere, and a password change ends other sessions');
  const own2 = (await req('POST', '/api/login', { email: mail('owner'), password: 'pw123456' })).body.token;
  ok('a second device signs in', (await req('GET', '/api/me', undefined, own2)).status === 200);
  ok('Sign Out All answers', (await req('POST', '/api/logout-all', {}, own)).status === 200);
  ok('...and the other device is signed out', (await req('GET', '/api/me', undefined, own2)).status === 401);
  ok('...and this one too', (await req('GET', '/api/me', undefined, own)).status === 401);
  const a1 = (await req('POST', '/api/login', { email: mail('owner'), password: 'pw123456' })).body.token;
  const a2 = (await req('POST', '/api/login', { email: mail('owner'), password: 'pw123456' })).body.token;
  ok('password change answers', (await req('POST', '/api/change-password',
     { currentPassword: 'pw123456', newPassword: 'pw654321' }, a1)).status === 200);
  ok('...the device that changed it stays signed in', (await req('GET', '/api/me', undefined, a1)).status === 200);
  ok('...every other device is signed out', (await req('GET', '/api/me', undefined, a2)).status === 401);
  const tok = a1;

  section('malformed sign-up inputs cannot stop the server');
  for (const patch of [{ password: {} }, { password: 123456 }, { password: [] },
                       { company: {} }, { name: {} }, { email: {} }, { name: ' ' }]) {
    const malformed = await req('POST', '/api/signup', {
      company: 'Invalid Co', name: 'Invalid', email: mail('invalid'), password: 'pw123456', ...patch,
    });
    ok('invalid sign-up input returns 400: ' + JSON.stringify(patch), malformed.status === 400, malformed);
    ok('server still answers after invalid input', (await req('GET', '/api/ping')).status === 200);
  }
  for (const patch of [{ email: 'not-an-email' }, { password: 'x'.repeat(73) }]) {
    const bad = await req('POST', '/api/signup', {
      company: 'Invalid Co', name: 'Invalid', email: mail('invalid2'), password: 'pw123456', ...patch,
    });
    ok('sign-up refuses ' + Object.keys(patch)[0] + ' it cannot use', bad.status === 400, bad);
  }
  const padded = await req('POST', '/api/signup', { company: '  Trim Co  ', name: '  Trim  ', email: '  ' + mail('TRIM').toUpperCase() + '  ', password: 'pw123456' });
  ok('sign-up trims name, company and email', padded.status === 200 && padded.body.user.name === 'Trim'
     && padded.body.user.company === 'Trim Co' && padded.body.user.email === mail('TRIM').toLowerCase(), padded.body);
  for (const password of [{}, 123456, ['pw123456'], null]) {
    const login = await req('POST', '/api/login', { email: mail('TRIM').toLowerCase(), password });
    ok('sign-in with a non-text password is refused, not a crash: ' + JSON.stringify(password), login.status === 401, login);
  }
  const cp = await req('POST', '/api/change-password', { currentPassword: {}, newPassword: 'pw654321' }, padded.body.token);
  ok('change-password with a non-text current password is refused', cp.status === 401, cp);
  ok('server still answers after every malformed sign-in', (await req('GET', '/api/ping')).status === 200);

  section('5, 6 · team members and subs are held to their role');
  const pm = await req('POST', '/api/members', { email: mail('pm'), name: 'PM' }, tok);
  const pmTok = await join(pm.body.joinUrl, 'pw123456');
  ok('a team member signs in', !!pmTok);
  ok('5 · a team member cannot buy storage', (await req('POST', '/api/storage-blocks', { blocks: 2 }, pmTok)).status === 403);

  // Sub accounts need 26 people: grow the team the way it really happens.
  for (let i = 0; i < 25; i++) await req('POST', '/api/members', { email: mail('hand' + i), name: 'Hand ' + i }, tok);
  const img = Buffer.from('fakejpeg').toString('base64');
  for (const id of ['blobP1', 'blobP2', 'blobRpt']) await req('POST', '/api/blob', { id, mime: 'image/jpeg', data: img }, tok);
  await req('PUT', '/api/state', { projects: [
    { id: 'p1', name: 'Theirs', phases: [{ id: 'a', name: 'A', photos: [{ id: 'x1', blobId: 'blobP1' }] }],
      reports: [{ id: 'r1', html: '<img data-blob="blobRpt">' }] },
    { id: 'p2', name: 'Not theirs', phases: [{ id: 'b', name: 'B', photos: [{ id: 'x2', blobId: 'blobP2' }] }] },
  ] }, tok);
  const sub = await req('POST', '/api/members', { email: mail('sub'), role: 'sub', projects: ['p1'] }, tok);
  ok('a sub account is created', sub.status === 200, sub.body);
  const subTok = await join(sub.body.joinUrl, 'pw123456');

  ok('6 · a sub cannot list upload links', (await req('GET', '/api/invites', undefined, subTok)).status === 403);
  ok('6 · ...or revoke one', (await req('POST', '/api/invites/1/revoke', {}, subTok)).status === 403);
  ok('6 · ...or list or revoke share links',
     (await req('GET', '/api/shares', undefined, subTok)).status === 403 &&
     (await req('POST', '/api/shares/x/revoke', {}, subTok)).status === 403);
  ok('6 · ...or mark crew uploads received', (await req('POST', '/api/invite-uploads/ack', { ids: [] }, subTok)).status === 403);
  ok('6 · ...or start the storage clean-up', (await req('POST', '/api/blobs/sweep', {}, subTok)).status === 403);
  const rawUp = await fetch(`${BASE}/api/blob/subRaw/raw`, { method: 'POST',
    headers: { Authorization: 'Bearer ' + subTok, 'Content-Type': 'application/octet-stream', 'X-Blob-Mime': 'video/mp4' },
    body: Buffer.from('clip') });
  ok('6 · ...or upload a raw file', rawUp.status === 403, rawUp.status);

  section('2 · a sub reads only files in its own projects');
  const ids = (await req('GET', '/api/blobs', undefined, subTok)).body.ids || [];
  ok('the file list holds only its projects\' files', ids.includes('blobP1') && ids.includes('blobRpt') && !ids.includes('blobP2'), ids);
  const get = async (id, t, mt) => (await fetch(`${BASE}/api/blob/${id}${mt ? '?mt=' + mt : ''}`,
    { headers: t ? { Authorization: 'Bearer ' + t } : {} })).status;
  ok('a photo in its project opens', await get('blobP1', subTok) === 200);
  ok('a photo in a report in its project opens', await get('blobRpt', subTok) === 200);
  ok('a photo in another project does not', await get('blobP2', subTok) === 404);
  const mt = (await req('GET', '/api/media-token', undefined, subTok)).body.token;
  ok('its video link opens its own file', await get('blobP1', null, mt) === 200);
  ok('...but not another project\'s', await get('blobP2', null, mt) === 404);
  ok('the owner still opens everything', await get('blobP2', tok) === 200);

  section('1 · the admin company\'s team members are not admins');
  const dataDir = process.env.DATA_DIR;
  const credFile = dataDir && path.join(dataDir, 'ADMIN_CREDENTIALS.txt');
  if (credFile && fs.existsSync(credFile)) {
    const txt = fs.readFileSync(credFile, 'utf8');
    const adminMail = txt.match(/Email:\s*(\S+)/)[1], adminPw = txt.match(/Password:\s*(\S+)/)[1];
    const adm = (await req('POST', '/api/login', { email: adminMail, password: adminPw })).body.token;
    ok('the admin owner reaches the admin API', (await req('GET', '/api/admin/accounts', undefined, adm)).status === 200);
    const helper = await req('POST', '/api/members', { email: mail('helper'), name: 'Helper' }, adm);
    const helperTok = await join(helper.body.joinUrl, 'pw123456');
    ok('a member of the admin company signs in', !!helperTok);
    ok('...but cannot list customer accounts', (await req('GET', '/api/admin/accounts', undefined, helperTok)).status === 403);
    ok('...or reset a customer\'s password', (await req('POST', '/api/admin/accounts/2/reset-password', {}, helperTok)).status === 403);
  } else {
    console.log('  · admin checks skipped (set DATA_DIR to the server\'s data folder)');
  }

  section('13 · deleting an account with a subscription always leaves a cancellation owed');
  // Billing is not configured on a test server, so the cancellation cannot be
  // made now: it must be recorded to retry, not skipped.
  if (dataDir && fs.existsSync(path.join(dataDir, 'buildlog.db'))) {
    const { DatabaseSync } = require('node:sqlite');
    const gone = (await req('POST', '/api/signup', { company: 'Leaving Co', name: 'L',
                   email: mail('leaving'), password: 'pw123456' })).body;
    const sdb = new DatabaseSync(path.join(dataDir, 'buildlog.db'));
    sdb.prepare(`UPDATE accounts SET stripe_sub_id=? WHERE id=?`).run('sub_test_' + stamp, gone.user.id);
    const del = await req('POST', '/api/account/delete', { password: 'pw123456' }, gone.token);
    ok('the account is deleted', del.status === 200, del.body);
    const owed = sdb.prepare(`SELECT * FROM pending_cleanup WHERE kind='stripe-cancel' AND ref=?`).get('sub_test_' + stamp);
    ok('the subscription cancellation is queued to retry', !!owed, owed);
    sdb.close();
  } else {
    console.log('  · cancellation check skipped (set DATA_DIR)');
  }

  section('7 · the admin password is never in the server log');
  const logFile = process.env.SERVER_LOG;
  if (logFile && fs.existsSync(logFile) && credFile && fs.existsSync(credFile)) {
    const pw = fs.readFileSync(credFile, 'utf8').match(/Password:\s*(\S+)/)[1];
    ok('the log does not contain it', !fs.readFileSync(logFile, 'utf8').includes(pw));
    ok('the password file is readable only by its owner', (fs.statSync(credFile).mode & 0o077) === 0,
       (fs.statSync(credFile).mode & 0o777).toString(8));
  } else {
    console.log('  · log check skipped (set SERVER_LOG and DATA_DIR)');
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
