// stripemock.js — a minimal stand-in for api.stripe.com, just the endpoints
// server.js calls. Lets the whole billing flow be exercised end to end without
// a network or live keys. Signature verification is NOT mocked: the webhook
// tests sign real payloads with the real secret.
const http = require('http');
const { URLSearchParams } = require('url');

const state = {
  customers: {},     // id -> customer
  subs: {},          // id -> subscription
  sessions: {},
  calls: [],         // every request, for assertions
  // Idempotency-Key -> { code, body } for POSTs, replayed the way Stripe does
  // for 24 hours: the same key always gets the first answer back.
  idem: {},
  // Test knobs. failCheckoutCreates: the next N checkout creates are made but
  // answered with a 500 (the response "lost" after Stripe acted).
  // failSubReads: the next N GET /v1/subscriptions/:id answer 503.
  // delayMs: { '/v1/customers': 150 } or { path: [400, 0] } delays answers.
  failCheckoutCreates: 0,
  failSubReads: 0,
  delayMs: {},
  // Seeded from the clock rather than from 1. A server database outlives a
  // run of these suites, so ids that restarted every run would hand the next
  // run a customer id some earlier run's account already owns — and the
  // webhook, quite correctly, would apply the subscription to that old
  // account. The bug was in the fixture, not the server.
  nextId: Date.now() % 1e6,
};
const nid = p => `${p}_${String(state.nextId++).padStart(6, '0')}`;

const PRICE_PLAN = { price_solo: 'solo', price_crew: 'crew', price_company: 'company' };
const PRICE_STORAGE = 'price_storage';

function makeSub(customer, items, opts = {}) {
  const id = opts.id || nid('sub');
  const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
  return {
    id, object: 'subscription', customer,
    status: opts.status || 'active',
    cancel_at_period_end: false,
    current_period_end: periodEnd,
    trial_end: null,
    metadata: opts.metadata || {},
    items: {
      object: 'list',
      data: items.map(it => ({
        id: it.id || nid('si'), object: 'subscription_item',
        price: { id: it.price, object: 'price' },
        quantity: it.quantity === undefined ? 1 : it.quantity,
        current_period_end: periodEnd,
      })),
    },
  };
}

// form-encoded body -> nested object, the way Stripe encodes arrays:
//   items[0][price]=price_crew&items[0][quantity]=1
function parseForm(raw) {
  const out = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    const parts = k.replace(/\]/g, '').split('[');
    let cur = out;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i];
      const nextIsIndex = /^\d+$/.test(parts[i + 1]);
      if (cur[key] === undefined) cur[key] = nextIsIndex ? [] : {};
      cur = cur[key];
    }
    cur[parts[parts.length - 1]] = v;
  }
  return out;
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => raw += c);
  req.on('end', () => {
    const url = new URL(req.url, 'http://mock');
    const p = url.pathname;
    const body = raw ? parseForm(raw) : {};
    const idemKey = req.method === 'POST' ? (req.headers['idempotency-key'] || '') : '';
    state.calls.push({ method: req.method, path: p, body, idempotencyKey: idemKey });
    const write = (code, obj) => {
      const s = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
      res.end(s);
    };
    // A number delays every answer on the path; an array is used up one
    // request at a time, so a test can make an earlier request answer last.
    const dq = state.delayMs[p];
    const delay = Array.isArray(dq) ? (dq.length ? dq.shift() : 0) : (dq || 0);
    let send = (code, obj) => {
      if (idemKey && code < 500) state.idem[idemKey] = { code, body: JSON.parse(JSON.stringify(obj)) };
      if (delay) setTimeout(() => write(code, obj), delay); else write(code, obj);
    };
    if (idemKey && state.idem[idemKey]) {
      const hit = state.idem[idemKey];
      // A lost answer stays lost while the outage lasts.
      if (p === '/v1/checkout/sessions' && state.failCheckoutCreates > 0) {
        state.failCheckoutCreates--;
        return write(500, { error: { type: 'api_error', message: 'Stripe is down (mock)' } });
      }
      state.calls[state.calls.length - 1].replayed = true;
      return write(hit.code, hit.body);
    }
    const err = (code, msg) => send(code, { error: { type: 'invalid_request_error', message: msg } });

    try {
      // ── customers ──
      if (req.method === 'POST' && p === '/v1/customers') {
        const c = { id: nid('cus'), object: 'customer', email: body.email, name: body.name,
                    metadata: body.metadata || {}, invoice_settings: { default_payment_method: null } };
        state.customers[c.id] = c;
        return send(200, c);
      }
      let m = p.match(/^\/v1\/customers\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const c = state.customers[m[1]];
        if (!c) return err(404, 'No such customer');
        const out = JSON.parse(JSON.stringify(c));
        if (c.invoice_settings.default_payment_method && String(url.searchParams.get('expand[0]') || '').includes('default_payment_method')) {
          out.invoice_settings.default_payment_method = state.paymentMethods
            ? state.paymentMethods[c.invoice_settings.default_payment_method]
            : c.invoice_settings.default_payment_method;
        }
        return send(200, out);
      }

      // ── payment methods ──
      if (req.method === 'GET' && p === '/v1/payment_methods') {
        const cust = url.searchParams.get('customer');
        const pms = Object.values(state.paymentMethods || {}).filter(x => x.customer === cust);
        return send(200, { object: 'list', data: pms });
      }
      m = p.match(/^\/v1\/payment_methods\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const pm = (state.paymentMethods || {})[m[1]];
        if (!pm) return err(404, 'No such payment method');
        return send(200, pm);
      }

      // ── subscriptions ──
      if (req.method === 'GET' && p === '/v1/subscriptions') {
        const cust = url.searchParams.get('customer');
        return send(200, { object: 'list', data: Object.values(state.subs).filter(s => s.customer === cust) });
      }
      m = p.match(/^\/v1\/subscriptions\/([^/]+)$/);
      if (m && req.method === 'GET' && state.failSubReads > 0) {
        state.failSubReads--;
        return send(503, { error: { type: 'api_error', message: 'Stripe is down (mock)' } });
      }
      if (m && req.method === 'GET') {
        const s = state.subs[m[1]];
        if (!s) return err(404, 'No such subscription');
        return send(200, s);
      }
      if (m && req.method === 'POST') {
        const s = state.subs[m[1]];
        if (!s) return err(404, 'No such subscription');
        // Tests set this to make Stripe refuse the next N changes (an outage).
        if (state.failUpdates > 0) { state.failUpdates--; return send(400, { error: { type: 'api_error', message: 'Stripe is down (mock)' } }); }
        // A cancel/resume update sends no items at all. Treating that as "no
        // items" would empty the subscription, which is how a mock quietly
        // invents a bug the real API would never have.
        if (body.cancel_at_period_end !== undefined) {
          s.cancel_at_period_end = body.cancel_at_period_end === 'true' || body.cancel_at_period_end === true;
        }
        if (body.cancellation_details) s.cancellation_details = body.cancellation_details;
        if (!body.items) return send(200, s);
        const incoming = body.items;
        const kept = [];
        for (const it of incoming) {
          if (it.deleted === 'true' || it.deleted === true) continue;       // removed item
          if (it.id) {
            const ex = s.items.data.find(x => x.id === it.id);
            if (!ex) return err(400, 'No such subscription item: ' + it.id);
            ex.price = { id: it.price, object: 'price' };
            ex.quantity = it.quantity === undefined ? ex.quantity : parseInt(it.quantity, 10);
            kept.push(ex);
          } else {
            kept.push({ id: nid('si'), object: 'subscription_item',
                        price: { id: it.price, object: 'price' },
                        quantity: it.quantity === undefined ? 1 : parseInt(it.quantity, 10),
                        current_period_end: s.current_period_end });
          }
        }
        s.items.data = kept;
        s._lastProration = body.proration_behavior;
        return send(200, s);
      }

      // ── checkout ──
      if (req.method === 'POST' && p === '/v1/checkout/sessions') {
        const id = nid('cs');
        const sess = { id, object: 'checkout.session', url: `https://checkout.stripe.test/c/${id}`,
                       customer: body.customer, mode: body.mode, status: 'open',
                       expires_at: body.expires_at ? Number(body.expires_at) : null,
                       metadata: body.metadata || {},
                       client_reference_id: body.client_reference_id,
                       line_items: body.line_items || [],
                       success_url: body.success_url, cancel_url: body.cancel_url,
                       subscription: null };
        state.sessions[id] = sess;
        if (state.failCheckoutCreates > 0) {
          // Stripe made it; the caller never hears. Remember the real answer
          // for the key, as Stripe would.
          state.failCheckoutCreates--;
          if (idemKey) state.idem[idemKey] = { code: 200, body: JSON.parse(JSON.stringify(sess)) };
          return write(500, { error: { type: 'api_error', message: 'Stripe is down (mock)' } });
        }
        return send(200, sess);
      }
      m = p.match(/^\/v1\/checkout\/sessions\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const sess = state.sessions[m[1]];
        if (!sess) return err(404, 'No such checkout session');
        return send(200, sess);
      }
      m = p.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/);
      if (m && req.method === 'POST') {
        const sess = state.sessions[m[1]];
        if (!sess) return err(404, 'No such checkout session');
        if (sess.status !== 'open') return err(400, 'Only Checkout Sessions with a status in [\"open\"] can be expired.');
        sess.status = 'expired';
        return send(200, sess);
      }

      // ── billing portal ──
      if (req.method === 'POST' && p === '/v1/billing_portal/sessions') {
        const id = nid('bps');
        return send(200, { id, object: 'billing_portal.session',
                           url: `https://billing.stripe.test/p/${id}`,
                           customer: body.customer, return_url: body.return_url });
      }

      return err(404, 'Mock has no route for ' + req.method + ' ' + p);
    } catch (e) {
      return err(500, e.message);
    }
  });
});

// Test-side helpers, used by stripecheck.js via direct require
state.paymentMethods = {};
module.exports = {
  server, state, makeSub, PRICE_PLAN, PRICE_STORAGE, nid,
  addCard(customerId, card) {
    const pm = { id: nid('pm'), object: 'payment_method', type: 'card', customer: customerId,
                 card: { brand: card.brand || 'visa', last4: card.last4 || '4242',
                         exp_month: card.expMonth || 12, exp_year: card.expYear || 2030 },
                 billing_details: { name: card.name || '' } };
    state.paymentMethods[pm.id] = pm;
    if (state.customers[customerId]) state.customers[customerId].invoice_settings.default_payment_method = pm.id;
    return pm;
  },
  // What Stripe does when someone pays on the hosted page: the session is
  // complete and a live subscription exists for the customer. No webhook.
  completeSession(sessionId, opts = {}) {
    const sess = state.sessions[sessionId];
    const items = (sess.line_items || []).map(li => ({ price: li.price, quantity: parseInt(li.quantity, 10) || 1 }));
    const sub = makeSub(sess.customer, items, { metadata: { accountId: (sess.metadata || {}).accountId }, status: opts.status });
    state.subs[sub.id] = sub;
    sess.status = 'complete'; sess.subscription = sub.id;
    return sub;
  },
  sessionsFor(customerId) { return Object.values(state.sessions).filter(x => x.customer === customerId); },
  listen(port) { return new Promise(r => server.listen(port, r)); },
};

if (require.main === module) {
  server.listen(Number(process.env.PORT || 4242), () => console.log('stripe mock on', process.env.PORT || 4242));
}
