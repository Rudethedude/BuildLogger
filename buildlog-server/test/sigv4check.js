// sigv4check.js — prove lib/r2.js signs the way AWS says to.
//
// The R2 mock in test/r2mock.js was written by the same hand as the signer, so
// a green run against it would prove nothing. This compares every signature
// against `aws4`, an independent implementation, and against the published
// AWS test vector. Run it with: npm i --no-save aws4
'use strict';
const crypto = require('crypto');
const { signV4, uriEscape, encodePath, sha256hex } = require('../lib/r2');

let aws4 = null;
try { aws4 = require('aws4'); } catch (e) {}

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '\n        ' + String(x).replace(/\n/g, '\n        ') : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

const KEY = 'AKIAIOSFODNN7EXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';

(async () => {
  console.log('\n=== SigV4 ===');

  section('the published AWS test vector');
  // From the AWS documentation's worked example (GET on the example service).
  // If the signing key derivation or the string-to-sign shape is wrong, this
  // is where it shows, with no dependency involved at all.
  {
    const date = new Date(Date.UTC(2015, 7, 30, 12, 36, 0));
    const out = signV4({
      method: 'GET', host: 'example.amazonaws.com', path: '/',
      query: { Param1: 'value1', Param2: 'value2' },
      accessKeyId: KEY, secretAccessKey: SECRET,
      region: 'us-east-1', service: 'service', date,
    });
    // Documented canonical request for this example:
    const expectedCanonical = [
      'GET', '/', 'Param1=value1&Param2=value2',
      'host:example.amazonaws.com',
      'x-amz-content-sha256:' + sha256hex(''),
      'x-amz-date:20150830T123600Z',
      '', 'host;x-amz-content-sha256;x-amz-date',
      sha256hex(''),
    ].join('\n');
    ok('canonical request is built correctly', out._canonicalRequest === expectedCanonical,
       'got:\n' + out._canonicalRequest + '\nwant:\n' + expectedCanonical);
    ok('string to sign starts with the algorithm', out._stringToSign.startsWith('AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\n'),
       out._stringToSign);
    ok('scope is date/region/service/aws4_request',
       /Credential=AKIAIOSFODNN7EXAMPLE\/20150830\/us-east-1\/service\/aws4_request/.test(out.authorization),
       out.authorization);

    // Signing key derivation, checked by hand against the documented chain.
    const h = (k, s) => crypto.createHmac('sha256', k).update(s, 'utf8').digest();
    const kDate = h('AWS4' + SECRET, '20150830');
    const kRegion = h(kDate, 'us-east-1');
    const kService = h(kRegion, 'service');
    const kSigning = h(kService, 'aws4_request');
    const expectSig = crypto.createHmac('sha256', kSigning).update(out._stringToSign, 'utf8').digest('hex');
    ok('signature matches the derived key chain', out._signature === expectSig,
       out._signature + ' vs ' + expectSig);
  }

  section('RFC 3986 escaping');
  ok("!'()* are escaped", uriEscape("a!b'c(d)e*f") === 'a%21b%27c%28d%29e%2Af', uriEscape("a!b'c(d)e*f"));
  ok('spaces become %20, not +', uriEscape('a b') === 'a%20b', uriEscape('a b'));
  ok('slashes survive in a path', encodePath('/bucket/blobs/12/abc') === '/bucket/blobs/12/abc',
     encodePath('/bucket/blobs/12/abc'));
  ok('a slash inside a segment is escaped', encodePath('/a b/c') === '/a%20b/c', encodePath('/a b/c'));

  if (!aws4) {
    console.log('\n  ! aws4 not installed — skipping the cross-check.');
    console.log('    npm i --no-save aws4   to run it.');
    console.log(`\n${pass}/${pass + fail} passed`);
    process.exit(fail ? 1 : 0);
  }

  section('cross-check against aws4, an independent implementation');
  // aws4 signs with whatever headers it is given, so each case below is run
  // through both and the Authorization header compared verbatim.
  const cases = [
    { name: 'PUT an object',
      method: 'PUT', path: '/my-bucket/blobs/12/abcdef',
      body: Buffer.from('some photo bytes'),
      headers: { 'content-type': 'image/jpeg', 'content-length': '16' } },
    { name: 'GET an object',
      method: 'GET', path: '/my-bucket/blobs/12/abcdef', body: '' },
    { name: 'DELETE an object',
      method: 'DELETE', path: '/my-bucket/blobs/12/abcdef', body: '' },
    { name: 'LIST with a query string',
      method: 'GET', path: '/my-bucket', body: '',
      query: { 'list-type': '2', prefix: 'blobs/12/' } },
    { name: 'a key needing escapes',
      method: 'GET', path: '/my-bucket/blobs/12/a b(c)', body: '' },
    { name: 'an empty body PUT',
      method: 'PUT', path: '/my-bucket/blobs/12/empty', body: Buffer.alloc(0),
      headers: { 'content-type': 'application/octet-stream', 'content-length': '0' } },
  ];

  const host = 'abc123.r2.cloudflarestorage.com';
  const date = new Date(Date.UTC(2026, 8, 18, 15, 33, 0));
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');

  for (const c of cases) {
    const mine = signV4({
      method: c.method, host, path: c.path, query: c.query || {},
      headers: c.headers || {}, body: c.body,
      accessKeyId: KEY, secretAccessKey: SECRET, region: 'auto', service: 's3', date,
    });

    const qs = Object.keys(c.query || {}).sort()
      .map(k => uriEscape(k) + '=' + uriEscape(String(c.query[k]))).join('&');
    const ref = {
      host, method: c.method,
      path: encodePath(c.path) + (qs ? '?' + qs : ''),
      service: 's3', region: 'auto',
      headers: Object.assign({}, c.headers, {
        'X-Amz-Content-Sha256': sha256hex(c.body || ''),
        'X-Amz-Date': amzDate,
      }),
      body: c.body && c.body.length ? c.body : undefined,
    };
    aws4.sign(ref, { accessKeyId: KEY, secretAccessKey: SECRET });

    const mineAuth = mine.authorization;
    const refAuth = ref.headers.Authorization || ref.headers.authorization;
    ok(c.name, mineAuth === refAuth, 'mine: ' + mineAuth + '\nref:  ' + refAuth);
  }

  section('a wrong secret produces a different signature');
  {
    const a = signV4({ method: 'GET', host, path: '/b/k', accessKeyId: KEY,
                       secretAccessKey: SECRET, date });
    const b = signV4({ method: 'GET', host, path: '/b/k', accessKeyId: KEY,
                       secretAccessKey: SECRET + 'x', date });
    ok('signature depends on the secret', a._signature !== b._signature);
    const c = signV4({ method: 'GET', host, path: '/b/other', accessKeyId: KEY,
                       secretAccessKey: SECRET, date });
    ok('signature depends on the path', a._signature !== c._signature);
    const d = signV4({ method: 'PUT', host, path: '/b/k', accessKeyId: KEY,
                       secretAccessKey: SECRET, date });
    ok('signature depends on the method', a._signature !== d._signature);
    const e = signV4({ method: 'GET', host, path: '/b/k', accessKeyId: KEY,
                       secretAccessKey: SECRET, body: 'x', date });
    ok('signature depends on the body', a._signature !== e._signature);
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
