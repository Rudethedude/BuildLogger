// migratecheck.js — the disk-to-R2 move, on a server that already has photos.
//
// This is the sequence a live install goes through, in order:
//   photos land on disk → R2 gets switched on → old photos still serve from
//   disk → the migration runs → objects appear in the bucket → the photos
//   still serve → running it again is a no-op → --delete-local clears the disk
//   and the photos STILL serve.
//
// Needs the mock running standalone (PORT=4570 node test/r2mock.js; point MOCK
// at it if elsewhere), because
// the migration runs as its own process.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const MOCK = process.env.MOCK || 'http://localhost:4570';
// MIG_DATA, or a fresh private folder in the system temp dir; removed after
// a passing run. Ports may be moved so parallel runs do not collide.
const OWN_DATA = !process.env.MIG_DATA;
const DATA = process.env.MIG_DATA || fs.mkdtempSync(path.join(require('os').tmpdir(), 'blmig-'));
const PORT_DISK = Number(process.env.MIG_PORT_DISK || 3811);
const PORT_R2 = Number(process.env.MIG_PORT_R2 || 3812);
let srv = null;   // the server this run started
const SERVER = path.join(__dirname, '..', 'server.js');

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(JSON.stringify(x)).slice(0, 260) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const md5 = b => crypto.createHash('md5').update(b).digest('hex');

const R2ENV = {
  R2_ENDPOINT: MOCK, R2_BUCKET: 'buildlogger-photos',
  R2_ACCESS_KEY_ID: 'test-access-key', R2_SECRET_ACCESS_KEY: 'test-secret-key',
};

function boot(port, extraEnv) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), DATA_DIR: DATA, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  return child;
}
async function waitUp(port) {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://localhost:${port}/api/ping`); if (r.ok) return true; } catch (e) {}
    await sleep(250);
  }
  throw new Error('server on ' + port + ' never came up');
}
async function req(port, method, p, body, token, raw) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(`http://localhost:${port}` + p,
    { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}
const bucketKeys = async () => (await (await fetch(MOCK + '/__objects')).json()).keys;
function migrate(args) {
  return execFileSync(process.execPath,
    [path.join(__dirname, '..', 'tools', 'migrate-blobs.js'), ...args],
    { env: { ...process.env, DATA_DIR: DATA, ...R2ENV }, encoding: 'utf8' });
}

(async () => {
  console.log('\n=== Disk → R2 migration ===');
  fs.rmSync(DATA, { recursive: true, force: true });
  await fetch(MOCK + '/__reset');

  // ══ 1. A server with no R2: photos go to disk ══
  section('before: photos on local disk');
  srv = boot(PORT_DISK, { R2_ENDPOINT: '', R2_BUCKET: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '' });
  await waitUp(PORT_DISK);

  const email = 'mig' + Date.now() + '@test.local';
  const su = await req(PORT_DISK, 'POST', '/api/signup',
    { company: 'Kim Construction', name: 'Rudy', email, password: 'pw123456' });
  const tok = su.body.token;
  const accountId = su.body.user.id;

  const photos = [];
  for (let i = 0; i < 5; i++) {
    const buf = crypto.randomBytes(4096 + i * 512);
    const id = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
    photos.push({ id, buf });
    const up = await req(PORT_DISK, 'POST', '/api/blob',
      { id, mime: 'image/jpeg', data: buf.toString('base64') }, tok);
    if (up.status !== 200) throw new Error('setup upload failed: ' + JSON.stringify(up.body));
  }
  const usage = await req(PORT_DISK, 'GET', '/api/usage', undefined, tok);
  ok('five photos stored', usage.body.files === 5, usage.body.files);
  ok('server reports the disk backend', usage.body.storage === 'disk', usage.body.storage);
  const onDisk = photos.filter(p => fs.existsSync(path.join(DATA, 'blobs', String(accountId), p.id + '.bin')));
  ok('all five are files on disk', onDisk.length === 5, onDisk.length);
  ok('bucket is still empty', (await bucketKeys()).length === 0, await bucketKeys());

  srv.kill(); await sleep(600);

  // ══ 2. Switch R2 on. Old photos must keep working. ══
  section('R2 switched on, nothing migrated yet');
  srv = boot(PORT_R2, R2ENV);
  await waitUp(PORT_R2);

  const u2 = await req(PORT_R2, 'GET', '/api/usage', undefined, tok);
  ok('server now reports r2', u2.body.storage === 'r2', u2.body.storage);
  const readOld = await req(PORT_R2, 'GET', '/api/blob/' + photos[0].id, undefined, tok, true);
  ok('an un-migrated photo still serves, from disk', readOld.status === 200 &&
     md5(readOld.buf) === md5(photos[0].buf), readOld.status);

  // A NEW photo should go to the bucket while the old ones sit on disk
  const fresh = crypto.randomBytes(3000);
  const freshId = crypto.createHash('sha256').update(fresh).digest('hex').slice(0, 32);
  await req(PORT_R2, 'POST', '/api/blob', { id: freshId, mime: 'image/jpeg', data: fresh.toString('base64') }, tok);
  ok('a new photo goes straight to the bucket',
     (await bucketKeys()).includes(`blobs/${accountId}/${freshId}`), await bucketKeys());

  // ══ 3. Dry run changes nothing ══
  section('dry run');
  const dry = migrate(['--dry-run']);
  ok('dry run reports the five to copy', /copied\s+5/.test(dry), dry.split('\n').filter(l => /copied/.test(l)).join(' '));
  ok('dry run says nothing was written', /nothing was written/i.test(dry));
  ok('bucket still holds only the new photo', (await bucketKeys()).length === 1, await bucketKeys());
  ok('local files untouched',
     photos.every(p => fs.existsSync(path.join(DATA, 'blobs', String(accountId), p.id + '.bin'))));

  // ══ 4. The real migration ══
  section('migrating');
  const out = migrate([]);
  ok('credentials verified first', /credentials verified/.test(out));
  ok('reports five copied', /copied\s+5/.test(out), out.split('\n').filter(l => /copied/.test(l)).join(' '));
  ok('no failures', !/failed\s+[1-9]/.test(out), out.split('\n').filter(l => /failed/.test(l)).join(' '));

  const keys = await bucketKeys();
  ok('all six objects now in the bucket', keys.length === 6, keys);
  ok('every photo has its object',
     photos.every(p => keys.includes(`blobs/${accountId}/${p.id}`)), keys);

  section('photos still serve, byte for byte');
  for (const p of photos) {
    const r = await req(PORT_R2, 'GET', '/api/blob/' + p.id, undefined, tok, true);
    if (r.status !== 200 || md5(r.buf) !== md5(p.buf)) {
      ok('photo ' + p.id.slice(0, 8) + ' round-trips', false, r.status);
      break;
    }
  }
  ok('all five read back identical to what went in',
     (await Promise.all(photos.map(async p => {
       const r = await req(PORT_R2, 'GET', '/api/blob/' + p.id, undefined, tok, true);
       return r.status === 200 && md5(r.buf) === md5(p.buf);
     }))).every(Boolean));

  ok('local files are still there as a safety net',
     photos.every(p => fs.existsSync(path.join(DATA, 'blobs', String(accountId), p.id + '.bin'))));

  // ══ 5. Running it again must be a no-op ══
  section('re-running is safe');
  const again = migrate([]);
  // Six, not five: the five migrated plus the one uploaded straight to R2.
  ok('reports all six already in R2', /already in R2\s+6/.test(again),
     again.split('\n').filter(l => /already/.test(l)).join(' '));
  ok('copies nothing the second time', /copied\s+0/.test(again),
     again.split('\n').filter(l => /copied/.test(l)).join(' '));
  ok('bucket unchanged', (await bucketKeys()).length === 6);

  // ══ 6. Clearing the local copies ══
  section('--delete-local');
  const del = migrate(['--delete-local']);
  ok('reports the local files removed', /local removed\s+5/.test(del),
     del.split('\n').filter(l => /local removed/.test(l)).join(' '));
  ok('local files are gone',
     photos.every(p => !fs.existsSync(path.join(DATA, 'blobs', String(accountId), p.id + '.bin'))));

  section('and the photos still serve, now from R2 alone');
  ok('all five still read back identical',
     (await Promise.all(photos.map(async p => {
       const r = await req(PORT_R2, 'GET', '/api/blob/' + p.id, undefined, tok, true);
       return r.status === 200 && md5(r.buf) === md5(p.buf);
     }))).every(Boolean));
  const u3 = await req(PORT_R2, 'GET', '/api/usage', undefined, tok);
  ok('quota is unchanged by the move', u3.body.files === 6, u3.body.files);

  section('a row whose bytes are missing everywhere is reported, not hidden');
  const ghost = 'ghost' + Date.now().toString(16);
  // Simulate the case by inserting a row with no file and no object
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'buildlog.db'));
  db.prepare(`INSERT INTO blobs (id, account_id, mime, bytes, created_at) VALUES (?,?,?,?,?)`)
    .run(ghost, accountId, 'image/jpeg', 100, new Date().toISOString());
  db.close();
  const ghosted = migrate([]);
  ok('the orphan is counted', /bytes missing\s+1/.test(ghosted),
     ghosted.split('\n').filter(l => /missing/.test(l)).join(' '));
  ok('and named in the problem list', ghosted.includes(ghost), 'not listed');
  ok('the run still succeeds otherwise', /already in R2\s+6/.test(ghosted),
     ghosted.split('\n').filter(l => /already/.test(l)).join(' '));

  await new Promise(resolve => { srv.once('exit', resolve); srv.kill(); });
  console.log(`\n${pass}/${pass + fail} passed`);
  if (OWN_DATA && !fail) fs.rmSync(DATA, { recursive: true, force: true });
  else console.log('migration data kept for inspection: ' + DATA);
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error(e);
  if (srv && srv.exitCode === null) srv.kill('SIGKILL');
  console.log('migration data kept for inspection: ' + DATA);
  process.exit(1);
});
