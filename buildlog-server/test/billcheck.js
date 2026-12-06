// billcheck.js — billing endpoints with Stripe NOT configured.
// The server must behave exactly as it did before Stripe existed.
const BASE = process.env.BASE || 'http://localhost:3111';
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
};

async function req(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}

(async () => {
  console.log('\n=== Billing, Stripe unconfigured ===');
  const email = 'nostripe' + Date.now() + '@test.local';
  const su = await req('POST', '/api/signup', { company: 'Test GC', name: 'Rudy', email, password: 'pw123456' });
  ok('signup succeeds', su.status === 200 && su.body.token, su.body);
  const tok = su.body.token;

  const b = await req('GET', '/api/billing', undefined, tok);
  ok('GET /api/billing 200', b.status === 200, b.body);
  ok('reports stripe.configured false', b.body.stripe && b.body.stripe.configured === false, b.body.stripe);
  ok('publishable key withheld when unconfigured', b.body.stripe.publishableKey === '', b.body.stripe);
  ok('subscription block present and empty', b.body.subscription && b.body.subscription.status === null, b.body.subscription);
  ok('uploads allowed', b.body.uploads && b.body.uploads.ok === true, b.body.uploads);
  // The tiers are published whether or not Stripe is wired up, because the app
  // has to be able to quote a price on a server with no processor attached.
  const pr = b.body.stripe.pricing;
  ok('the tiers are exposed', pr && pr.baseSeats === 1 && pr.tiers.length === 3, pr);
  ok('each one carries a service fee and a per-person rate',
     pr.tiers.map(t => t.fee).join(',') === '29,56,128'
     && pr.tiers.map(t => t.rate).join(',') === '15,12,9', pr.tiers);
  ok('the rate falls as the fee rises — the whole point of the structure',
     pr.tiers.every((t, i) => i === 0 || (t.fee > pr.tiers[i-1].fee && t.rate < pr.tiers[i-1].rate)),
     pr.tiers);
  ok('and the video allowance rises with it',
     pr.tiers.map(t => t.videoGB).join(',') === '250,1024,4096', pr.tiers);
  ok('where each one takes over is not sent — it falls out of the fees',
     pr.tiers.every(t => t.from === undefined && t.to === undefined), pr.tiers);
  ok('there are no per-plan prices any more, because there is no plan to buy',
     b.body.stripe.planPrices === undefined && b.body.stripe.planSeats === undefined,
     b.body.stripe);
  ok('storage price exposed', b.body.stripe.storagePrice === 5, b.body.stripe);
  ok('and the headcount sub accounts come in at', b.body.stripe.subsFrom === 26, b.body.stripe);

  const co = await req('POST', '/api/billing/checkout', { plan: 'crew' }, tok);
  ok('checkout returns 503 when unconfigured', co.status === 503, co);
  ok('503 names the missing variables', Array.isArray(co.body.missing) && co.body.missing.includes('STRIPE_SECRET_KEY'), co.body);

  const po = await req('POST', '/api/billing/portal', undefined, tok);
  ok('portal returns 503 when unconfigured', po.status === 503, po);

  const rf = await req('POST', '/api/billing/refresh', undefined, tok);
  ok('refresh is a no-op when unconfigured', rf.status === 200 && rf.body.configured === false, rf.body);

  // The tier is not settable — it is whichever one is cheapest at the
  // headcount. A one-person account is on Crew, and asking for anything else
  // is refused with an explanation rather than quietly accepted.
  const pu = await req('PUT', '/api/billing', { plan: 'company' }, tok);
  ok('PUT plan is refused, whatever is named', pu.status === 409, pu.body);
  ok('and the refusal carries the real numbers', pu.body.seats && pu.body.seats.used === 1, pu.body.seats);
  ok('naming the tier it is already on changes nothing and errors on nothing',
     (await req('PUT', '/api/billing', { plan: 'crew' }, tok)).status === 200);
  ok('the account is where the headcount puts it',
     (await req('GET', '/api/billing', undefined, tok)).body.plan === 'crew');

  const card = await req('PUT', '/api/billing', { card: { brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2030, name: 'R Kim' } }, tok);
  ok('PUT card still works locally', card.status === 200 && card.body.card.last4 === '4242', card.body);

  const bad = await req('PUT', '/api/billing', { plan: 'platinum' }, tok);
  ok('a made-up plan is refused too', bad.status === 409, bad);

  const sb = await req('POST', '/api/storage-blocks', { blocks: 3 }, tok);
  ok('storage blocks set locally', sb.status === 200 && sb.body.blocks === 3, sb.body);
  // One person is on Crew, which carries 250 GB of video, plus 100 GB a block.
  ok('quota reflects the blocks', sb.body.limit === (250 + 300) * 1024 * 1024 * 1024, sb.body.limit);

  const u = await req('GET', '/api/usage', undefined, tok);
  ok('usage reports billingConfigured false', u.body.billingConfigured === false, u.body);
  ok('usage reports uploads allowed', u.body.uploads.ok === true, u.body.uploads);

  // Uploading must not be gated when nobody is billing
  const data = Buffer.from('x'.repeat(2048)).toString('base64');
  const bl = await req('POST', '/api/blob', { id: 'testblob' + Date.now(), data, mime: 'image/jpeg' }, tok);
  ok('blob upload allowed with no billing', bl.status === 200 && bl.body.ok, bl.body);

  // ── The quota is a video quota ────────────────────────────────────────────
  // Photos and documents are unlimited on every plan, so nothing a customer
  // shoots can fill them up. Only video counts against the number.
  const q1 = await req('GET', '/api/usage', undefined, tok);
  ok('the quota says it is about video', q1.body.kind === 'video', q1.body.kind);
  ok('the photo just uploaded does not count against it', q1.body.used === 0, q1.body.used);
  ok('...it is reported under photos instead', q1.body.photos >= 2048, q1.body.photos);
  ok('photos carry a fair-use ceiling, far above the plan',
     q1.body.fairUse > q1.body.limit && q1.body.fairUseOver === false, q1.body);

  const clip = Buffer.from('v'.repeat(4096)).toString('base64');
  const vid = await req('POST', '/api/blob', { id: 'testclip' + Date.now(), data: clip, mime: 'video/mp4' }, tok);
  ok('a video uploads too', vid.status === 200 && vid.body.ok, vid.body);
  const q2 = await req('GET', '/api/usage', undefined, tok);
  ok('and the video is what moves the quota', q2.body.used >= 4096, q2.body.used);
  ok('the photo count did not move with it', q2.body.photos === q1.body.photos, q2.body);

  // ── Cancelling with no processor in the picture ───────────────────────────
  // The server still has to keep the promise the app makes on screen: use of
  // the service to the end of the month, and nothing taken away before then.
  const fresh = await req('POST', '/api/signup', { company: 'No Card Co', name: 'Rudy',
                            email: 'nocard' + Date.now() + '@test.local', password: 'pw123456' });
  const noSub = await req('POST', '/api/billing/cancel', { reason: 'testing' }, fresh.body.token);
  ok('nothing to cancel without a card or a subscription', noSub.status === 409, noSub);

  const onFile = await req('PUT', '/api/billing', { card: { brand: 'Visa', last4: '4242', expMonth: 4, expYear: 2031 } }, tok);
  ok('a card can be put on file in this mode', onFile.status === 200, onFile);

  const cx = await req('POST', '/api/billing/cancel', { reason: 'Not using it enough' }, tok);
  ok('cancel 200', cx.status === 200, cx);
  ok('it reports back as ending', cx.body.subscription.cancelAtPeriodEnd === true, cx.body);
  const endsAt = Date.parse(cx.body.subscription.periodEnd || '');
  const monthEnd = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1) - 1;
  ok('it runs to the end of this month', Math.abs(endsAt - monthEnd) < 2000,
     { endsAt: cx.body.subscription.periodEnd, monthEnd: new Date(monthEnd).toISOString() });

  const after = await req('GET', '/api/billing', undefined, tok);
  ok('billing reports it as ending', after.body.subscription.cancelAtPeriodEnd === true, after.body.subscription);
  ok('uploads are untouched', after.body.uploads.ok === true, after.body.uploads);
  const stillUp = await req('POST', '/api/blob', { id: 'aftercancel' + Date.now(), data, mime: 'image/jpeg' }, tok);
  ok('and a photo still goes up', stillUp.status === 200, stillUp.body);

  ok('cancelling twice is refused', (await req('POST', '/api/billing/cancel', {}, tok)).status === 409);

  const rs = await req('POST', '/api/billing/resume', undefined, tok);
  ok('resume 200', rs.status === 200, rs);
  ok('no longer ending', rs.body.subscription.cancelAtPeriodEnd === false, rs.body);
  ok('resuming what is not ending is refused', (await req('POST', '/api/billing/resume', undefined, tok)).status === 409);
  ok('cancel needs a session', (await req('POST', '/api/billing/cancel', {})).status === 401);

  // Webhook must refuse cleanly rather than crash
  const wh = await fetch(BASE + '/api/stripe/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  ok('webhook 503 when unconfigured', wh.status === 503, wh.status);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
