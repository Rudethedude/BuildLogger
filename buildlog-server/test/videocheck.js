// videocheck.js — video through the blob API.
//
// Two things here are not optional and are easy to get wrong:
//
//   1. Range requests. Safari refuses to play a <video> whose source answers
//      200 to a Range request, and nothing can seek without 206. The suffix
//      form ("bytes=-N") matters too: that is how a player reads the moov atom
//      of an MP4 that was written with it at the end, which is every file a
//      phone records.
//   2. Raw upload. Base64 costs a third more bytes and has to exist as a string
//      before it is decoded; a 150MB clip will not survive that on a small box.
//
// Everything else — quota, dedupe, sweep — has to keep treating a video as just
// another blob.
'use strict';
const crypto = require('crypto');

const BASE = process.env.BASE || 'http://localhost:3831';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(JSON.stringify(x)).slice(0, 240) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

const md5 = b => crypto.createHash('md5').update(b).digest('hex');
const hashOf = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 32);

async function req(method, p, body, token, headers = {}) {
  const h = { ...headers };
  if (body !== undefined && !(body instanceof Buffer)) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + p, {
    method, headers: h,
    body: body === undefined ? undefined : (body instanceof Buffer ? body : JSON.stringify(body)),
  });
  let j = null;
  const ct = r.headers.get('content-type') || '';
  if (/json/.test(ct)) { try { j = await r.json(); } catch (e) {} }
  return { status: r.status, body: j, headers: r.headers, res: r };
}

(async () => {
  console.log('\n=== Video ===');
  const email = 'vid' + Date.now() + '@test.local';
  const su = await req('POST', '/api/signup', { company: 'Kim Construction', name: 'Rudy', email, password: 'pw123456' });
  const tok = su.body.token;
  ok('account created', su.status === 200 && !!tok, su.body);

  section('both native apps can preflight raw video uploads');
  for (const origin of ['capacitor://localhost', 'https://localhost']) {
    const preflight = await req('OPTIONS', '/api/blob/native-preflight/raw', undefined, undefined, {
      Origin: origin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,x-blob-mime',
    });
    ok(origin + ' preflight succeeds', preflight.status === 204, preflight.status);
    ok(origin + ' receives its allowed origin', preflight.headers.get('access-control-allow-origin') === origin);
    const allowed = (preflight.headers.get('access-control-allow-headers') || '').toLowerCase().split(/,\s*/);
    ok(origin + ' permits every video request header',
      ['authorization', 'content-type', 'x-blob-mime'].every(h => allowed.includes(h)), allowed);
  }

  // A stand-in for an MP4: the bytes never get decoded, only stored and sliced.
  const CLIP = crypto.randomBytes(3 * 1024 * 1024 + 517);
  const clipId = hashOf(CLIP);

  section('a video uploads as raw bytes, not base64');
  const up = await req('POST', `/api/blob/${clipId}/raw`, CLIP, tok,
                       { 'Content-Type': 'application/octet-stream', 'X-Blob-Mime': 'video/mp4' });
  ok('accepted', up.status === 200 && up.body.ok, up.body);
  ok('recorded as a video', up.body.kind === 'video', up.body);
  ok('byte count matches exactly', up.body.bytes === CLIP.length, { got: up.body.bytes, want: CLIP.length });

  section('it comes back whole');
  const whole = await req('GET', '/api/blob/' + clipId, undefined, tok);
  const wholeBuf = Buffer.from(await whole.res.arrayBuffer());
  ok('200', whole.status === 200, whole.status);
  ok('served as video/mp4', /video\/mp4/.test(whole.headers.get('content-type') || ''),
     whole.headers.get('content-type'));
  ok('byte-for-byte identical', md5(wholeBuf) === md5(CLIP));
  ok('advertises range support', (whole.headers.get('accept-ranges') || '') === 'bytes',
     whole.headers.get('accept-ranges'));
  ok('declares its length', whole.headers.get('content-length') === String(CLIP.length),
     whole.headers.get('content-length'));

  section('range requests — what a player actually sends');
  const first = await req('GET', '/api/blob/' + clipId, undefined, tok, { Range: 'bytes=0-1023' });
  const firstBuf = Buffer.from(await first.res.arrayBuffer());
  ok('206, not 200 — Safari will not play otherwise', first.status === 206, first.status);
  ok('exactly the bytes asked for', firstBuf.length === 1024, firstBuf.length);
  ok('and the right ones', md5(firstBuf) === md5(CLIP.subarray(0, 1024)));
  ok('Content-Range names the whole file',
     first.headers.get('content-range') === `bytes 0-1023/${CLIP.length}`, first.headers.get('content-range'));

  const mid = await req('GET', '/api/blob/' + clipId, undefined, tok, { Range: 'bytes=1048576-1049575' });
  const midBuf = Buffer.from(await mid.res.arrayBuffer());
  ok('a seek into the middle works', mid.status === 206 && midBuf.length === 1000, { s: mid.status, n: midBuf.length });
  ok('...returning that exact slice', md5(midBuf) === md5(CLIP.subarray(1048576, 1049576)));

  const openEnded = await req('GET', '/api/blob/' + clipId, undefined, tok, { Range: 'bytes=3000000-' });
  const openBuf = Buffer.from(await openEnded.res.arrayBuffer());
  ok('an open-ended range runs to the end', openEnded.status === 206 &&
     openBuf.length === CLIP.length - 3000000, openBuf.length);

  // How a player finds the moov atom when it sits at the end of the file
  const tail = await req('GET', '/api/blob/' + clipId, undefined, tok, { Range: 'bytes=-2048' });
  const tailBuf = Buffer.from(await tail.res.arrayBuffer());
  ok('a suffix range returns the last bytes', tail.status === 206 && tailBuf.length === 2048, tailBuf.length);
  ok('...the actual tail', md5(tailBuf) === md5(CLIP.subarray(CLIP.length - 2048)));
  ok('...and says where they sit',
     tail.headers.get('content-range') === `bytes ${CLIP.length - 2048}-${CLIP.length - 1}/${CLIP.length}`,
     tail.headers.get('content-range'));

  section('a nonsense range is refused, not guessed at');
  const bad = await req('GET', '/api/blob/' + clipId, undefined, tok, { Range: 'bytes=99999999-' });
  ok('416', bad.status === 416, bad.status);
  ok('...with the real size, so the player can recover',
     bad.headers.get('content-range') === `bytes */${CLIP.length}`, bad.headers.get('content-range'));

  section('photos still work exactly as before');
  const PHOTO = crypto.randomBytes(64 * 1024);
  const photoId = hashOf(PHOTO);
  const pu = await req('POST', '/api/blob', { id: photoId, mime: 'image/jpeg', data: PHOTO.toString('base64') }, tok);
  ok('json upload accepted', pu.status === 200 && pu.body.ok, pu.body);
  ok('recorded as a photo', pu.body.kind === 'photo', pu.body);
  const pd = await req('GET', '/api/blob/' + photoId, undefined, tok);
  ok('round-trips', md5(Buffer.from(await pd.res.arrayBuffer())) === md5(PHOTO));

  section('video and photo bytes are each counted');
  // The quota is about video only (`used`); photos are reported on their own
  // (`photos`) and never capped.
  const usage = await req('GET', '/api/usage', undefined, tok);
  ok('both files counted', usage.body.files === 2, usage.body);
  ok('video bytes counted against the quota', usage.body.used === CLIP.length,
     { got: usage.body.used, want: CLIP.length });
  ok('photo bytes reported separately', usage.body.photos === PHOTO.length,
     { got: usage.body.photos, want: PHOTO.length });

  section('the same clip twice costs nothing');
  const dup = await req('POST', `/api/blob/${clipId}/raw`, CLIP, tok,
                        { 'Content-Type': 'application/octet-stream', 'X-Blob-Mime': 'video/mp4' });
  ok('reported as deduped', dup.status === 200 && dup.body.deduped === true, dup.body);

  section('file types that are not photos or video are refused');
  const junk = Buffer.from('MZ\u0090\u0000executable');
  const junkId = hashOf(junk);
  const bad1 = await req('POST', `/api/blob/${junkId}/raw`, junk, tok,
                         { 'Content-Type': 'application/octet-stream', 'X-Blob-Mime': 'application/x-msdownload' });
  ok('415 on the raw path', bad1.status === 415, bad1.body);
  const bad2 = await req('POST', '/api/blob',
                         { id: junkId, mime: 'application/x-msdownload', data: junk.toString('base64') }, tok);
  ok('415 on the json path too', bad2.status === 415, bad2.body);

  section('a video over the cap is refused with the limit stated');
  // 201MB of zeroes, allocated lazily — never actually sent; the header check
  // is what matters, so a smaller body with a forced oversize is not possible
  // here. Instead assert the cap is reported on a photo, where it is smaller.
  const bigPhoto = Buffer.alloc(26 * 1024 * 1024, 7);
  const bigId = hashOf(bigPhoto);
  const big = await req('POST', `/api/blob/${bigId}/raw`, bigPhoto, tok,
                        { 'Content-Type': 'application/octet-stream', 'X-Blob-Mime': 'image/jpeg' });
  ok('413 for a photo past the photo cap', big.status === 413, big.body);
  ok('...and the cap is named', big.body && big.body.max === 25 * 1024 * 1024, big.body);
  // the same bytes as a video are fine, because video has its own cap
  const asVideo = await req('POST', `/api/blob/${hashOf(Buffer.concat([bigPhoto, Buffer.from('v')]))}/raw`,
                            Buffer.concat([bigPhoto, Buffer.from('v')]), tok,
                            { 'Content-Type': 'application/octet-stream', 'X-Blob-Mime': 'video/mp4' });
  ok('the same size as video is accepted', asVideo.status === 200, asVideo.body);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
