'use strict';
/* ===========================================================================
   r2.js — just enough S3 to talk to Cloudflare R2.

   R2 speaks the S3 API, and the four things BuildLogger needs from it are PUT,
   GET, DELETE and LIST. The AWS SDK brings tens of megabytes for that, so this
   signs requests itself: SigV4 is about eighty lines and `fetch` does the rest.

   The signing is cross-checked against a reference implementation in
   test/r2check.js — writing both a signer and the mock it talks to proves
   nothing on its own.
   =========================================================================== */
const crypto = require('crypto');

const sha256hex = b => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (key, str) => crypto.createHmac('sha256', key).update(str, 'utf8').digest();

// AWS wants RFC 3986, and encodeURIComponent leaves !'()* alone.
function uriEscape(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
// Path segments are escaped individually so the separators survive.
function encodePath(p) {
  return p.split('/').map(uriEscape).join('/');
}

/**
 * Sign a request the way SigV4 wants, returning the headers to send.
 * Exported on its own so the test can compare it against a reference signer.
 */
function signV4(opts) {
  const {
    method, host, path: rawPath, query = {}, headers = {}, body = '',
    accessKeyId, secretAccessKey, region = 'auto', service = 's3', date = new Date(),
  } = opts;

  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');   // 20260918T153300Z
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256hex(body || '');

  // Host and the two x-amz headers are always signed; anything the caller
  // passed in (content-type, for instance) joins them.
  const all = {};
  Object.keys(headers).forEach(k => { all[k.toLowerCase()] = String(headers[k]).trim(); });
  all.host = host;
  all['x-amz-content-sha256'] = payloadHash;
  all['x-amz-date'] = amzDate;

  const signedHeaders = Object.keys(all).sort();
  const canonicalHeaders = signedHeaders.map(k => k + ':' + all[k] + '\n').join('');
  const signedHeaderList = signedHeaders.join(';');

  const canonicalQuery = Object.keys(query).sort()
    .map(k => uriEscape(k) + '=' + uriEscape(String(query[k])))
    .join('&');

  const canonicalRequest = [
    method,
    encodePath(rawPath),
    canonicalQuery,
    canonicalHeaders,
    signedHeaderList,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256hex(canonicalRequest),
  ].join('\n');

  const signingKey = ['aws4_request'].reduce(
    (k, part) => hmac(k, part),
    hmac(hmac(hmac('AWS4' + secretAccessKey, dateStamp), region), service));
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
                   `SignedHeaders=${signedHeaderList}, Signature=${signature}`,
    // handy for tests
    _canonicalRequest: canonicalRequest,
    _stringToSign: stringToSign,
    _signature: signature,
  };
}

/**
 * A tiny R2 client.
 *   accountId          Cloudflare account id (used to build the endpoint)
 *   accessKeyId        R2 API token id
 *   secretAccessKey    R2 API token secret
 *   bucket             bucket name
 *   endpoint           override, for tests or an S3-compatible stand-in
 */
function makeR2(cfg) {
  const endpoint = (cfg.endpoint ||
    `https://${cfg.accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
  const url = new URL(endpoint);
  const base = { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey,
                 region: cfg.region || 'auto', service: 's3' };
  const bucket = cfg.bucket;

  async function call(method, key, { body = '', headers = {}, query = {} } = {}) {
    // Path-style addressing: /<bucket>/<key>. R2 accepts it and it keeps the
    // signature simple.
    const p = '/' + bucket + (key ? '/' + key : '');
    // Sign content-length alongside the body, the way the AWS SDKs do. It is
    // optional as far as S3 is concerned, but signing it means a request whose
    // length was rewritten in transit fails outright instead of quietly
    // succeeding against the wrong bytes.
    const hdrs = { ...headers };
    if (method === 'PUT' || method === 'POST') {
      hdrs['content-length'] = String(Buffer.byteLength(body || ''));
    }
    const signed = signV4({ ...base, method, host: url.host, path: p, query, headers: hdrs, body });
    delete signed._canonicalRequest; delete signed._stringToSign; delete signed._signature;

    const qs = Object.keys(query).sort()
      .map(k => uriEscape(k) + '=' + uriEscape(String(query[k]))).join('&');
    const target = url.origin + encodePath(p) + (qs ? '?' + qs : '');

    const res = await fetch(target, {
      method,
      headers: signed,
      body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : body,
    });
    return res;
  }

  return {
    endpoint, bucket,

    async put(key, buf, mime) {
      const res = await call('PUT', key, {
        body: buf,
        headers: { 'content-type': mime || 'application/octet-stream' },
      });
      if (!res.ok) {
        throw new Error(`R2 PUT ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
      }
      return true;
    },

    // null for "not there", which the caller treats as a 404 rather than an error.
    async get(key) {
      const res = await call('GET', key);
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`R2 GET ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
      }
      return Buffer.from(await res.arrayBuffer());
    },

    async del(key) {
      const res = await call('DELETE', key);
      // S3 deletes are idempotent; a missing key is a success, not a problem.
      if (!res.ok && res.status !== 404) {
        throw new Error(`R2 DELETE ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
      }
      return true;
    },

    async head(key) {
      const res = await call('HEAD', key);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`R2 HEAD ${key} failed: ${res.status}`);
      return { bytes: Number(res.headers.get('content-length') || 0),
               mime: res.headers.get('content-type') || '' };
    },

    // Keys under a prefix, following continuation tokens to the end.
    async list(prefix) {
      const keys = [];
      let token = null;
      do {
        const query = { 'list-type': '2', prefix };
        if (token) query['continuation-token'] = token;
        const res = await call('GET', '', { query });
        if (!res.ok) {
          throw new Error(`R2 LIST ${prefix} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
        }
        const xml = await res.text();
        for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) {
          keys.push(m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
        }
        const more = /<IsTruncated>true<\/IsTruncated>/.test(xml);
        const tok = xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/);
        token = more && tok ? tok[1] : null;
      } while (token);
      return keys;
    },

    // One cheap call to prove the credentials and bucket are real, used at boot.
    async check() {
      const res = await call('GET', '', { query: { 'list-type': '2', 'max-keys': '1' } });
      if (res.ok) return { ok: true };
      return { ok: false, status: res.status, body: (await res.text()).slice(0, 300) };
    },
  };
}

module.exports = { makeR2, signV4, uriEscape, encodePath, sha256hex };
