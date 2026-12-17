// A crew phone from the retired crew app can still hand over the photos it
// queued offline — and nothing else (Codex review, Dec 17 2026, item F).
// The crew app cannot sign in any more, so the phone's old sign-in is planted
// straight into the test database, as one left over from before Dec 2026.
//   BASE=http://localhost:3119 DATA_DIR=<the server's data dir> node test/crewdraincheck.js
//   CLOSED=1 for a server started with CREW_DRAIN_UNTIL in the past.
const path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const BASE = process.env.BASE || 'http://localhost:3119';
const DIR = process.env.DATA_DIR;
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
async function req(method, p, body, token) {
  const r = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

(async () => {
  if (!DIR) { console.log('DATA_DIR is required'); process.exit(1); }
  const email = 'drain' + Date.now() + '@test.local';
  const su = await req('POST', '/api/signup', { company: 'Drain Co', name: 'Owner', email, password: 'pw123456' });
  const own = su.body.token, accountId = su.body.user.id;
  ok('owner signs up', !!own);

  // The phone's sign-in from before the retirement.
  const token = crypto.randomBytes(32).toString('hex');
  const db = new DatabaseSync(path.join(DIR, 'buildlog.db'));
  const t = new Date().toISOString();
  db.prepare(`INSERT INTO sessions (token, account_id, created_at, last_seen, scope) VALUES (?,?,?,?, 'field')`).run(token, accountId, t, t);
  db.prepare(`INSERT INTO field_devices (account_id, token, name, created_at) VALUES (?,?,?,?)`).run(accountId, token, 'Mike Torres', t);
  db.close();

  if (process.env.CLOSED) {
    const boot = await req('GET', '/api/field/bootstrap', undefined, token);
    ok('after the drain window, the old sign-in is gone or refused', boot.status === 401 || boot.status === 410, boot);
    const send = await req('POST', '/api/field/photos', { projectId: 'p1', photos: [{ src: PNG, name: 'x.png' }] }, token);
    ok('...and photos are refused', send.status === 401 || send.status === 410, send.status);
    const keep = new DatabaseSync(path.join(DIR, 'buildlog.db'), { readOnly: true });
    ok('the old crew phone records are kept', keep.prepare(`SELECT COUNT(*) n FROM field_devices`).get().n >= 1);
    keep.close();
  } else {
    const boot = await req('GET', '/api/field/bootstrap', undefined, token);
    ok('the old app opens and is told it is retired', boot.status === 200 && boot.body.retired === true
       && boot.body.uploads.ok === false && /retired/.test(boot.body.uploads.reason), boot.body);
    ok('...with no jobs to pick', Array.isArray(boot.body.projects) && boot.body.projects.length === 0);
    ok('...and the company id its queued photos carry', String(boot.body.accountId) === String(accountId));

    const batch = { batchId: 'phone1:abc:1,2', projectId: 'p1', phaseId: 'ph1',
                    photos: [{ src: PNG, name: 'site1.png', date: 'Dec 10, 2026', bytes: 70 },
                             { src: PNG, name: 'site2.png', date: 'Dec 10, 2026', bytes: 70 }] };
    const sent = await req('POST', '/api/field/photos', batch, token);
    ok('its queued photos are accepted', sent.status === 200 && sent.body.received === 2, sent);
    const again = await req('POST', '/api/field/photos', batch, token);
    ok('a resend after a lost reply is recognised, not stored twice', again.status === 200 && again.body.duplicate === true, again.body);
    const ups = (await req('GET', '/api/invite-uploads', undefined, own)).body.uploads || [];
    ok('the office app is handed them to file, once', ups.length === 1 && ups[0].photos.length === 2
       && ups[0].projectId === 'p1' && ups[0].uploader === 'Mike Torres', ups);

    ok('the old sign-in cannot read the account', (await req('GET', '/api/state', undefined, token)).status === 403);
    ok('...nor list files', (await req('GET', '/api/blobs', undefined, token)).status === 403);
    ok('...nor save', (await req('PUT', '/api/state', { projects: [] }, token)).status === 403);
    ok('...nor reach billing or the team', (await req('GET', '/api/billing', undefined, token)).status === 403
       && (await req('GET', '/api/members', undefined, token)).status === 403);
    const login = await req('POST', '/api/field-login', { email, code: 'X', name: 'New Phone' });
    ok('no phone can sign in to the crew app any more', login.status === 404 || login.status === 410, login.status);
    const seats = (await req('GET', '/api/billing', undefined, own)).body.seats;
    ok('the old phone holds no seat', seats.used === 1, seats);
  }
  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
