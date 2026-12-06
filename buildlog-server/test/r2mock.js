// r2mock.js — a stand-in for R2: enough S3 to exercise the real client.
//
// It verifies the Authorization header rather than ignoring it, so a request
// whose signed headers disagree with what was actually sent is rejected here.
// The signature's *correctness* is established separately, in sigv4check.js,
// against an independent implementation — this only checks the client is
// self-consistent and reaching the right bucket and key.
'use strict';
const http = require('http');
const { signV4 } = require('../lib/r2');

const BUCKET = process.env.MOCK_BUCKET || 'buildlogger-photos';
const KEY_ID = process.env.MOCK_KEY_ID || 'test-access-key';
const SECRET = process.env.MOCK_SECRET || 'test-secret-key';

const objects = new Map();      // key -> { body: Buffer, mime }
const calls = [];               // every request, for assertions
let failNext = null;            // { method, status } to simulate an outage

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://mock');
    const send = (code, payload, headers = {}) => {
      res.writeHead(code, headers);
      res.end(payload);
    };
    const err = (code, msg) => send(code, `<Error><Message>${esc(msg)}</Message></Error>`,
                                    { 'Content-Type': 'application/xml' });

    // ── path: /<bucket>[/<key...>] ──
    const decoded = decodeURIComponent(url.pathname);
    const parts = decoded.replace(/^\//, '').split('/');
    const bucket = parts.shift();
    const key = parts.join('/');
    calls.push({ method: req.method, bucket, key, query: Object.fromEntries(url.searchParams),
                 bytes: body.length });

    // Introspection, so a test in another process can see what landed.
    // Not signed, and obviously not something a real bucket offers.
    if (decoded === '/__objects') {
      return send(200, JSON.stringify({
        keys: [...objects.keys()].sort(),
        sizes: Object.fromEntries([...objects].map(([k, v]) => [k, v.body.length])),
      }), { 'Content-Type': 'application/json' });
    }
    if (decoded === '/__reset') { objects.clear(); calls.length = 0; return send(200, '{}'); }

    if (bucket !== BUCKET) return err(404, 'NoSuchBucket: ' + bucket);

    // ── signature ──
    const auth = req.headers.authorization || '';
    const m = auth.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/);
    if (!m) return err(403, 'Malformed or missing Authorization header');
    const [, keyId, , region, service, signedHeaders, signature] = m;
    if (keyId !== KEY_ID) return err(403, 'Unknown access key');

    const amzDate = req.headers['x-amz-date'];
    if (!amzDate) return err(403, 'Missing x-amz-date');

    // Rebuild from what actually arrived. If the client signed one set of
    // headers and sent another, this is where it falls over.
    const headers = {};
    signedHeaders.split(';').forEach(h => {
      if (h === 'host' || h.startsWith('x-amz-')) return;   // signV4 adds these itself
      if (req.headers[h] === undefined) return;
      headers[h] = req.headers[h];
    });
    const query = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });

    const expect = signV4({
      method: req.method, host: req.headers.host, path: decoded, query, headers,
      body: (req.method === 'PUT' || req.method === 'POST') ? body : '',
      accessKeyId: KEY_ID, secretAccessKey: SECRET, region, service,
      date: new Date(Date.UTC(
        +amzDate.slice(0, 4), +amzDate.slice(4, 6) - 1, +amzDate.slice(6, 8),
        +amzDate.slice(9, 11), +amzDate.slice(11, 13), +amzDate.slice(13, 15))),
    });
    if (expect._signature !== signature) {
      return err(403, 'SignatureDoesNotMatch');
    }
    // The payload hash must describe the body that turned up.
    const sentHash = req.headers['x-amz-content-sha256'];
    if (sentHash !== expect['x-amz-content-sha256']) {
      return err(400, 'XAmzContentSHA256Mismatch');
    }

    if (failNext && failNext.method === req.method) {
      const f = failNext; failNext = null;
      return err(f.status, 'Simulated failure');
    }

    // ── operations ──
    if (req.method === 'PUT' && key) {
      objects.set(key, { body, mime: req.headers['content-type'] || 'application/octet-stream' });
      return send(200, '', { ETag: '"' + body.length + '"' });
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && key) {
      const o = objects.get(key);
      if (!o) return err(404, 'NoSuchKey');
      const headers2 = { 'Content-Type': o.mime, 'Content-Length': String(o.body.length) };
      if (req.method === 'HEAD') { res.writeHead(200, headers2); return res.end(); }
      return send(200, o.body, headers2);
    }

    if (req.method === 'DELETE' && key) {
      objects.delete(key);
      return send(204, '');
    }

    // ListObjectsV2, with pagination so the client's continuation handling runs
    if (req.method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') || '';
      const token = url.searchParams.get('continuation-token');
      const max = Number(url.searchParams.get('max-keys') || 2);   // small on purpose
      const all = [...objects.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = token ? all.indexOf(token) : 0;
      const page = all.slice(start, start + max);
      const next = all[start + max];
      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult><Name>${esc(BUCKET)}</Name><Prefix>${esc(prefix)}</Prefix>` +
        page.map(k => `<Contents><Key>${esc(k)}</Key><Size>${objects.get(k).body.length}</Size></Contents>`).join('') +
        `<IsTruncated>${next ? 'true' : 'false'}</IsTruncated>` +
        (next ? `<NextContinuationToken>${esc(next)}</NextContinuationToken>` : '') +
        `</ListBucketResult>`;
      return send(200, xml, { 'Content-Type': 'application/xml' });
    }

    return err(400, 'Unsupported: ' + req.method + ' ' + decoded);
  });
});

module.exports = {
  server, objects, calls, BUCKET, KEY_ID, SECRET,
  failOnce(method, status) { failNext = { method, status }; },
  reset() { objects.clear(); calls.length = 0; failNext = null; },
  listen(port) { return new Promise(r => server.listen(port, r)); },
};

if (require.main === module) {
  const port = Number(process.env.PORT || 4569);
  server.listen(port, () => console.log(`R2 mock on ${port}, bucket "${BUCKET}"`));
}
