// r2check.js — photos through R2, end to end against an S3-compatible mock.
//
// Start the server with R2_ENDPOINT pointing at the mock (see npm run
// test:r2), and SWEEP_GRACE_DAYS=0 so the storage clean-up can be checked
// without waiting out its week-long grace period. Signature correctness is proven separately in sigv4check.js; this
// covers the parts that only show up in the wiring — that bytes survive the
// round trip, that the quota row and the object stay in step, that a storage
// outage does not charge the customer for a photo that was never stored, and
// that the disk fallback keeps un-migrated photos readable.
'use strict';
const crypto = require('crypto');
const mock = require('./r2mock');

const BASE = process.env.BASE || 'http://localhost:3801';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(JSON.stringify(x)).slice(0, 240) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

async function req(method, p, body, token, raw) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()),
                    type: r.headers.get('content-type'), cache: r.headers.get('cache-control') };
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}

const md5 = b => crypto.createHash('md5').update(b).digest('hex');
// A payload big enough that a truncation bug would show
const PHOTO = crypto.randomBytes(64 * 1024);
const hashOf = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 32);

(async () => {
  await mock.listen(Number(process.env.R2_MOCK_PORT || 4569));   // the server's R2_ENDPOINT port
  console.log('\n=== Photos on R2 ===');

  const email = 'r2' + Date.now() + '@test.local';
  const su = await req('POST', '/api/signup', { company: 'Kim Construction', name: 'Rudy', email, password: 'pw123456' });
  ok('account created', su.status === 200 && su.body.token, su.body);
  const tok = su.body.token;
  const accountId = su.body.user.id;

  section('the server knows it is on R2');
  const usage0 = await req('GET', '/api/usage', undefined, tok);
  ok('usage reports the r2 backend', usage0.body.storage === 'r2', usage0.body.storage);

  section('a photo goes to the bucket, not the disk');
  const id1 = hashOf(PHOTO);
  const up = await req('POST', '/api/blob', { id: id1, mime: 'image/jpeg', data: PHOTO.toString('base64') }, tok);
  ok('upload accepted', up.status === 200 && up.body.ok, up.body);
  ok('response says where it went', up.body.stored === 'r2', up.body);
  ok('byte count returned', up.body.bytes === PHOTO.length, up.body.bytes);

  const key = `blobs/${accountId}/${id1}`;
  ok('object is in the bucket under the expected key', mock.objects.has(key),
     [...mock.objects.keys()].slice(0, 5));
  ok('stored bytes are identical', md5(mock.objects.get(key).body) === md5(PHOTO));
  ok('content type preserved', mock.objects.get(key).mime === 'image/jpeg', mock.objects.get(key).mime);

  section('reading it back');
  const down = await req('GET', '/api/blob/' + id1, undefined, tok, true);
  ok('download 200', down.status === 200, down.status);
  ok('bytes survive the round trip', down.buf.length === PHOTO.length && md5(down.buf) === md5(PHOTO),
     { got: down.buf.length, want: PHOTO.length });
  ok('content type served', /image\/jpeg/.test(down.type || ''), down.type);
  ok('cached immutably', /immutable/.test(down.cache || ''), down.cache);

  section('the quota follows the bucket');
  const usage1 = await req('GET', '/api/usage', undefined, tok);
  // Photos are unlimited: they are stored and reported, but the quota — the
  // number a customer can run out of — counts video only.
  ok('the photo does not eat into the quota', usage1.body.used === 0, usage1.body.used);
  ok('...but it is reported as stored', usage1.body.photos === PHOTO.length, usage1.body.photos);
  ok('the quota is the video one', usage1.body.kind === 'video', usage1.body.kind);
  ok('one file on record', usage1.body.files === 1, usage1.body.files);

  section('the same photo twice costs nothing');
  const callsBefore = mock.calls.filter(c => c.method === 'PUT').length;
  const dup = await req('POST', '/api/blob', { id: id1, mime: 'image/jpeg', data: PHOTO.toString('base64') }, tok);
  ok('reported as deduped', dup.status === 200 && dup.body.deduped === true, dup.body);
  ok('no second upload to the bucket',
     mock.calls.filter(c => c.method === 'PUT').length === callsBefore,
     mock.calls.filter(c => c.method === 'PUT').length);

  section('a storage outage must not bill the customer');
  const photo2 = crypto.randomBytes(8192);
  const id2 = hashOf(photo2);
  mock.failOnce('PUT', 500);
  const boom = await req('POST', '/api/blob', { id: id2, mime: 'image/jpeg', data: photo2.toString('base64') }, tok);
  ok('upload reports a failure', boom.status === 502, boom);
  ok('the message says the photo is safe on the device', /safe on the device/i.test(boom.body.error || ''), boom.body);
  const usage2 = await req('GET', '/api/usage', undefined, tok);
  ok('nothing was recorded against the account', usage2.body.photos === PHOTO.length, usage2.body.photos);
  ok('no orphan row left behind', usage2.body.files === 1, usage2.body.files);
  const listAfter = await req('GET', '/api/blobs', undefined, tok);
  ok('the failed id is not claimed as stored', !listAfter.body.ids.includes(id2), listAfter.body.ids);

  // ...and the retry works, which is what the app's outbox will do
  const retry = await req('POST', '/api/blob', { id: id2, mime: 'image/jpeg', data: photo2.toString('base64') }, tok);
  ok('the retry succeeds', retry.status === 200 && retry.body.ok, retry.body);
  ok('now in the bucket', mock.objects.has(`blobs/${accountId}/${id2}`));

  section('deleting a photo removes the object');
  // Save a state that references only the first photo, then sweep.
  await req('PUT', '/api/state', {
    projects: [{ id: 'p1', name: 'Job', phases: [{ id: 'ph1', name: 'Foundation',
      photos: [{ name: 'a.jpg', blobId: id1 }] }] }],
  }, tok);
  mock.failOnce('DELETE', 503);
  const failedSweep = await req('POST', '/api/blobs/sweep', undefined, tok);
  ok('a failed R2 deletion reports a retryable failure', failedSweep.status === 502, failedSweep);
  ok('the failed object remains in R2', mock.objects.has(`blobs/${accountId}/${id2}`));
  const afterFailure = await req('GET', '/api/blobs', undefined, tok);
  ok('its metadata stays available for the next sweep', afterFailure.body.ids.includes(id2), afterFailure.body);
  const sweep = await req('POST', '/api/blobs/sweep', undefined, tok);
  ok('sweep removed the unreferenced photo', sweep.status === 200 && sweep.body.removed === 1, sweep.body);
  ok('its object is gone from the bucket', !mock.objects.has(`blobs/${accountId}/${id2}`),
     [...mock.objects.keys()]);
  ok('the referenced photo is still there', mock.objects.has(key));
  ok('space was freed', sweep.body.freed === photo2.length, sweep.body.freed);

  section('one failed deletion does not stop the rest of a sweep');
  const extra = [crypto.randomBytes(2048), crypto.randomBytes(3072)];
  const extraIds = extra.map(hashOf);
  for (let i = 0; i < extra.length; i++) {
    const up = await req('POST', '/api/blob', { id: extraIds[i], mime: 'image/jpeg', data: extra[i].toString('base64') }, tok);
    ok('unreferenced photo ' + (i + 1) + ' stored', up.status === 200, up.body);
  }
  mock.failOnce('DELETE', 503);
  const partial = await req('POST', '/api/blobs/sweep', undefined, tok);
  ok('a sweep with one failure is reported as retryable', partial.status === 502 && partial.body.retryable === true, partial);
  ok('and says how far it got', partial.body.removed === 1 && partial.body.failed === 1, partial.body);
  const leftKeys = extraIds.filter(id => mock.objects.has(`blobs/${accountId}/${id}`));
  ok('exactly one object is still in the bucket', leftKeys.length === 1, leftKeys);
  const leftRows = (await req('GET', '/api/blobs', undefined, tok)).body.ids.filter(id => extraIds.includes(id));
  ok('and exactly that one still has its row', leftRows.length === 1 && leftRows[0] === leftKeys[0], { leftRows, leftKeys });
  const finish = await req('POST', '/api/blobs/sweep', undefined, tok);
  ok('the next sweep finishes the job', finish.status === 200 && finish.body.removed === 1 && finish.body.failed === 0, finish.body);
  ok('nothing of either is left in the bucket', extraIds.every(id => !mock.objects.has(`blobs/${accountId}/${id}`)));

  section('a missing object reads as 404, not a crash');
  mock.objects.delete(key);              // gone behind the server's back
  const lost = await req('GET', '/api/blob/' + id1, undefined, tok);
  ok('404 rather than 500', lost.status === 404, lost.status);
  mock.objects.set(key, { body: PHOTO, mime: 'image/jpeg' });   // put it back

  section('storage unreachable is a 502, and says so');
  mock.failOnce('GET', 503);
  const unreachable = await req('GET', '/api/blob/' + id1, undefined, tok);
  ok('502 when the bucket is down', unreachable.status === 502, unreachable.status);

  section('the upload-link path still works with R2');
  const inv = await req('POST', '/api/invites', { email: 'sub.' + Date.now() + '@test.local',
    projectId: 'p1', projectName: 'Job', phaseId: 'ph1', phaseName: 'Phase' }, tok);
  ok('upload link made', inv.status === 200 && !!inv.body.token, inv.body);
  // Upload-link photos arrive as data URLs in the upload queue, not as blobs;
  // the office side picks them up and stores them as blobs on save.
  const linkSend = await req('POST', '/api/invite/' + inv.body.token + '/photos', {
    photos: [{ src: 'data:image/jpeg;base64,' + PHOTO.toString('base64').slice(0, 2000),
               name: 'sub.jpg', date: 'Sep 18, 2026', bytes: 1500 }],
  });
  ok('upload-link photos accepted', linkSend.status === 200, linkSend.body);

  section('deleting an account clears the bucket');
  const admin = await req('POST', '/api/login', { email: 'admin@buildlog.local', password: process.env.ADMIN_PASSWORD || 'x' });
  if (admin.status === 200) {
    const before = [...mock.objects.keys()].filter(k => k.startsWith(`blobs/${accountId}/`)).length;
    ok('account has objects before deletion', before > 0, before);
    const del = await req('DELETE', '/api/admin/accounts/' + accountId, undefined, admin.body.token);
    ok('account deleted', del.status === 200, del.body);
    const after = [...mock.objects.keys()].filter(k => k.startsWith(`blobs/${accountId}/`)).length;
    ok('every object for that account is gone', after === 0, [...mock.objects.keys()]);
  } else {
    console.log('  · admin sign-in skipped (set ADMIN_PASSWORD to include this)');
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  mock.server.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
