// ============================================================================
// BuildLog Server — accounts, data sync, snapshots/recovery, admin API
// ----------------------------------------------------------------------------
// Run:      node server.js          (default port 3000, override with PORT=)
// Data:     ./data/buildlog.db      (SQLite — back this file up and you have
//                                    every customer's data)
// Admin:    credentials are printed on first boot and saved to
//           ./data/ADMIN_CREDENTIALS.txt — change the password after login.
// ============================================================================

const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { makeR2 } = require('./lib/r2');

const PORT = process.env.PORT || 3000;
// Override with DATA_DIR to put the database and photo files somewhere else —
// a mounted volume in production, or a separate directory per instance when
// running more than one copy against the same checkout.
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'buildlog.db'));

// ── Schema ──────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'customer',
    created_at TEXT NOT NULL,
    last_seen TEXT
  );
  CREATE TABLE IF NOT EXISTS states (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    data TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'auto',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_snap_acct ON snapshots(account_id, created_at);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    created_at TEXT NOT NULL,
    last_seen TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS blobs (
    id TEXT NOT NULL,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    mime TEXT NOT NULL DEFAULT 'image/jpeg',
    bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (account_id, id)
  );
  CREATE TABLE IF NOT EXISTS shares (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    token TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    project_name TEXT NOT NULL DEFAULT '',
    html TEXT NOT NULL,
    css TEXT NOT NULL DEFAULT '',
    blob_ids TEXT NOT NULL DEFAULT '[]',
    expires_at TEXT,
    created_at TEXT NOT NULL,
    viewed_at TEXT,
    view_count INTEGER NOT NULL DEFAULT 0,
    approved_at TEXT,
    approved_name TEXT DEFAULT '',
    approved_note TEXT DEFAULT '',
    revoked INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS shares_account ON shares(account_id);
  CREATE TABLE IF NOT EXISTS invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    token TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL,
    project_name TEXT NOT NULL DEFAULT '',
    phase_id TEXT,
    phase_name TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    used_count INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_inv_acct ON invites(account_id);
  CREATE TABLE IF NOT EXISTS invite_uploads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    invite_id INTEGER NOT NULL REFERENCES invites(id),
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    applied INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_invup_acct ON invite_uploads(account_id, applied);
`);
// Column migrations for databases created before these columns existed
try { db.exec(`ALTER TABLE accounts ADD COLUMN plan TEXT NOT NULL DEFAULT 'crew'`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN storage_blocks INTEGER NOT NULL DEFAULT 0`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN quota_notified INTEGER NOT NULL DEFAULT 0`); } catch (e) {}
try { db.exec(`ALTER TABLE shares ADD COLUMN css TEXT NOT NULL DEFAULT ''`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN trial_ends TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN card_json TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'`); } catch (e) {}
// Stripe links an account to a customer and a subscription. sub_status mirrors
// what Stripe reports; nothing here is the source of truth for money.
try { db.exec(`ALTER TABLE accounts ADD COLUMN stripe_customer_id TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN stripe_sub_id TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN sub_status TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN sub_period_end TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN sub_cancel_at_period_end INTEGER NOT NULL DEFAULT 0`); } catch (e) {}
// Why someone left, in their own words. Worth more than any dashboard metric,
// and it is the only reason the cancel form asks anything at all.
try { db.exec(`ALTER TABLE accounts ADD COLUMN cancel_reason TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN cancel_requested_at TEXT`); } catch (e) {}
// Dead since graduated pricing: there is no seat allowance to go over, so
// there is no overage clock either. The columns stay because databases in the
// field have them and SQLite would rather not drop a column; nothing reads
// them. Delete these four lines once no deployment predates 14.5.
try { db.exec(`ALTER TABLE accounts ADD COLUMN extra_seats INTEGER NOT NULL DEFAULT 0`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN seats_over_since TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN seats_added_at TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN seats_added_n INTEGER NOT NULL DEFAULT 0`); } catch (e) {}
// Graduated pricing: every person is billed, so there is no overage to track.
// What matters instead is the headcount the last invoice was raised on, and
// whether anyone has joined since.
try { db.exec(`ALTER TABLE accounts ADD COLUMN billed_people INTEGER`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN people_added_since TEXT`); } catch (e) {}
try { db.exec(`ALTER TABLE accounts ADD COLUMN people_notified_at TEXT`); } catch (e) {}

// People who sign in to this company's account with their own email. The owner
// is the accounts row itself and is not listed here. A 'member' holds a seat
// and works in the app; a 'sub' is an Enterprise-only outside contractor who
// can see photos on the projects they are given and change nothing.
db.exec(`
  CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    email TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    pass_hash TEXT,
    role TEXT NOT NULL DEFAULT 'member',
    projects TEXT NOT NULL DEFAULT '[]',
    invite_token TEXT,
    invited_at TEXT,
    accepted_at TEXT,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_seen TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_member_email_lookup ON members(account_id, email);
  CREATE INDEX IF NOT EXISTS idx_member_acct ON members(account_id);
`);
try { db.exec(`ALTER TABLE sessions ADD COLUMN member_id INTEGER`); } catch (e) {}
// Work a deleted account still owes the outside world: a Stripe subscription
// to cancel, photo files to remove. Kept until it is confirmed done (no
// foreign key — the account is already gone).
db.exec(`CREATE TABLE IF NOT EXISTS pending_cleanup (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,              -- 'stripe-cancel' (ref = subscription id) | 'blobs' (ref = account id)
  ref TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_try TEXT,
  last_error TEXT
)`);
// One roster, so a person is a person: what they do, how to reach them, and
// what new jobs give them. The old Default Crew list lived only in the browser;
// these columns are where it moved to.
try { db.exec(`ALTER TABLE members ADD COLUMN title TEXT NOT NULL DEFAULT ''`); } catch (e) {}
try { db.exec(`ALTER TABLE members ADD COLUMN phone TEXT NOT NULL DEFAULT ''`); } catch (e) {}
try { db.exec(`ALTER TABLE members ADD COLUMN access TEXT NOT NULL DEFAULT 'upload'`); } catch (e) {}
try { db.exec(`ALTER TABLE members ADD COLUMN group_id TEXT NOT NULL DEFAULT 'owner'`); } catch (e) {}
try { db.exec(`ALTER TABLE members ADD COLUMN name_key TEXT`); } catch (e) {}
try { db.exec(`UPDATE members SET name_key = LOWER(TRIM(name)) WHERE name_key IS NULL`); } catch (e) {}
// A person on the roster need not have an email — a crew hand may only ever be
// a name and a phone number. Only the ones with an address have to be unique,
// because only they can sign in.
try { db.exec(`DROP INDEX IF EXISTS idx_member_email`); } catch (e) {}
try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_member_email_unique
                 ON members(account_id, email) WHERE email <> ''`); } catch (e) {}

try { db.exec(`CREATE INDEX IF NOT EXISTS idx_acct_cust ON accounts(stripe_customer_id)`); } catch (e) {}
db.exec(`
  CREATE TABLE IF NOT EXISTS stripe_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

// One checkout attempt per account: the Stripe page an owner was sent to,
// what was in the basket, and whether it is still payable. Kept in the
// database rather than in memory so a restart, a second tab or a retry
// finds the page already opened instead of opening another one that could
// also be paid. params_json is the exact create request, so an attempt whose
// answer never arrived (a crash, a dropped connection) can be replayed under
// the same idempotency key and Stripe hands back the same session.
db.exec(`
  CREATE TABLE IF NOT EXISTS checkout_attempts (
    account_id  INTEGER PRIMARY KEY,
    attempt_id  TEXT NOT NULL,
    cart_key    TEXT NOT NULL,
    params_json TEXT NOT NULL,
    status      TEXT NOT NULL,      -- creating | open | complete | expired
    session_id  TEXT,
    session_url TEXT,
    expires_at  TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
`);

const now = () => new Date().toISOString();

// Read from package.json so there is exactly one place to bump it. Health
// output and the deploy runbook both quote this, and a version that disagrees
// with what is running is worse than no version at all.
const APP_VERSION = (() => {
  try { return require('./package.json').version; } catch (e) { return 'unknown'; }
})();

// ── Admin bootstrap: ensure one admin account exists ────────────────────────
// The password is never printed: server logs are kept and readable by anyone
// with access to the host's dashboard. A live server (NODE_ENV=production)
// creates no admin until ADMIN_PASSWORD is set. A development machine gets a
// random one, written to a file only this user can read.
(function ensureAdmin() {
  const admin = db.prepare(`SELECT id FROM accounts WHERE role='admin' LIMIT 1`).get();
  if (admin) return;
  const email = process.env.ADMIN_EMAIL || 'admin@buildlog.local';
  let password = process.env.ADMIN_PASSWORD || '';
  if (!password && process.env.NODE_ENV === 'production') {
    console.warn('No admin account: set ADMIN_EMAIL and ADMIN_PASSWORD, then restart.');
    return;
  }
  if (password && password.length < 12) {
    console.warn('ADMIN_PASSWORD must be at least 12 characters — no admin account created.');
    return;
  }
  const generated = !password;
  if (generated) password = crypto.randomBytes(12).toString('base64url');
  db.prepare(`INSERT INTO accounts (company,name,email,pass_hash,role,created_at) VALUES (?,?,?,?,?,?)`)
    .run('BuildLog HQ', 'Administrator', email, bcrypt.hashSync(password, 10), 'admin', now());
  if (generated) {
    const file = path.join(DATA_DIR, 'ADMIN_CREDENTIALS.txt');
    fs.writeFileSync(file, `Email:    ${email}\nPassword: ${password}\n\nDelete this file after signing in at /admin and changing the password.\n`, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (e) {}
    console.log(`Admin account ${email} created; its password is in ${file} (readable only by this user).`);
  } else {
    console.log(`Admin account ${email} created with the password from ADMIN_PASSWORD.`);
  }
})();

// ── App setup ────────────────────────────────────────────────────────────────
const app = express();
// Express 4 does not catch a rejected promise from an async handler: the
// rejection escapes, and Node ends the process for every customer. Each
// handler registered on the app is wrapped so a rejection goes to next(err)
// and becomes a 500 for that one request (see the error handler near listen).
for (const verb of ['get', 'post', 'put', 'patch', 'delete', 'use', 'all']) {
  const orig = app[verb].bind(app);
  app[verb] = (...args) => {
    // app.get('setting') with one string argument is a settings read.
    if (verb === 'get' && args.length === 1 && typeof args[0] === 'string') return orig(...args);
    return orig(...args.map(fn => (typeof fn === 'function' && fn.length < 4)
      ? function asyncSafe(req, res, next) {
          try {
            const out = fn(req, res, next);
            if (out && typeof out.catch === 'function') out.catch(next);
            return out;
          } catch (e) { return next(e); }
        }
      : fn));
  };
}

// ── Native apps (CORS) ──────────────────────────────────────────────────────
// The website is served from this server, so its requests are same-origin and
// need nothing here. The iOS and Android apps load their page from the phone
// (Capacitor serves it as capacitor://localhost on iOS and https://localhost on
// Android), so every call they make to /api is cross-origin and the WebView
// refuses the response unless we say these origins may read it. Sign-in is a
// bearer token in a header, never a cookie, so no credentials are allowed.
// CORS_ORIGINS adds more, comma-separated (e.g. a staging site).
const CORS_ORIGINS = new Set([
  'capacitor://localhost',   // iOS app
  'ionic://localhost',       // iOS app, older Capacitor/Ionic scheme
  'https://localhost',       // Android app
  'http://localhost',        // Android app with androidScheme 'http'
  ...String(process.env.CORS_ORIGINS || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean),
]);
app.use('/api', (req, res, next) => {
  // Always, not only when an Origin was sent: a photo first shown as a plain
  // <img> (no Origin) is cached for a year, and without Vary the app's later
  // crossOrigin load for stamping a download would get that cached copy, which
  // carries no CORS permission, and the stamp would silently be skipped.
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Range, X-Blob-Mime');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') return res.status(204).end();
  }
  next();
});

// ── Stripe configuration ────────────────────────────────────────────────────
// Everything comes from the environment. With no STRIPE_SECRET_KEY the server
// behaves exactly as it did before Stripe existed: plans can still be set, and
// nothing attempts to charge. That keeps self-hosted and LAN installs working.
//
//   STRIPE_SECRET_KEY        sk_live_… / sk_test_…
//   STRIPE_PUBLISHABLE_KEY   pk_live_… / pk_test_…   (sent to the browser)
//   STRIPE_WEBHOOK_SECRET    whsec_…                 (signature verification)
//   Two prices per tier, so an invoice reads the way the pricing page does:
//   the tier's service fee at quantity 1, and its per-person rate at quantity
//   (headcount − 1).
//   STRIPE_PRICE_FEE_CREW        price_…   recurring, $29/mo
//   STRIPE_PRICE_SEAT_CREW       price_…   recurring, $15/mo, quantity = people after the first
//   STRIPE_PRICE_FEE_COMPANY     price_…   recurring, $56/mo
//   STRIPE_PRICE_SEAT_COMPANY    price_…   recurring, $12/mo, quantity = people after the first
//   STRIPE_PRICE_FEE_ENTERPRISE  price_…   recurring, $128/mo
//   STRIPE_PRICE_SEAT_ENTERPRISE price_…   recurring, $9/mo,  quantity = people after the first
//   STRIPE_PRICE_STORAGE         price_…   recurring, $5/mo, quantity = 100 GB blocks
//   PUBLIC_URL                   https://app.example.com (for redirect URLs)
const STRIPE_SECRET     = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_PUB_KEY    = process.env.STRIPE_PUBLISHABLE_KEY || '';
const STRIPE_WH_SECRET  = process.env.STRIPE_WEBHOOK_SECRET || '';
const PUBLIC_URL        = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
// A pair of prices per tier — the fee and the per-person rate — so the lines
// on a Stripe invoice say exactly what the pricing page says. The server does
// the arithmetic on this side and sets the quantities; Stripe never has to
// know about tiers at all.
// The older single-price names are still read where a tier has no pair of its
// own, so a deployment mid-upgrade keeps billing rather than falling over.
const PRICE_STORAGE = process.env.STRIPE_PRICE_STORAGE || '';
// Read straight from the environment each time rather than built into a table
// up here: the tier list is declared further down with the rest of the
// pricing, and a price map that had to come after it would put the Stripe
// wiring in the middle of the business rules.
const priceIdsFor = tierId => ({
  fee:  process.env[`STRIPE_PRICE_FEE_${String(tierId).toUpperCase()}`]
        || process.env.STRIPE_PRICE_BASE || process.env.STRIPE_PRICE_SOLO || '',
  seat: process.env[`STRIPE_PRICE_SEAT_${String(tierId).toUpperCase()}`]
        || process.env.STRIPE_PRICE_SEAT || '',
});
// Every price this server might put on a subscription — what a lookup has to
// search when it is reading an existing one back, since the item on there may
// have come from a tier the account has since grown out of.
const allFeeIds  = () => TIERS.map(t => priceIdsFor(t.id).fee).filter(Boolean);
const allSeatIds = () => TIERS.map(t => priceIdsFor(t.id).seat).filter(Boolean);

let stripe = null;
if (STRIPE_SECRET) {
  try {
    // STRIPE_API_BASE points the SDK at stripe-mock or a local stub for tests.
    // Unset in production, where the SDK talks to api.stripe.com.
    const opts = {};
    if (process.env.STRIPE_API_BASE) {
      const u = new URL(process.env.STRIPE_API_BASE);
      opts.host = u.hostname;
      opts.port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
      opts.protocol = u.protocol === 'https:' ? 'https' : 'http';
    }
    // Every create below carries its own idempotency key, so a retried
    // request can never make a second customer or checkout page.
    opts.maxNetworkRetries = 2;
    stripe = require('stripe')(STRIPE_SECRET, opts);
  } catch (e) { console.error('Stripe SDK failed to load — billing disabled:', e.message); }
}
// Fully configured means: a key, a webhook secret, both prices for every tier,
// and the storage price. A tier with no prices cannot be billed, so anything short of that
// leaves billing switched off rather than half-wired.
function stripeReady() {
  return !!(stripe && STRIPE_WH_SECRET && PRICE_STORAGE
            && TIERS.every(t => priceIdsFor(t.id).fee && priceIdsFor(t.id).seat));
}
const isFeePrice  = id => !!id && allFeeIds().includes(id);
const isSeatPrice = id => !!id && allSeatIds().includes(id);
function stripeConfigProblems() {
  const missing = [];
  if (!STRIPE_SECRET) missing.push('STRIPE_SECRET_KEY');
  for (const t of TIERS) {
    const p = priceIdsFor(t.id);
    if (!p.fee) missing.push(`STRIPE_PRICE_FEE_${t.id.toUpperCase()}`);
    if (!p.seat) missing.push(`STRIPE_PRICE_SEAT_${t.id.toUpperCase()}`);
  }
  if (!PRICE_STORAGE) missing.push('STRIPE_PRICE_STORAGE');
  if (!STRIPE_WH_SECRET) missing.push('STRIPE_WEBHOOK_SECRET');
  return missing;
}

// ── Stripe webhook ──────────────────────────────────────────────────────────
// Signature verification needs the exact bytes Stripe signed, so this route is
// registered BEFORE express.json() and takes the body as a raw Buffer. Moving
// it below the JSON parser silently breaks every signature check.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !STRIPE_WH_SECRET) return res.status(503).send('Stripe not configured');
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WH_SECRET);
  } catch (e) {
    console.error('Stripe webhook signature rejected:', e.message);
    return res.status(400).send(`Webhook Error: ${e.message}`);
  }
  // Stripe retries, and can deliver the same event more than once. Recording
  // the id first makes each handler below run at most once; if the handler
  // throws, the row is removed again so Stripe's retry is not swallowed.
  try {
    db.prepare(`INSERT INTO stripe_events (id, type, created_at) VALUES (?,?,?)`)
      .run(event.id, event.type, now());
  } catch (e) {
    return res.json({ received: true, duplicate: true });
  }
  try {
    await handleStripeEvent(event);
  } catch (e) {
    db.prepare(`DELETE FROM stripe_events WHERE id=?`).run(event.id);
    console.error('Stripe webhook handler failed:', event.type, e.message);
    return res.status(500).send('Handler error');
  }
  res.json({ received: true });
});

app.use(express.json({ limit: '100mb' })); // states include base64 photos
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
// Deliberately outside auth. The people who most need the help centre are the
// ones who cannot get in — a crew member with a stale access code, an owner
// who has forgotten a password. It also has no API calls in it, so it still
// answers when everything behind it is broken.
app.get('/help', (req, res) => res.sendFile(path.join(__dirname, 'public', 'help.html')));
// An invitation link opens the app itself, which reads the token out of the
// path and shows the "set your password" form instead of the sign-in one.
app.get('/join/:token', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ── Auth helpers ─────────────────────────────────────────────────────────────
function publicUser(a) { return { id: a.id, company: a.company, name: a.name, email: a.email, role: a.role,
                                  seat: 'owner' }; }

// A member signs in to the owner's company, so the company details are the
// owner's; the name, the address and what they may do are their own.
function publicMember(owner, m) {
  return { id: owner.id, company: owner.company, name: m.name || m.email, email: m.email,
           role: 'customer', seat: m.role, memberId: m.id,
           projects: m.role === 'sub' ? safeProjects(m.projects) : null };
}
function safeProjects(json) {
  try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.map(String) : []; }
  catch (e) { return []; }
}

function createSession(accountId, scope = 'full', memberId = null) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO sessions (token, account_id, created_at, last_seen, scope, member_id)
              VALUES (?,?,?,?,?,?)`)
    .run(token, accountId, now(), now(), scope, memberId);
  return token;
}

// A session nobody has used for this long is ended.
const SESSION_IDLE_DAYS = { full: 30 };

// Ends every session belonging to one person: the owner's own sign-ins, or one
// team member's. keepToken survives, so changing a password doesn't sign you
// out of the device you did it on.
function endSessionsFor(accountId, memberId, keepToken) {
  const sql = memberId
    ? `DELETE FROM sessions WHERE member_id=? AND token<>?`
    : `DELETE FROM sessions WHERE account_id=? AND member_id IS NULL AND scope='full' AND token<>?`;
  return db.prepare(sql).run(memberId || accountId, keepToken || '').changes;
}

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!token) return res.status(401).json({ error: 'Not signed in' });
  const sess = db.prepare(`SELECT * FROM sessions WHERE token=?`).get(token);
  if (!sess) return res.status(401).json({ error: 'Session expired — sign in again' });
  const idleDays = SESSION_IDLE_DAYS[sess.scope] || SESSION_IDLE_DAYS.full;
  if (Date.now() - Date.parse(sess.last_seen) > idleDays * 86400000) {
    db.prepare(`DELETE FROM sessions WHERE token=?`).run(token);
    return res.status(401).json({ error: 'Session expired — sign in again' });
  }
  const acct = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(sess.account_id);
  if (!acct) return res.status(401).json({ error: 'Account not found' });
  db.prepare(`UPDATE sessions SET last_seen=? WHERE token=?`).run(now(), token);
  db.prepare(`UPDATE accounts SET last_seen=? WHERE id=?`).run(now(), acct.id);

  // A session may belong to the owner or to one of the account's members. The
  // account is the same either way; what differs is what they may do with it.
  let member = null;
  if (sess.member_id) {
    member = db.prepare(`SELECT * FROM members WHERE id=? AND account_id=?`).get(sess.member_id, acct.id);
    if (!member || member.disabled) {
      db.prepare(`DELETE FROM sessions WHERE token=?`).run(token);
      return res.status(401).json({ error: 'That sign-in has been turned off — ask the account owner' });
    }
    db.prepare(`UPDATE members SET last_seen=? WHERE id=?`).run(now(), member.id);
  }
  req.account = acct;
  req.member = member;
  req.role = member ? member.role : 'owner';
  req.token = token;
  req.scope = sess.scope || 'full';
  next();
}

// Billing, the team list, the plan, deleting the account: the person paying.
function ownerOnly(req, res, next) {
  if (req.role !== 'owner') {
    return res.status(403).json({ error: 'Only the account owner can do that' });
  }
  next();
}

// Anything that writes to the account's work. Sub accounts are readers.
function canWrite(req, res, next) {
  if (req.role === 'sub') {
    return res.status(403).json({ error: 'This sign-in can view photos but not change anything' });
  }
  next();
}

// ── Media tokens ────────────────────────────────────────────────────────────
// A <video> element fetches its own source and cannot be given an Authorization
// header, so streaming a clip needs a credential the URL can carry. The session
// token must never be that credential: URLs end up in server logs, proxy logs
// and Referer headers. These are separate, short-lived, read-only, and good for
// one account's blobs and nothing else — the worst a leaked one buys is a few
// minutes of access to files the holder was already being shown.
const MEDIA_TOKEN_TTL_MS = 10 * 60 * 1000;
const mediaTokens = new Map();   // token -> { accountId, memberId, expires }

// memberId travels with the token so a sub account's video links are held to
// the same projects its own sign-in is.
function issueMediaToken(accountId, memberId) {
  // Opportunistic sweep; this map only ever holds a few minutes of tokens.
  const t = Date.now();
  for (const [k, v] of mediaTokens) if (v.expires <= t) mediaTokens.delete(k);
  const token = crypto.randomBytes(24).toString('base64url');
  mediaTokens.set(token, { accountId, memberId: memberId || null, expires: t + MEDIA_TOKEN_TTL_MS });
  return { token, expiresIn: Math.floor(MEDIA_TOKEN_TTL_MS / 1000) };
}

function mediaTokenAccount(token) {
  const rec = mediaTokens.get(String(token || ''));
  if (!rec) return null;
  if (rec.expires <= Date.now()) { mediaTokens.delete(token); return null; }
  const account = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(rec.accountId);
  if (!account) return null;
  let member = null;
  if (rec.memberId) {
    member = db.prepare(`SELECT * FROM members WHERE id=? AND account_id=? AND disabled=0`).get(rec.memberId, account.id);
    if (!member) return null;          // removed or turned off since the token was issued
  }
  return { account, member };
}

// Bearer token as usual, or a media token in the query string. Only mounted on
// the blob GET, and it grants nothing but reading that account's own blobs.
function authOrMediaToken(req, res, next) {
  const mt = req.query && req.query.mt;
  if (mt) {
    const hit = mediaTokenAccount(mt);
    if (!hit) return res.status(401).json({ error: 'Link expired' });
    req.account = hit.account;
    req.member = hit.member;
    req.role = hit.member ? hit.member.role : 'owner';
    req.scope = 'media';
    return next();
  }
  return auth(req, res, next);
}

// Only full sessions may reach the app and admin APIs.
function fullOnly(req, res, next) {
  if (req.scope !== 'full') return res.status(403).json({ error: 'This session does not have full access' });
  next();
}

// The admin company's own owner sign-in, and nothing else. Checking only the
// company's role let anyone added to that company's team inherit cross-customer
// administration (password resets, account deletion).
function adminOnly(req, res, next) {
  if (req.account.role !== 'admin' || req.member || req.scope !== 'full') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

// ── Snapshot helpers (this is the recovery system) ──────────────────────────
const SNAPSHOT_MIN_INTERVAL_MS = 10 * 60 * 1000; // auto-snapshot at most every 10 min
const SNAPSHOT_KEEP = 100;                        // most recent per account

function takeSnapshot(accountId, data, reason) {
  db.prepare(`INSERT INTO snapshots (account_id, data, reason, created_at) VALUES (?,?,?,?)`)
    .run(accountId, data, reason, now());
  // prune old ones beyond the cap
  db.prepare(`
    DELETE FROM snapshots WHERE account_id=? AND id NOT IN
      (SELECT id FROM snapshots WHERE account_id=? ORDER BY created_at DESC LIMIT ?)
  `).run(accountId, accountId, SNAPSHOT_KEEP);
}

function maybeAutoSnapshot(accountId, data) {
  const last = db.prepare(`SELECT created_at FROM snapshots WHERE account_id=? ORDER BY created_at DESC LIMIT 1`).get(accountId);
  if (!last || (Date.now() - Date.parse(last.created_at)) > SNAPSHOT_MIN_INTERVAL_MS) {
    takeSnapshot(accountId, data, 'auto');
  }
}

// ── Public API ───────────────────────────────────────────────────────────────
// Request fields that must be text. A JSON body can carry an object or a
// number where a password should be; String() would turn {} into a
// fifteen-character "password", and bcrypt throws on anything else.
const textOnly = v => (typeof v === 'string' ? v : '');
app.get('/api/ping', (req, res) => res.json({ ok: true, app: 'buildlog-server' }));

app.post('/api/signup', async (req, res) => {
  const { company, name, email, password } = req.body || {};
  // Anything other than text (an object, a number, an array) is refused here:
  // bcrypt throws on non-strings, and a throw from an async route used to
  // take the whole process down.
  if (typeof name !== 'string' || !name.trim() || typeof email !== 'string' || !email.trim()
      || typeof password !== 'string' || !password
      || (company != null && typeof company !== 'string')) {
    return res.status(400).json({ error: 'Name, email, and password must be text; company must be text when supplied' });
  }
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  // bcrypt only reads the first 72 bytes; refusing longer input means a
  // password never silently matches a different, longer one.
  if (Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ error: 'Password must be at most 72 bytes' });
  if (!/^[^\s@]+@[^\s@]+$/.test(email.trim()) || email.trim().length > 254) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }
  const emailNorm = email.trim().toLowerCase();
  const nameClean = name.trim().slice(0, 120);
  const companyClean = typeof company === 'string' ? company.trim().slice(0, 120) : '';
  if (db.prepare(`SELECT id FROM accounts WHERE email=?`).get(emailNorm)) {
    return res.status(409).json({ error: 'An account with that email already exists' });
  }

  // Someone an owner has already put on their team. Making them a company of
  // their own would strand them outside the projects they were given, so they
  // join that team instead — but only through the invitation link, emailed to
  // the address itself. Sign-up proves nothing about who owns an address, and
  // granting access on a matching email alone would let anyone who guessed
  // it in first. Nothing is created here and no token is returned.
  const onTeam = db.prepare(`SELECT * FROM members WHERE email=? AND disabled=0 ORDER BY id`).all(emailNorm);
  if (onTeam.some(m => m.pass_hash)) {
    return res.status(409).json({ error: 'You already have a sign-in on a team with that email — use Sign In instead' });
  }
  const pending = onTeam[0];
  if (pending) {
    const owner = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(pending.account_id);
    if (owner) {
      let token = pending.invite_token;
      // One email a minute at most, however often the form is sent.
      const recent = pending.invited_at && (Date.now() - Date.parse(pending.invited_at)) < 60000;
      if (!token) {
        token = crypto.randomBytes(24).toString('base64url');
        db.prepare(`UPDATE members SET invite_token=?, invited_at=? WHERE id=?`).run(token, now(), pending.id);
      } else if (!recent) {
        db.prepare(`UPDATE members SET invited_at=? WHERE id=?`).run(now(), pending.id);
      }
      const emailed = (token !== pending.invite_token || !recent)
        ? await sendJoinEmail(emailNorm, pending.name || nameClean, `${PUBLIC_URL}/join/${token}`,
                              owner.company, pending.role)
        : (getMailer(), mailState.ready);   // sent under a minute ago, if mail is working
      console.log(`Sign-up by invited ${emailNorm} → join link for account ${owner.id}${emailed ? ' emailed' : ' (no email set up)'}`);
      return res.json({ invited: true, emailed });
    }
  }

  // TRIAL_DAYS=0 means no trial at all, which has to read as "no trial end
  // date", not "the trial ended a millisecond ago".
  const trialEnds = TRIAL_DAYS > 0
    ? new Date(Date.now() + TRIAL_DAYS * 86400000).toISOString() : null;
  // billed_people = 1 from the start: the owner is the baseline, so the very
  // first person added is announced as "1 person joined" rather than being
  // quietly folded into a baseline taken after they arrived.
  // Hashed off the event loop, and checked again afterwards: two sign-ups for
  // the same address racing each other must not both get an account.
  const passHash = await bcrypt.hash(password, 10);
  if (db.prepare(`SELECT id FROM accounts WHERE email=?`).get(emailNorm)) {
    return res.status(409).json({ error: 'An account with that email already exists' });
  }
  const info = db.prepare(`INSERT INTO accounts (company,name,email,pass_hash,role,created_at,trial_ends,billed_people) VALUES (?,?,?,?,?,?,?,1)`)
    .run(companyClean || nameClean + "'s Company", nameClean, emailNorm, passHash, 'customer', now(), trialEnds);
  const acct = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(info.lastInsertRowid);
  res.json({ token: createSession(acct.id), user: publicUser(acct) });
});

app.post('/api/login', (req, res) => {
  const { email } = req.body || {};
  const password = textOnly((req.body || {}).password);
  const mail = textOnly(email).trim().toLowerCase();
  const wrong = () => res.status(401).json({ error: 'Invalid email or password' });

  const acct = db.prepare(`SELECT * FROM accounts WHERE email=?`).get(mail);
  if (acct) {
    if (!password || !bcrypt.compareSync(password, acct.pass_hash)) return wrong();
    return res.json({ token: createSession(acct.id), user: publicUser(acct) });
  }

  // Not an owner — try the member logins. Same form, same errors: which kind
  // of login an address is must not be something you can probe for.
  const m = db.prepare(`SELECT * FROM members WHERE email=? AND disabled=0`).get(mail);
  if (!m || !m.pass_hash || !password || !bcrypt.compareSync(password, m.pass_hash)) return wrong();
  const owner = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(m.account_id);
  if (!owner) return wrong();
  db.prepare(`UPDATE members SET last_seen=? WHERE id=?`).run(now(), m.id);
  res.json({ token: createSession(owner.id, 'full', m.id), user: publicMember(owner, m) });
});

app.post('/api/logout', auth, fullOnly, (req, res) => {
  db.prepare(`DELETE FROM sessions WHERE token=?`).run(req.token);
  res.json({ ok: true });
});

// "Sign out of all sessions": every device this person is signed in on.
app.post('/api/logout-all', auth, fullOnly, (req, res) => {
  const ended = endSessionsFor(req.account.id, req.member && req.member.id, null);
  res.json({ ok: true, ended });
});

app.get('/api/me', auth, (req, res) => res.json({
  user: req.member ? publicMember(req.account, req.member) : publicUser(req.account),
}));

app.post('/api/change-password', auth, fullOnly, (req, res) => {
  const currentPassword = textOnly((req.body || {}).currentPassword);
  const newPassword = textOnly((req.body || {}).newPassword);
  // Members change their own password, not the owner's.
  const hash = req.member ? req.member.pass_hash : req.account.pass_hash;
  if (!hash || !currentPassword || !bcrypt.compareSync(currentPassword, hash)) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
  if (Buffer.byteLength(newPassword, 'utf8') > 72) return res.status(400).json({ error: 'New password must be at most 72 bytes' });
  const next = bcrypt.hashSync(newPassword, 10);
  if (req.member) db.prepare(`UPDATE members SET pass_hash=? WHERE id=?`).run(next, req.member.id);
  else db.prepare(`UPDATE accounts SET pass_hash=? WHERE id=?`).run(next, req.account.id);
  // Whoever knew the old password is signed out everywhere but here.
  const ended = endSessionsFor(req.account.id, req.member && req.member.id, req.token);
  res.json({ ok: true, signedOutElsewhere: ended });
});

// ── Team: the people who can sign in ─────────────────────────────────────────
// There is no mail server here, so an invitation is a link the owner passes on
// however they already talk to their people. The token is the credential, so
// it is long, single-purpose and spent the moment a password is set.
const MEMBER_ROLES = ['member', 'sub'];

const ACCESS_LEVELS = ['upload', 'view', 'none'];

function memberRow(m) {
  return {
    id: m.id, email: m.email, name: m.name, role: m.role,
    title: m.title || '', phone: m.phone || '',
    access: ACCESS_LEVELS.includes(m.access) ? m.access : 'upload',
    group: m.group_id || 'owner',
    nameKey: m.name_key || String(m.name || '').toLowerCase().trim(),
    // A roster entry with no invitation out is just a person on the list. One
    // with an invitation is waiting; one with a password signs in.
    invited: !!m.invite_token || !!m.pass_hash,
    pending: !m.pass_hash,
    disabled: !!m.disabled,
    projects: m.role === 'sub' ? safeProjects(m.projects) : null,
    invitedAt: m.invited_at, acceptedAt: m.accepted_at, lastSeen: m.last_seen,
    inviteToken: m.pass_hash ? null : m.invite_token,
  };
}

// What the team window draws: the owner and everyone on the roster.
function rosterOf(a) {
  const members = db.prepare(`SELECT * FROM members WHERE account_id=? ORDER BY role, created_at`)
    .all(a.id).map(memberRow);
  return {
    owner: { name: a.name, email: a.email, title: 'Owner', phone: '' },
    members,
  };
}

app.get('/api/members', auth, fullOnly, ownerOnly, (req, res) => {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  const r = rosterOf(a);
  res.json({ ...r, seats: seatState(a) });
});

app.post('/api/members', auth, fullOnly, ownerOnly, async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  const role = MEMBER_ROLES.includes(b.role) ? b.role : 'member';
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);

  // A name is enough to be on the roster. An address is what turns a person
  // into a sign-in, so it is only required when there is one.
  if (email) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }
    if (email === a.email) return res.status(409).json({ error: 'That is the owner\'s own address' });
    if (db.prepare(`SELECT id FROM members WHERE account_id=? AND email=?`).get(a.id, email)) {
      return res.status(409).json({ error: 'Someone with that address is already on the team' });
    }
  } else if (!String(b.name || '').trim()) {
    return res.status(400).json({ error: 'A name or an email address is needed' });
  }

  if (role === 'sub' && seatsUsed(a.id) < SUBS_FROM) {
    return res.status(409).json({
      error: `Sub accounts come in at ${SUBS_FROM} people. Below that you can still send subs a per-project upload link, which needs no account at all.`,
      needsPeople: SUBS_FROM });
  }
  // No seat gate. There is no cap to hit, so there is nothing to refuse —
  // the person is added and the next invoice reflects it.

  // Writing someone down and giving them a sign-in are two different acts. The
  // roster takes the person; the invitation is sent only when asked for.
  const wantsLogin = b.invite !== false && !!email;   // no address, no sign-in
  const token = wantsLogin ? crypto.randomBytes(24).toString('base64url') : null;
  const name = String(b.name || '').slice(0, 80);
  const info = db.prepare(`INSERT INTO members
      (account_id, email, name, name_key, title, phone, access, group_id, role, projects,
       invite_token, invited_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(a.id, email, name, name.toLowerCase().trim(),
         String(b.title || '').slice(0, 60), String(b.phone || '').slice(0, 30),
         ACCESS_LEVELS.includes(b.access) ? b.access : 'upload',
         String(b.group || 'owner').slice(0, 40), role,
         JSON.stringify(Array.isArray(b.projects) ? b.projects.map(String).slice(0, 500) : []),
         token, wantsLogin ? now() : null, now());
  const m = db.prepare(`SELECT * FROM members WHERE id=?`).get(info.lastInsertRowid);
  const joinUrl = token ? `${PUBLIC_URL}/join/${token}` : null;
  const emailed = token ? await sendJoinEmail(email, m.name, joinUrl, a.company, role) : false;
  console.log(`Account ${a.id} added ${email}${token ? ` with a sign-in${emailed ? ' (emailed)' : ''}` : ' (roster only)'}`);
  syncSeats(a.id);
  res.json({ ok: true, member: memberRow(m), seats: seatState(a), joinUrl, emailed });
});

app.patch('/api/members/:id', auth, fullOnly, ownerOnly, (req, res) => {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  const m = db.prepare(`SELECT * FROM members WHERE id=? AND account_id=?`).get(req.params.id, a.id);
  if (!m) return res.status(404).json({ error: 'No such person on this team' });
  const b = req.body || {};

  if (b.role !== undefined && b.role !== m.role) {
    if (!MEMBER_ROLES.includes(b.role)) return res.status(400).json({ error: 'Unknown role' });
    if (b.role === 'sub' && a.plan !== 'enterprise') {
      return res.status(409).json({ error: 'Sub accounts are an Enterprise feature', needsPlan: 'enterprise' });
    }
    if (b.role === 'member' && !m.disabled) {
      const seats = seatState(a);
      if (!seats.unlimited && seats.left < 1) {
        return res.status(409).json({ error: 'That would need a seat you do not have', seats, needsSeat: true });
      }
    }
    db.prepare(`UPDATE members SET role=? WHERE id=?`).run(b.role, m.id);
  }
  // Turning someone back on takes a seat, so it is checked like a new invite.
  if (b.disabled !== undefined) {
    const off = !!b.disabled;
    if (!off && m.disabled && (b.role || m.role) === 'member') {
      const seats = seatState(a);
      if (!seats.unlimited && seats.left < 1) {
        return res.status(409).json({ error: 'Free up a seat first, or add one', seats, needsSeat: true });
      }
    }
    db.prepare(`UPDATE members SET disabled=? WHERE id=?`).run(off ? 1 : 0, m.id);
    if (off) db.prepare(`DELETE FROM sessions WHERE member_id=?`).run(m.id);
  }
  if (b.name !== undefined) {
    const nm = String(b.name).slice(0, 80);
    db.prepare(`UPDATE members SET name=?, name_key=? WHERE id=?`)
      .run(nm, nm.toLowerCase().trim(), m.id);
  }
  if (b.title !== undefined) {
    db.prepare(`UPDATE members SET title=? WHERE id=?`).run(String(b.title).slice(0, 60), m.id);
  }
  if (b.phone !== undefined) {
    db.prepare(`UPDATE members SET phone=? WHERE id=?`).run(String(b.phone).slice(0, 30), m.id);
  }
  if (b.email !== undefined) {
    const mail = String(b.email).trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }
    const clash = db.prepare(`SELECT id FROM members WHERE account_id=? AND email=? AND id<>?`)
      .get(a.id, mail, m.id);
    if (clash || mail === a.email) {
      return res.status(409).json({ error: 'Somebody on this team already uses that address' });
    }
    db.prepare(`UPDATE members SET email=? WHERE id=?`).run(mail, m.id);
  }
  if (b.access !== undefined && ACCESS_LEVELS.includes(b.access)) {
    db.prepare(`UPDATE members SET access=? WHERE id=?`).run(b.access, m.id);
  }
  if (b.group !== undefined) {
    db.prepare(`UPDATE members SET group_id=? WHERE id=?`).run(String(b.group).slice(0, 40), m.id);
  }
  if (b.projects !== undefined) {
    db.prepare(`UPDATE members SET projects=? WHERE id=?`)
      .run(JSON.stringify(Array.isArray(b.projects) ? b.projects.map(String).slice(0, 500) : []), m.id);
  }
  const after = db.prepare(`SELECT * FROM members WHERE id=?`).get(m.id);
  if (after.role !== m.role || after.disabled !== m.disabled) syncSeats(a.id);
  res.json({ ok: true, member: memberRow(after), seats: seatState(a) });
});

app.delete('/api/members/:id', auth, fullOnly, ownerOnly, (req, res) => {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  const m = db.prepare(`SELECT * FROM members WHERE id=? AND account_id=?`).get(req.params.id, a.id);
  if (!m) return res.status(404).json({ error: 'No such person on this team' });
  db.prepare(`DELETE FROM sessions WHERE member_id=?`).run(m.id);
  db.prepare(`DELETE FROM members WHERE id=?`).run(m.id);
  syncSeats(a.id);
  res.json({ ok: true, seats: seatState(a) });
});

// A fresh link, for an invitation that went stale or to the wrong address.
app.post('/api/members/:id/invite', auth, fullOnly, ownerOnly, async (req, res) => {
  const m = db.prepare(`SELECT * FROM members WHERE id=? AND account_id=?`).get(req.params.id, req.account.id);
  if (!m) return res.status(404).json({ error: 'No such person on this team' });
  if (!m.email) return res.status(409).json({ error: 'Add an email address first — that is what they sign in with' });
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare(`UPDATE members SET invite_token=?, invited_at=?, pass_hash=NULL WHERE id=?`)
    .run(token, now(), m.id);
  db.prepare(`DELETE FROM sessions WHERE member_id=?`).run(m.id);
  const joinUrl = `${PUBLIC_URL}/join/${token}`;
  const emailed = await sendJoinEmail(m.email, m.name, joinUrl, req.account.company, m.role);
  res.json({ ok: true, joinUrl, inviteToken: token, emailed });
});

// ── Accepting an invitation ──────────────────────────────────────────────────
function memberByInvite(token) {
  if (!token) return null;
  const m = db.prepare(`SELECT * FROM members WHERE invite_token=? AND disabled=0`).get(token);
  return m && !m.pass_hash ? m : null;
}

app.get('/api/join/:token', (req, res) => {
  const m = memberByInvite(req.params.token);
  if (!m) return res.status(404).json({ error: 'That invitation has been used or withdrawn' });
  const a = db.prepare(`SELECT company FROM accounts WHERE id=?`).get(m.account_id);
  res.json({ company: a ? a.company : '', email: m.email, name: m.name, role: m.role });
});

app.post('/api/join/:token', (req, res) => {
  const m = memberByInvite(req.params.token);
  if (!m) return res.status(404).json({ error: 'That invitation has been used or withdrawn' });
  const password = textOnly((req.body || {}).password);
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ error: 'Password must be at most 72 bytes' });

  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(m.account_id);
  // The seat could have been spent between the invitation and this moment.
  if (m.role === 'member') {
    const seats = seatState(a);
    if (!seats.unlimited && seats.left < 1) {
      return res.status(409).json({ error: 'This account has no seat free — ask the owner to add one' });
    }
  }
  db.prepare(`UPDATE members SET pass_hash=?, accepted_at=?, invite_token=NULL, name=COALESCE(NULLIF(?,''), name)
               WHERE id=?`)
    .run(bcrypt.hashSync(password, 10), now(), String((req.body || {}).name || '').slice(0, 80), m.id);
  const after = db.prepare(`SELECT * FROM members WHERE id=?`).get(m.id);
  res.json({ token: createSession(a.id, 'full', m.id), user: publicMember(a, after) });
});

// ── Data sync ────────────────────────────────────────────────────────────────
// What a sub account is allowed to see: the projects it was given, and nothing
// else from the account. The filter happens here rather than in the app,
// because a filter that runs in the browser is not a permission.
function stateForSub(state, member) {
  const allowed = new Set(safeProjects(member.projects));
  const projects = (state && Array.isArray(state.projects) ? state.projects : [])
    .filter(p => allowed.has(String(p.id)));
  return {
    projects,
    projectFolders: [],
    libColumns: state.libColumns || undefined,
    libStatuses: state.libStatuses || undefined,
    libDocCats: state.libDocCats || undefined,
    trash: { photos: [], projects: [], phases: [] },
    globalContacts: [],
    reportTemplates: [],
    reportClauses: [],
  };
}

// Every stored file a set of projects refers to: any *blobId field (photos,
// videos, documents) and photos placed in saved report pages (data-blob="…").
function blobIdsInProjects(projects) {
  const ids = new Set();
  const walk = v => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (/blobid$/i.test(k) && typeof x === 'string') ids.add(x); else walk(x);
      }
      return;
    }
    if (typeof v === 'string' && v.includes('data-blob="')) {
      v.replace(/data-blob="([A-Za-z0-9_-]+)"/g, (m, id) => { ids.add(id); return m; });
    }
  };
  walk(projects);
  return ids;
}

// The files a sub account may read: only those in the projects it was given.
// The project list was already filtered (stateForSub); the files have to be
// too, or any file id — guessable from a shared report — opened anything.
function subBlobIds(accountId, member) {
  const row = db.prepare(`SELECT data FROM states WHERE account_id=?`).get(accountId);
  const state = row ? JSON.parse(row.data) : {};
  return blobIdsInProjects(stateForSub(state || {}, member).projects);
}

// ── What an ordinary team member may see and change ─────────────────────────
// The owner sets, per job and per phase, whether each person on the team gets
// Upload, View or None. That has to be enforced here: a setting the app alone
// honours is not a permission. The rules mirror the app's own canView /
// canUpload so the screen and the server agree:
//   · a member is on a job when its people list (p.members) has them, by their
//     roster id ('srv' + member id) or by email address;
//   · their level on a phase is phaseAccess[that id]; if never set, it is the
//     person's own level (the job entry's `access`, else the roster's "New
//     jobs" level for them), and only failing both the group's default —
//     so a Field hand set to None or View is never lifted to the Field
//     group's Upload;
//   · not on the job at all means None on every phase.
// The same rules apply inside the recycle bin: a deleted job, a deleted phase
// and a deleted photo are each only as visible as they were before deletion.
// The owner (and admin) always has everything; subs keep stateForSub.
const ACCESS_RANK = { none: 0, view: 1, upload: 2 };
const GROUP_DEFAULT_ACCESS = { owner: 'upload', consultant: 'upload', gc: 'view' };
const validLevel = l => ACCESS_RANK[l] !== undefined;

function memberEntries(p, member) {
  const mid = 'srv' + member.id;
  const email = String(member.email || '').trim().toLowerCase();
  const keys = new Map();   // entry id -> { gid, access }
  const groups = p && p.members && typeof p.members === 'object' ? p.members : {};
  for (const [gid, list] of Object.entries(groups)) {
    (Array.isArray(list) ? list : []).forEach(m => {
      if (!m || m.id == null) return;
      const mine = String(m.id) === mid || (email && String(m.email || '').trim().toLowerCase() === email);
      if (mine) keys.set(String(m.id), { gid, access: m.access });
    });
  }
  return keys;
}

function groupDefaultAccess(p, gid) {
  const g = (Array.isArray(p && p.accessGroups) ? p.accessGroups : []).find(x => x && x.id === gid);
  if (g && validLevel(g.defaultAccess)) return g.defaultAccess;
  return GROUP_DEFAULT_ACCESS[gid] || 'view';
}

// One phase's level for a member, given the job's people list.
function phaseLevel(p, ph, member, keys) {
  keys = keys || memberEntries(p, member);
  let best = 'none';
  for (const [k, e] of keys) {
    let lvl = ph && ph.phaseAccess ? ph.phaseAccess[k] : undefined;
    if (!validLevel(lvl)) lvl = validLevel(e.access) ? e.access
                            : validLevel(member.access) ? member.access
                            : groupDefaultAccess(p, e.gid);
    if (ACCESS_RANK[lvl] > ACCESS_RANK[best]) best = lvl;
  }
  return best;
}

// { listed, phases: { [phaseId]: level }, visible, anyUpload, allUpload }
function memberProjectAccess(p, member) {
  const keys = memberEntries(p, member);
  const phases = {};
  let anyView = false, anyUpload = false, allUpload = true;
  (Array.isArray(p && p.phases) ? p.phases : []).forEach(ph => {
    const best = phaseLevel(p, ph, member, keys);
    phases[String(ph && ph.id)] = best;
    if (best !== 'none') anyView = true;
    if (best === 'upload') anyUpload = true; else allUpload = false;
  });
  const listed = keys.size > 0;
  const empty = !(Array.isArray(p && p.phases) && p.phases.length);
  return { listed, phases,
           visible: listed && (anyView || empty),
           anyUpload: listed && (anyUpload || empty),
           allUpload: listed && allUpload };
}

const isMember = req => req.role === 'member' && !!req.member;
const filteredProject = (p, acc) =>
  ({ ...p, phases: (p.phases || []).filter(ph => acc.phases[String(ph.id)] !== 'none') });

// Levels for everything the recycle bin can point at: phases of live jobs,
// phases of deleted jobs, and deleted phases (judged against their job's
// people list — live or deleted). Photo records carry projectId + phaseId.
function trashLevels(state, member) {
  const t = state.trash || {};
  const jobs = new Map();
  (Array.isArray(state.projects) ? state.projects : []).forEach(p => p && jobs.set(String(p.id), p));
  (Array.isArray(t.projects) ? t.projects : []).forEach(x => {
    if (x && x.project && x.project.id != null && !jobs.has(String(x.project.id))) jobs.set(String(x.project.id), x.project);
  });
  const level = new Map();   // 'projectId|phaseId' -> level
  const key = (pid, phid) => String(pid) + '|' + String(phid);
  jobs.forEach((p, pid) => {
    const keys = memberEntries(p, member);
    (p.phases || []).forEach(ph => ph && level.set(key(pid, ph.id), phaseLevel(p, ph, member, keys)));
  });
  (Array.isArray(t.phases) ? t.phases : []).forEach(x => {
    if (!x || !x.phase) return;
    const p = jobs.get(String(x.projectId));
    level.set(key(x.projectId, x.phase.id), p ? phaseLevel(p, x.phase, member) : 'none');
  });
  return { get: (pid, phid) => level.get(key(pid, phid)) || 'none', jobs };
}

// Per entry: what the member sees of it (null = nothing) and whether they
// control it (may restore or empty it).
function trashEntryAccess(kind, x, lv, member) {
  if (!x || typeof x !== 'object') return { view: null, control: false };
  if (kind === 'projects') {
    if (!x.project || typeof x.project !== 'object') return { view: null, control: false };
    const acc = memberProjectAccess(x.project, member);
    return { view: acc.visible ? { ...x, project: filteredProject(x.project, acc) } : null,
             control: acc.allUpload };
  }
  if (kind === 'phases') {
    const l = x.phase ? lv.get(x.projectId, x.phase.id) : 'none';
    return { view: l !== 'none' ? x : null, control: l === 'upload' };
  }
  const l = lv.get(x.projectId, x.phaseId);
  return { view: l !== 'none' ? x : null, control: l === 'upload' };
}

// The member's view of the account: the jobs they are on, without the phases
// set to None, and only the recycle-bin entries of what they can see — a
// deleted job shows only the phases they could see before it was deleted.
// Billing never leaves the server inside the document (see stripPrivate).
function stateForMember(state, member) {
  state = stripPrivate(state || {});
  const projects = [];
  (Array.isArray(state.projects) ? state.projects : []).forEach(p => {
    const acc = memberProjectAccess(p, member);
    if (acc.visible) projects.push(filteredProject(p, acc));
  });
  const lv = trashLevels(state, member);
  const t = state.trash || {};
  const trash = { photos: [], phases: [], projects: [] };
  ['photos', 'phases', 'projects'].forEach(k => {
    (Array.isArray(t[k]) ? t[k] : []).forEach(x => {
      const a = trashEntryAccess(k, x, lv, member);
      if (a.view) trash[k].push(a.view);
    });
  });
  return { ...state, projects, trash };
}

// Rebuild one job from the server's copy plus the member's edits: only Upload
// phases come from the member; View/None phases, the people list and access
// settings stay as the server has them.
function mergeMemberJob(sp, ip, acc) {
  const incPhases = new Map((Array.isArray(ip.phases) ? ip.phases : [])
    .filter(ph => ph && ph.id != null).map(ph => [String(ph.id), ph]));
  const phases = [];
  (sp.phases || []).forEach(sph => {
    const pid = String(sph.id);
    const iph = incPhases.get(pid);
    incPhases.delete(pid);
    if (acc.phases[pid] !== 'upload') { phases.push(sph); return; }
    if (!iph) return;                                        // an upload phase may be removed
    phases.push({ ...iph, phaseAccess: sph.phaseAccess });  // their own level is not theirs to raise
  });
  incPhases.forEach(iph => phases.push(iph));                // phases they added
  return { ...ip, members: sp.members, accessGroups: sp.accessGroups, phases };
}

// A member's save, made safe before the normal merge sees it. Everything the
// member cannot change is put back exactly as the server has it — jobs they
// are not on, phases they can only view or not see, each job's people and
// access settings, and the full copies inside the recycle bin — so a save
// from their (filtered) copy can neither change nor delete it.
function memberWrite(serverState, incoming, member) {
  serverState = serverState || {};
  incoming = stripPrivate(incoming || {});
  const incProjects = new Map((Array.isArray(incoming.projects) ? incoming.projects : [])
    .filter(p => p && p.id != null).map(p => [String(p.id), p]));
  const st = serverState.trash || {};
  const trashedJob = new Map();
  (Array.isArray(st.projects) ? st.projects : []).forEach(x => {
    if (x && x.project && x.project.id != null) trashedJob.set(String(x.project.id), x.project);
  });
  const out = [];
  (Array.isArray(serverState.projects) ? serverState.projects : []).forEach(sp => {
    const id = String(sp.id);
    const acc = memberProjectAccess(sp, member);
    const ip = incProjects.get(id);
    incProjects.delete(id);
    if (!acc.anyUpload) { out.push(sp); return; }           // not theirs to change
    if (!ip) { if (!acc.allUpload) out.push(sp); return; }  // deleting a job needs upload on all of it
    out.push(mergeMemberJob(sp, ip, acc));
  });
  // Jobs not live on the server: a job restored from the bin is rebuilt from
  // the bin's full copy (their copy of it was filtered); anything else is new.
  incProjects.forEach((ip, id) => {
    const base = trashedJob.get(id);
    if (!base) { out.push(ip); return; }
    const acc = memberProjectAccess(base, member);
    if (!acc.anyUpload) return;                              // not theirs to restore: stays in the bin
    out.push(mergeMemberJob(base, ip, acc));
  });
  const live = new Set(out.map(p => String(p.id)));
  const livePhase = new Set();
  out.forEach(p => (p.phases || []).forEach(ph => ph && livePhase.add(String(p.id) + '|' + String(ph.id))));

  // Recycle bin. A server entry the member cannot see, or sees but may not
  // empty, stays exactly as stored (never their filtered copy). An entry they
  // control may go (restored or emptied). New entries are taken only when
  // they record something the member really removed.
  const lv = trashLevels(serverState, member);
  const it = incoming.trash || {};
  const trash = {};
  ['photos', 'phases', 'projects'].forEach(k => {
    const inc = new Map((Array.isArray(it[k]) ? it[k] : []).filter(x => x && x.id != null).map(x => [String(x.id), x]));
    const list = [];
    (Array.isArray(st[k]) ? st[k] : []).forEach(x => {
      const id = x && x.id != null ? String(x.id) : null;
      const a = trashEntryAccess(k, x, lv, member);
      if (id) inc.delete(id);
      const restored = k === 'projects' && x && x.project && live.has(String(x.project.id));
      const kept = id && it[k] && (Array.isArray(it[k]) ? it[k] : []).some(y => y && String(y.id) === id);
      if (!a.view || kept || !(a.control || restored)) list.push(x);
    });
    inc.forEach(x => {
      if (k === 'projects') { if (x.project && !live.has(String(x.project.id))) list.push(x); return; }
      if (k === 'phases') { if (x.phase && !livePhase.has(String(x.projectId) + '|' + String(x.phase.id))) list.push(x); return; }
      list.push(x);
    });
    trash[k] = list;
  });
  return { ...incoming, projects: out, trash };
}

// Billing is the account's private record (accounts table, /api/billing for
// the owner). Older app versions saved a billing block inside the shared
// document; it is never sent back out, and never taken in from a save. What
// is already stored is left where it is — it is simply not read or returned.
function stripPrivate(doc) {
  if (!doc || typeof doc !== 'object' || !('billing' in doc)) return doc;
  const { billing, ...rest } = doc;
  return rest;
}

function readState(accountId) {
  const row = db.prepare(`SELECT data FROM states WHERE account_id=?`).get(accountId);
  try { return row ? JSON.parse(row.data) || {} : {}; } catch (e) { return {}; }
}

// Files a member may read: those in the jobs and recycle-bin entries they see.
function memberBlobIds(accountId, member) {
  const v = stateForMember(readState(accountId), member);
  const ids = blobIdsInProjects(v.projects);
  blobIdsInProjects([v.trash]).forEach(id => ids.add(id));
  return ids;
}

// The level a member has for a job (and phase, when given) in the saved state.
function memberLevel(accountId, member, projectId, phaseId) {
  const p = (readState(accountId).projects || []).find(x => String(x.id) === String(projectId));
  if (!p) return 'none';
  const acc = memberProjectAccess(p, member);
  if (phaseId != null && phaseId !== '') return acc.phases[String(phaseId)] || 'none';
  return acc.anyUpload ? 'upload' : acc.visible ? 'view' : 'none';
}

app.get('/api/state', auth, fullOnly, (req, res) => {
  const row = db.prepare(`SELECT data, updated_at FROM states WHERE account_id=?`).get(req.account.id);
  let data = row ? JSON.parse(row.data) : null;
  if (data && req.role === 'sub') data = stateForSub(data, req.member);
  else if (data && isMember(req)) data = stateForMember(data, req.member);
  else if (data) data = stripPrivate(data);   // the owner's billing comes from /api/billing
  res.json({ data, updatedAt: row ? row.updated_at : null });
});

// ── Merging two devices' state ───────────────────────────────────────
// The account used to be one document that the last writer replaced wholesale.
// With two phones in the field that silently discards whichever crew member
// saved first. Projects merge by id, phases by id, and photos union by content
// hash, because photos are only ever added to a phase.
function mergePhotos(mine, theirs) {
  const key = p => p.blobId || p.src || (p.name + '|' + (p.takenAt || p.date || ''));
  const out = [];
  const seen = new Set();
  (mine || []).concat(theirs || []).forEach(p => {
    const k = key(p);
    if (seen.has(k)) return;
    seen.add(k);
    out.push(p);
  });
  return out;
}

function mergePhases(mine, theirs) {
  const byId = new Map();
  (mine || []).forEach(ph => byId.set(ph.id, ph));
  (theirs || []).forEach(ph => {
    const cur = byId.get(ph.id);
    if (!cur) { byId.set(ph.id, ph); return; }
    const newer = (ph.updatedAt || '') > (cur.updatedAt || '') ? ph : cur;
    byId.set(ph.id, { ...cur, ...newer, photos: mergePhotos(cur.photos, ph.photos) });
  });
  return Array.from(byId.values());
}

function mergeProjects(mine, theirs) {
  const byId = new Map();
  (mine || []).forEach(p => byId.set(p.id, p));
  (theirs || []).forEach(p => {
    const cur = byId.get(p.id);
    if (!cur) { byId.set(p.id, p); return; }
    // field edits to the same project: the later save wins for scalar fields
    const newer = (p.updatedAt || '') >= (cur.updatedAt || '') ? p : cur;
    byId.set(p.id, {
      ...cur, ...newer,
      phases: mergePhases(cur.phases, p.phases),
      documents: mergePhotos(cur.documents, p.documents),
    });
  });
  return Array.from(byId.values());
}

function mergeState(server, incoming) {
  if (!server) return incoming;
  const out = { ...server, ...incoming };
  out.projects = mergeProjects(server.projects, incoming.projects);
  // Lists of the company's own settings: both sides' entries survive a
  // conflict (matched by id), rather than the last device to save winning.
  ['reportTemplates', 'reportClauses', 'projectFolders', 'globalContacts'].forEach(k => {
    if (!Array.isArray(server[k]) || !Array.isArray(incoming[k])) return;
    const seen = new Set(), list = [];
    incoming[k].concat(server[k]).forEach(x => {
      const id = (x && (x.id || x.email || x.name)) || JSON.stringify(x).slice(0, 80);
      if (seen.has(id)) return;
      seen.add(id); list.push(x);
    });
    out[k] = list;
  });
  if (server.trash || incoming.trash) {
    out.trash = {};
    ['photos', 'phases', 'projects'].forEach(k => {
      const a = (server.trash || {})[k] || [], b = (incoming.trash || {})[k] || [];
      const seen = new Set(); out.trash[k] = [];
      a.concat(b).forEach(x => {
        const id = x.id || JSON.stringify(x).slice(0, 80);
        if (seen.has(id)) return;
        seen.add(id); out.trash[k].push(x);
      });
    });
  }
  return out;
}

app.put('/api/state', auth, fullOnly, canWrite, (req, res) => {
  // A billing block in a save (older app versions sent one) is never taken in;
  // the billing record is the accounts table.
  const incoming = stripPrivate(req.body || {});
  // A client that has been offline sends merge:true so its save is folded into
  // whatever other devices have written in the meantime.
  if (incoming && incoming.__merge) {
    // __base is the updatedAt of the copy this device last saw. When it is still
    // the server's current version nobody else has saved since, so the device's
    // copy of each field it sends IS the truth and is taken as-is: that is what
    // lets a deletion, a restore from trash or an emptied trash reach other
    // devices (a union merge can only ever add). Fields it does not send are
    // kept. Only when another device has saved in between is the union merge
    // used, so neither side's additions are lost.
    const base = incoming.__base;
    delete incoming.__merge;
    delete incoming.__base;
    const row = db.prepare(`SELECT data, updated_at FROM states WHERE account_id=?`).get(req.account.id);
    let serverState = null;
    try { serverState = row ? JSON.parse(row.data) : null; } catch (e) {}
    const fastForward = !!(row && base && base === row.updated_at);
    const safe = isMember(req) ? memberWrite(serverState, incoming, req.member) : incoming;
    const mergedObj = fastForward ? { ...serverState, ...safe } : mergeState(serverState, safe);
    const merged = JSON.stringify(mergedObj);
    const savedAt = now();
    if (row) {
      db.prepare(`UPDATE states SET data=?, updated_at=? WHERE account_id=?`).run(merged, savedAt, req.account.id);
    } else {
      db.prepare(`INSERT INTO states (account_id, data, updated_at) VALUES (?,?,?)`).run(req.account.id, merged, savedAt);
    }
    maybeAutoSnapshot(req.account.id, merged);
    // The merged document goes back only when it differs from what was sent,
    // so the device can take in the other side's changes.
    // A member is sent their own view back, never the whole account. Anything
    // the server held back from their save also counts as "differs".
    if (isMember(req)) {
      const view = stateForMember(mergedObj, req.member);
      const same = fastForward && JSON.stringify(view.projects) === JSON.stringify(incoming.projects || []);
      return same ? res.json({ ok: true, savedAt, merged: false })
                  : res.json({ ok: true, savedAt, merged: true, state: view });
    }
    return fastForward
      ? res.json({ ok: true, savedAt, merged: false })
      : res.json({ ok: true, savedAt, merged: true, state: stripPrivate(mergedObj) });
  }

  // A member's whole-document save is still only ever applied to what they
  // may change.
  const stored = readState(req.account.id);
  const safe = isMember(req) ? memberWrite(stored, incoming, req.member) : incoming;
  // A billing block an older app version left in the stored document is kept
  // where it is (never read or sent back out), not wiped by a whole save.
  if (stored && stored.billing !== undefined) safe.billing = stored.billing;
  const data = JSON.stringify(safe);
  const exists = db.prepare(`SELECT account_id FROM states WHERE account_id=?`).get(req.account.id);
  if (exists) {
    db.prepare(`UPDATE states SET data=?, updated_at=? WHERE account_id=?`).run(data, now(), req.account.id);
  } else {
    db.prepare(`INSERT INTO states (account_id, data, updated_at) VALUES (?,?,?)`).run(req.account.id, data, now());
  }
  maybeAutoSnapshot(req.account.id, data);
  res.json({ ok: true, savedAt: now() });
});


// ── Billing ──────────────────────────────────────────────────────────────────
// Stores plan choice, trial end, and a SAFE card summary (brand/last4/expiry —
// never the full number or CVC, which the app never transmits). Actual
// charging is where a processor like Stripe plugs in.
// ── Pricing: a base charge plus graduated seats ───────────────────────────
// A tier is a monthly service fee plus a rate for every person after the
// first. The higher tier charges more to stand still and less per person, and
// that discount is the entire reason to be on it.
//
// Nobody chooses a tier. An account is always on whichever one is cheapest at
// its headcount, so the bill is the lower envelope of the three lines — which
// makes the two properties that matter true by construction: at the crossover
// the two tiers cost the same to the dollar, so growing into one can never
// make the bill jump; and the price per head falls the whole way up.
//
// The fees are not arbitrary. $56 is the fee that makes Company cost exactly
// what Crew costs at ten people, and $128 does the same for Enterprise at
// twenty-five — which is why the crossovers land on 11 and 26, the headcounts
// the rest of the server already uses.
//
// This table is the single source of truth for what anything costs. The app
// reads it from /api/billing rather than carrying its own copy, so a
// deployment can never end up arguing with its own invoices.
const TIERS = [
  { id: 'crew',       name: 'Crew',       fee: 29,  rate: 15, videoGB: 250 },
  { id: 'company',    name: 'Company',    fee: 56,  rate: 12, videoGB: 1024 },
  { id: 'enterprise', name: 'Enterprise', fee: 128, rate: 9,  videoGB: 4096 },
];
const PRICING = { baseSeats: 1, tiers: TIERS };

const tierCost = (t, people) =>
  t.fee + t.rate * Math.max(0, people - PRICING.baseSeats);

function priceFor(people) {
  const n = Math.max(1, Math.round(people || 1));
  const costs = TIERS.map(t => tierCost(t, n));
  const total = Math.min(...costs);
  const i = costs.indexOf(total);
  const tier = TIERS[i];
  const extra = Math.max(0, n - PRICING.baseSeats);
  const below = i > 0 ? { tier: TIERS[i - 1], usd: costs[i - 1] } : null;
  const above = i < TIERS.length - 1 ? { tier: TIERS[i + 1], usd: costs[i + 1] } : null;
  return {
    people: n, tier, tierIndex: i, fee: tier.fee, rate: tier.rate,
    seats: tier.rate * extra, total, billedSeats: extra,
    below, above, saving: below ? below.usd - total : 0,
    base: tier.fee,
    lines: extra > 0
      ? [{ from: PRICING.baseSeats + 1, to: n, n: extra, rate: tier.rate, usd: tier.rate * extra }]
      : [],
  };
}
// At a crossover this is less than the current tier's rate, because the next
// person is what moves the account onto the cheaper tier.
const nextSeatPrice = people => priceFor((people || 1) + 1).total - priceFor(people || 1).total;

// Where each tier starts paying off, worked out from the fees rather than
// written down, so changing a fee cannot leave a stale number anywhere.
const TIER_STARTS = (() => {
  const starts = [1];
  for (let i = 1; i < TIERS.length; i++) {
    let at = Infinity;
    for (let h = 2; h <= 2000; h++) {
      if (tierCost(TIERS[i], h) < tierCost(TIERS[i - 1], h)) { at = h; break; }
    }
    starts.push(at);
  }
  return starts;
})();
const tierRange = i => ({ from: TIER_STARTS[i],
                          to: i + 1 < TIER_STARTS.length ? TIER_STARTS[i + 1] - 1 : Infinity });

// `bandOf` keeps its name because it is what the rest of the server calls
// this: the tier an account is on, which is the only grouping there is.
const bandOf = people => priceFor(people).tier;
const BANDS = TIERS;
const SUBS_FROM = TIER_STARTS[TIERS.length - 1];   // sub accounts come in with the top tier

// A seat is one person in the company who uses BuildLogger: the owner and
// every team member with their own sign-in — office or field. One rule,
// nothing to explain at the door. Sub accounts are the single exception —
// those are outside firms, they change nothing, and they are never counted.
//
// Overridable so an internal deployment can skip the trial, and so the tests
// do not have to wait a month to reach the far side of one.
const TRIAL_DAYS = Number.isFinite(parseFloat(process.env.TRIAL_DAYS))
  ? Math.max(0, parseFloat(process.env.TRIAL_DAYS)) : 30;


function officeSeatsUsed(accountId) {
  const r = db.prepare(`SELECT COUNT(*) n FROM members
                         WHERE account_id=? AND role='member' AND disabled=0`).get(accountId);
  return 1 + (r ? r.n : 0);          // the owner holds the first seat
}


function seatsUsed(accountId) {
  return officeSeatsUsed(accountId);
}
// ── what changed since the last invoice ─────────────────────────────────────
// There is no cap to go over any more — every person is billed — so nobody can
// be "over" and nothing has to be bought. What is still worth saying is that
// the bill moved: a new team member joining on a Tuesday raises the next invoice,
// and the owner should hear that from the app rather than from the invoice.
//
// billed_people is the headcount the last invoice was raised on. The gap
// between it and today is what the app shows.
function touchSeatCount(a) {
  if (!a) return 0;
  const now = seatsUsed(a.id);
  // The baseline has to be written the first time, or every later comparison
  // is against today and nothing ever reads as added.
  if (a.billed_people == null) {
    db.prepare(`UPDATE accounts SET billed_people=? WHERE id=?`).run(now, a.id);
    a.billed_people = now;
  }
  const was = a.billed_people;
  // The band is derived, never chosen — so it is written here, where the
  // headcount is, and every existing reader of a.plan keeps working.
  const band = bandOf(now);
  if (a.plan !== band.id) {
    db.prepare(`UPDATE accounts SET plan=? WHERE id=?`).run(band.id, a.id);
    a.plan = band.id;
  }
  if (now < was) {
    // Shrinking takes effect at once: never bill for somebody who has gone.
    db.prepare(`UPDATE accounts SET billed_people=?, people_added_since=NULL WHERE id=?`).run(now, a.id);
    a.billed_people = now; a.people_added_since = null;
    return 0;
  }
  if (now > was && !a.people_added_since) {
    const stamp = new Date().toISOString();
    db.prepare(`UPDATE accounts SET people_added_since=? WHERE id=?`).run(stamp, a.id);
    a.people_added_since = stamp;
  }
  if (now === was && a.people_added_since) {
    db.prepare(`UPDATE accounts SET people_added_since=NULL WHERE id=?`).run(a.id);
    a.people_added_since = null;
  }
  return now - was;
}

// Called when an invoice is raised: from here on, this is the number billed.
function settleSeatCount(accountId) {
  const now = seatsUsed(accountId);
  db.prepare(`UPDATE accounts SET billed_people=?, people_added_since=NULL WHERE id=?`)
    .run(now, accountId);
  return now;
}

function seatState(a) {
  // Keeping the "what changed" bookkeeping here means every path that cares
  // about the headcount goes through one place, so it cannot drift.
  touchSeatCount(a);
  const used = officeSeatsUsed(a.id);
  const p = priceFor(used);
  const was = a.billed_people == null ? used : a.billed_people;
  const band = bandOf(used);
  return {
    used,
    fee: p.fee, rate: p.rate, base: p.fee,
    seatsUSD: p.seats, total: p.total, lines: p.lines,
    billed: p.billedSeats, perHead: p.total / used,
    nextSeat: nextSeatPrice(used),
    band: band.id, bandName: band.name, videoGB: band.videoGB,
    // What the tier is worth: what the one below would have charged, and when
    // the one above starts paying off.
    saving: p.saving,
    below: p.below ? { id: p.below.tier.id, name: p.below.tier.name,
                       rate: p.below.tier.rate, usd: p.below.usd } : null,
    above: p.above ? { id: p.above.tier.id, name: p.above.tier.name, fee: p.above.tier.fee,
                       rate: p.above.tier.rate, usd: p.above.usd } : null,
    nextTier: p.above ? p.above.tier.name : null,
    nextTierAt: p.above ? tierRange(p.tierIndex + 1).from : null,
    subAccounts: used >= SUBS_FROM,
    // What the last invoice was raised on, and what has happened since.
    billedPeople: was,
    added: Math.max(0, used - was),
    addedSince: a.people_added_since || null,
    wasTotal: priceFor(was).total,
  };
}

const STORAGE_PRICE_USD = 5;         // per 100 GB block, per month
const GRACE_DAYS = 14;               // after a subscription lapses

// ── Stripe helpers ──────────────────────────────────────────────────────────
function acctByCustomer(customerId) {
  return db.prepare(`SELECT * FROM accounts WHERE stripe_customer_id=?`).get(customerId);
}

// Recent API versions moved current_period_end onto the subscription items,
// so read whichever one this account's subscription carries.
function subPeriodEnd(sub) {
  if (sub.current_period_end) return sub.current_period_end;
  const item = ((sub.items && sub.items.data) || [])[0];
  return (item && item.current_period_end) || null;
}

// Every write of subscription state goes through here, so no two event types
// can leave the account describing itself differently.
function applySubscription(accountId, sub) {
  const before = db.prepare(`SELECT sub_status FROM accounts WHERE id=?`).get(accountId) || {};
  const wasLive = subIsLive(before);
  // The band is not read off the subscription any more — it is whichever
  // stretch of the curve the headcount falls in, and touchSeatCount owns it.
  // Only storage has to be read back, because the customer picks that.
  let blocks = 0;
  for (const item of (sub.items && sub.items.data) || []) {
    const pid = item.price && item.price.id;
    if (pid && pid === PRICE_STORAGE) blocks = item.quantity || 0;
  }
  const end = subPeriodEnd(sub);
  db.prepare(`UPDATE accounts SET stripe_sub_id=?, sub_status=?, sub_period_end=?,
                     sub_cancel_at_period_end=?, quota_notified=0 WHERE id=?`)
    .run(sub.id, sub.status || null,
         end ? new Date(end * 1000).toISOString() : null,
         sub.cancel_at_period_end ? 1 : 0, accountId);

  // Storage follows the subscription only while it is live. A canceled
  // subscription leaves the account's existing quota alone, so nobody's photos
  // are suddenly over the line the moment a card lapses.
  const live = ['active', 'trialing', 'past_due'].includes(sub.status);
  // The first invoice is the line the "people joined" notice counts from, so
  // starting to pay settles whatever was outstanding from the trial rather than
  // carrying it into the first bill as a surprise.
  if (live && !wasLive) settleSeatCount(accountId);
  if (live) {
    const band = bandOf(seatsUsed(accountId));
    db.prepare(`UPDATE accounts SET plan=? WHERE id=?`).run(band.id, accountId);
    db.prepare(`UPDATE accounts SET storage_blocks=? WHERE id=?`).run(blocks, accountId);
    db.prepare(`UPDATE accounts SET trial_ends=? WHERE id=?`)
      .run(sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null, accountId);
  }
}

// The card summary shown in the app. Only brand, last 4 and expiry are ever
// stored here — the number and CVC never reach this server at all, because the
// browser sends them straight to Stripe.
async function syncCard(accountId, customerId) {
  if (!stripe || !customerId) return;
  try {
    const cust = await stripe.customers.retrieve(customerId, { expand: ['invoice_settings.default_payment_method'] });
    let pm = cust && cust.invoice_settings && cust.invoice_settings.default_payment_method;
    if (typeof pm === 'string') pm = await stripe.paymentMethods.retrieve(pm);
    if (!pm) {
      const list = await stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 1 });
      pm = list.data[0];
    }
    if (!pm || !pm.card) return;
    const safe = {
      brand: String(pm.card.brand || 'card').replace(/^./, c => c.toUpperCase()).slice(0, 20),
      last4: String(pm.card.last4 || '').slice(-4),
      expMonth: pm.card.exp_month || 0,
      expYear: pm.card.exp_year || 0,
      name: String((pm.billing_details && pm.billing_details.name) || '').slice(0, 60),
    };
    db.prepare(`UPDATE accounts SET card_json=? WHERE id=?`).run(JSON.stringify(safe), accountId);
  } catch (e) {
    console.error('Card sync failed for account', accountId, '-', e.message);
  }
}

// ── Which subscription is the account's ────────────────────────────────────
// Stripe does not promise to deliver events in order, and retries a failed
// one hours later. So no event's own copy of a subscription is trusted:
// every handler reads the subscription as Stripe holds it now, and only
// then decides whether it is the one this account is paying on. A late
// invoice.paid for a subscription that has since been cancelled therefore
// reads "canceled" and changes nothing; a late event for an old
// subscription that a newer one replaced is ignored outright.
const isLiveStatus = status => subIsLive({ sub_status: status });
const isMissing = e => !!e && (e.statusCode === 404 || e.code === 'resource_missing');

async function retrieveSubscription(id) {
  try { return await stripe.subscriptions.retrieve(String(id)); }
  catch (e) { if (isMissing(e)) return null; throw e; }
}

// The subscription an invoice belongs to. Older API versions put it on the
// invoice itself; newer ones under parent.subscription_details.
function invoiceSubscriptionId(inv) {
  const pick = v => (v && typeof v === 'object' ? v.id : v) || null;
  return pick(inv.subscription)
      || pick(inv.parent && inv.parent.subscription_details && inv.parent.subscription_details.subscription)
      || null;
}

// Records sub on the account if it is the account's subscription, or is a
// live one taking over from a subscription that has ended. Returns whether
// it was applied. Must run inside withAccountLock(accountId).
async function adoptSubscription(accountId, sub) {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(accountId);
  if (!a || !sub || !sub.id) return false;
  const custOf = v => (v && typeof v === 'object' ? v.id : v) || '';
  if (a.stripe_customer_id && sub.customer && custOf(sub.customer) !== a.stripe_customer_id) {
    console.warn(`Subscription ${sub.id} belongs to another customer than account ${a.id}'s — ignored`);
    return false;
  }
  if (a.stripe_sub_id && a.stripe_sub_id !== sub.id) {
    // Another subscription than the one on record. One that is ending or has
    // ended is history; it never overwrites the current one.
    if (!isLiveStatus(sub.status)) return false;
    if (subIsLive(a)) {
      // Both look live. Ask Stripe about the one on record before letting a
      // newcomer replace it — our copy of its status may be behind.
      const current = await retrieveSubscription(a.stripe_sub_id);
      if (current && isLiveStatus(current.status)) {
        console.warn(`Account ${a.id} has a second live subscription ${sub.id} beside ${a.stripe_sub_id} — not recorded; check Stripe`);
        return false;
      }
    }
  }
  applySubscription(a.id, sub);
  return true;
}

// The account an event is about, worked out before any lock is taken.
function accountForEvent(event) {
  const o = event.data.object || {};
  const metaId = parseInt((o.metadata && o.metadata.accountId) || 0, 10) || 0;
  if (event.type.startsWith('checkout.session.')) return metaId;
  const byCustomer = o.customer ? acctByCustomer(typeof o.customer === 'object' ? o.customer.id : o.customer) : null;
  if (byCustomer) return byCustomer.id;
  if (event.type.startsWith('customer.subscription.')) return metaId;
  return 0;
}

// The customer on an event becomes the account's only if it has none yet; a
// later event can never move an account onto somebody else's customer.
function rememberCustomer(accountId, customer) {
  const id = customer && typeof customer === 'object' ? customer.id : customer;
  if (!id) return;
  db.prepare(`UPDATE accounts SET stripe_customer_id=? WHERE id=? AND (stripe_customer_id IS NULL OR stripe_customer_id='')`)
    .run(String(id), accountId);
}

function setAttemptStatus(accountId, sessionId, status) {
  db.prepare(`UPDATE checkout_attempts SET status=?, updated_at=? WHERE account_id=? AND session_id=?`)
    .run(status, now(), accountId, String(sessionId || ''));
}

async function handleStripeEvent(event) {
  const accountId = accountForEvent(event);
  if (!accountId || !db.prepare(`SELECT id FROM accounts WHERE id=?`).get(accountId)) return;
  // One account's billing changes one at a time — webhooks, checkout, seat
  // sync, cancel and resume — so a read of Stripe and the write it leads to
  // can never be interleaved with another's.
  return withAccountLock(accountId, () => applyStripeEvent(event, accountId));
}

async function applyStripeEvent(event, accountId) {
  const o = event.data.object;
  switch (event.type) {

    case 'checkout.session.completed': {
      // metadata.accountId is set when the session is created, and is the only
      // thing that ties an anonymous Checkout back to an account.
      rememberCustomer(accountId, o.customer);
      setAttemptStatus(accountId, o.id, 'complete');
      if (o.subscription) {
        const sub = await retrieveSubscription(typeof o.subscription === 'object' ? o.subscription.id : o.subscription);
        if (sub) await adoptSubscription(accountId, sub);
      }
      await syncCard(accountId, typeof o.customer === 'object' ? o.customer.id : o.customer);
      break;
    }

    case 'checkout.session.expired': {
      setAttemptStatus(accountId, o.id, 'expired');
      break;
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      rememberCustomer(accountId, o.customer);
      const sub = await retrieveSubscription(o.id);
      if (!sub) { console.warn(`Subscription ${o.id} from ${event.type} no longer exists at Stripe — ignored`); break; }
      await adoptSubscription(accountId, sub);
      break;
    }

    case 'invoice.paid':
    case 'invoice.payment_failed': {
      // Only an invoice for the account's own current subscription says
      // anything about whether the account is paying, and what it says is
      // whatever Stripe now reports for that subscription.
      const subId = invoiceSubscriptionId(o);
      if (!subId) break;                       // a one-off invoice
      const sub = await retrieveSubscription(subId);
      if (!sub || !(await adoptSubscription(accountId, sub))) break;
      if (event.type === 'invoice.paid') {
        db.prepare(`UPDATE accounts SET quota_notified=0 WHERE id=?`).run(accountId);
        // The bill has gone out at the current headcount, so that headcount is
        // the new baseline: "2 people joined since your last invoice" has to go
        // quiet once that invoice has actually been raised.
        if (isLiveStatus(sub.status)) settleSeatCount(accountId);
        await syncCard(accountId, typeof o.customer === 'object' ? o.customer.id : o.customer);
      } else {
        console.warn(`Payment failed for account ${accountId}; subscription ${sub.id} is ${sub.status}`);
      }
      break;
    }

    case 'payment_method.attached':
    case 'payment_method.detached': {
      if (event.type === 'payment_method.detached') {
        db.prepare(`UPDATE accounts SET card_json=NULL WHERE id=?`).run(accountId);
      } else {
        await syncCard(accountId, o.customer);
      }
      break;
    }

    default:
      break;
  }
}

// A customer record per account, created lazily on first checkout. Runs
// inside withAccountLock, and the create carries an idempotency key made of
// the account and what is sent, so two tabs, a retry or a restart within
// Stripe's 24-hour key window all get the same customer back.
async function ensureCustomer(account) {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(account.id);
  if (a.stripe_customer_id) return a.stripe_customer_id;
  const params = { email: a.email, name: a.company || a.name, metadata: { accountId: String(a.id) } };
  const key = `buildlog-customer-${a.id}-` +
              crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16);
  const c = await stripe.customers.create(params, { idempotencyKey: key });
  rememberCustomer(a.id, c.id);
  return db.prepare(`SELECT stripe_customer_id FROM accounts WHERE id=?`).get(a.id).stripe_customer_id;
}

// Rewrites a live subscription to the three lines there are: the tier's
// service fee at quantity one, its per-person rate at quantity (headcount − 1),
// and storage blocks. Which tier is never a question — priceFor answers it from
// the headcount, so an account that grows into a cheaper tier is moved onto it
// here, and Stripe prorates the difference like any other change.
async function setSubscriptionItems(subId, people, blocks, current) {
  const sub = current || await stripe.subscriptions.retrieve(subId);
  const p = priceFor(people || 1);
  const ids = priceIdsFor(p.tier.id);
  // Find whatever fee and seat lines are on there now, whichever tier they
  // came from: moving tiers means reusing the item and changing its price,
  // never adding a second fee line beside the first.
  const feeItem   = sub.items.data.find(i => isFeePrice(i.price && i.price.id));
  const seatItem  = sub.items.data.find(i => isSeatPrice(i.price && i.price.id));
  const storeItem = sub.items.data.find(i => i.price && i.price.id === PRICE_STORAGE);
  const seats = p.billedSeats;
  const items = [];
  items.push(feeItem ? { id: feeItem.id, price: ids.fee, quantity: 1 }
                     : { price: ids.fee, quantity: 1 });
  if (seats > 0) {
    items.push(seatItem ? { id: seatItem.id, price: ids.seat, quantity: seats }
                        : { price: ids.seat, quantity: seats });
  } else if (seatItem) {
    items.push({ id: seatItem.id, deleted: true });
  }
  if (blocks > 0) {
    items.push(storeItem ? { id: storeItem.id, price: PRICE_STORAGE, quantity: blocks }
                         : { price: PRICE_STORAGE, quantity: blocks });
  } else if (storeItem) {
    items.push({ id: storeItem.id, deleted: true });
  }
  return stripe.subscriptions.update(subId, { items, proration_behavior: 'create_prorations' });
}

// ── Paid seats follow the team ──────────────────────────────────────────────
// Every person is billed, so adding, removing, turning off or turning back on
// a team member has to reach the live Stripe subscription — not wait for the
// next time somebody happens to press a billing button. reconcileSeats is the
// one place that does it, and it is safe to run any number of times:
//   · it reads the headcount and the subscription as they are now and changes
//     Stripe only when they differ (fee line on the right tier, seat line at
//     the right quantity), so a retry or a second call is a no-op, never a
//     second adjustment;
//   · runs for one account are queued behind each other, so two quick changes
//     cannot race each other into Stripe;
//   · when Stripe cannot be reached the account is put on pending_cleanup as
//     'seat-sync' (one row per account) and retried until it goes through.
// Storage blocks are read back off the subscription and left exactly as they are.
const SEAT_SYNC_RETRY_MS = Math.max(1000, parseInt(process.env.SEAT_SYNC_RETRY_MS, 10) || 5 * 60 * 1000);
// Queue of work per account. Everything that reads a Stripe subscription and
// writes what it found back goes through here, so for one account those
// steps never overlap. (One server process owns the SQLite file, so an
// in-process queue is enough; checkout attempts are durable on top of it.)
const _accountLocks = new Map();
function withAccountLock(accountId, fn) {
  const key = Number(accountId);
  const prev = _accountLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  _accountLocks.set(key, run);
  run.finally(() => { if (_accountLocks.get(key) === run) _accountLocks.delete(key); }).catch(() => {});
  return run;
}

function subscriptionMatches(sub, people) {
  const p = priceFor(people || 1);
  const ids = priceIdsFor(p.tier.id);
  const items = (sub && sub.items && sub.items.data) || [];
  const fees = items.filter(i => isFeePrice(i.price && i.price.id));
  const seatsLines = items.filter(i => isSeatPrice(i.price && i.price.id));
  if (fees.length !== 1 || fees[0].price.id !== ids.fee || (fees[0].quantity || 1) !== 1) return false;
  if (p.billedSeats === 0) return seatsLines.length === 0;
  return seatsLines.length === 1 && seatsLines[0].price.id === ids.seat
      && Number(seatsLines[0].quantity) === p.billedSeats;
}

function seatSyncOwed(accountId, error) {
  const row = db.prepare(`SELECT id FROM pending_cleanup WHERE kind='seat-sync' AND ref=?`).get(String(accountId));
  if (row) {
    db.prepare(`UPDATE pending_cleanup SET attempts=attempts+1, last_try=?, last_error=? WHERE id=?`)
      .run(now(), String(error || ''), row.id);
  } else {
    queueCleanup('seat-sync', accountId, 'subscription quantity', error);
  }
}
const seatSyncDone = accountId =>
  db.prepare(`DELETE FROM pending_cleanup WHERE kind='seat-sync' AND ref=?`).run(String(accountId));

async function reconcileSeats(accountId) {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(accountId);
  // Nothing to bring into line: the account is gone, or it is not paying
  // (checkout prices whatever the headcount is on the day).
  if (!a || !a.stripe_sub_id || !subIsLive(a)) { seatSyncDone(accountId); return true; }
  // A paying account while this server cannot reach Stripe (key or prices
  // missing — a bad deploy, a rotated key): the change is still owed. It is
  // kept and retried, and goes through once the configuration is back.
  if (!stripe || !stripeReady()) {
    const msg = 'Stripe is not configured on this server';
    seatSyncOwed(a.id, msg);
    return msg;
  }
  touchSeatCount(a);   // keeps the tier (a.plan) in step with the headcount
  try {
    const people = seatsUsed(a.id);
    const sub = await stripe.subscriptions.retrieve(a.stripe_sub_id);
    if (!subscriptionMatches(sub, people)) {
      let blocks = 0;
      for (const it of (sub.items && sub.items.data) || []) {
        if (it.price && it.price.id === PRICE_STORAGE) blocks = it.quantity || 0;
      }
      const updated = await setSubscriptionItems(a.stripe_sub_id, people, blocks, sub);
      applySubscription(a.id, updated);
      console.log(`Account ${a.id}: subscription now billed for ${people} people`);
    }
    seatSyncDone(a.id);
    return true;
  } catch (e) {
    const msg = String((e && e.message) || e);
    seatSyncOwed(a.id, msg);
    return msg;
  }
}

// Queue a reconcile for this account behind any already running. Callers do
// not wait for Stripe; the team window answers at once.
function syncSeats(accountId) {
  const run = withAccountLock(accountId, () => reconcileSeats(accountId));
  run.catch(() => {});
  return run;
}

async function retrySeatSyncs() {
  let rows = [];
  try { rows = db.prepare(`SELECT ref FROM pending_cleanup WHERE kind='seat-sync'`).all(); } catch (e) { return; }
  for (const r of rows) await syncSeats(Number(r.ref));
}
const _seatRetry = setInterval(() => { retrySeatSyncs().catch(() => {}); }, SEAT_SYNC_RETRY_MS);
if (_seatRetry.unref) _seatRetry.unref();
// And shortly after start, so changes owed through a restart (for instance one
// that restored a missing Stripe key) are not left for a whole interval.
setTimeout(() => { retrySeatSyncs().catch(() => {}); }, Math.min(SEAT_SYNC_RETRY_MS, 5000)).unref?.();

// Is this subscription one we should still treat as paying?
function subIsLive(a) {
  return ['active', 'trialing', 'past_due', 'incomplete'].includes(a.sub_status || '');
}

// Reads are never blocked — an account that stops paying keeps every photo and
// can still export it. Only NEW uploads stop, and only after the grace period.
function uploadsAllowed(a) {
  if (!stripeReady()) return { ok: true };
  if (subIsLive(a)) return { ok: true };
  if (a.trial_ends && Date.parse(a.trial_ends) > Date.now()) return { ok: true };
  if (!a.sub_status) {
    // A belt-and-braces window for an account whose trial_ends never got set,
    // measured from signup. It tracks the trial length rather than a second
    // number nobody would remember to keep in step.
    const since = Date.parse(a.created_at || '') || 0;
    if (since && Date.now() - since < TRIAL_DAYS * 86400000) return { ok: true };
    return { ok: false, reason: 'Your free trial has ended. Pick a plan to keep adding photos — everything already uploaded stays available.' };
  }
  const end = a.sub_period_end ? Date.parse(a.sub_period_end) : 0;
  if (end && Date.now() < end + GRACE_DAYS * 86400000) return { ok: true };
  return { ok: false, reason: 'Your subscription has ended. Restart it to keep adding photos — everything already uploaded stays available.' };
}

app.get('/api/billing', auth, fullOnly, async (req, res) => {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  // Team members and subs get the status the app needs to behave (are uploads
  // open, is the account paying, the tier and headcount) — never the card,
  // the Stripe subscription id, its renewal date or the Stripe keys. Those
  // are the owner's.
  if (req.role !== 'owner') {
    return res.json({
      plan: a.plan || 'crew',
      seats: seatState(a),
      youAre: req.role,
      trialEnds: a.trial_ends,
      card: null,
      blocks: a.storage_blocks || 0,
      subscription: { id: null, status: a.sub_status || null, periodEnd: null,
                      cancelAtPeriodEnd: false, live: subIsLive(a) },
      uploads: uploadsAllowed(a),
      stripe: { configured: stripeReady(), publishableKey: '', pricing: null,
                storagePrice: STORAGE_PRICE_USD, subsFrom: SUBS_FROM },
    });
  }
  res.json({
    plan: a.plan || 'crew',
    seats: seatState(a),
    youAre: req.role,
    trialEnds: a.trial_ends,
    card: a.card_json ? JSON.parse(a.card_json) : null,
    blocks: a.storage_blocks || 0,
    subscription: {
      id: a.stripe_sub_id || null,
      status: a.sub_status || null,
      periodEnd: a.sub_period_end || null,
      cancelAtPeriodEnd: !!a.sub_cancel_at_period_end,
      live: subIsLive(a),
    },
    uploads: uploadsAllowed(a),
    stripe: {
      configured: stripeReady(),
      publishableKey: stripeReady() ? STRIPE_PUB_KEY : '',
      // The tiers themselves, so the app never carries a second copy of the
      // prices and never disagrees with the invoice. Where each one takes over
      // is not sent: it falls out of the fees, and the app works it out the
      // same way this server does.
      pricing: { baseSeats: PRICING.baseSeats,
                 tiers: TIERS.map(t => ({ id: t.id, name: t.name, fee: t.fee,
                                          rate: t.rate, videoGB: t.videoGB })) },
      storagePrice: STORAGE_PRICE_USD,
      subsFrom: SUBS_FROM,
    },
  });
});

// Seats are not bought or released any more — every person on the account is
// billed, so there is no number to set. Kept as a clear answer rather than a
// 404, because an older app bundle in somebody's browser will still ask.
app.post('/api/billing/seats', auth, fullOnly, ownerOnly, (req, res) => {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  res.status(409).json({
    error: 'Seats are no longer bought separately — everyone on the account is billed, ' +
           'and the price per person falls as the account grows.',
    seats: seatState(a),
  });
});

// A checkout page lives 23 hours: inside Stripe's 24-hour limit and inside
// the 24 hours an idempotency key is remembered, so replaying an attempt's
// create always either returns its session or finds it long expired.
const CHECKOUT_LIFETIME_S = 23 * 3600;
// A page this close to expiring is not handed out again.
const CHECKOUT_REUSE_MARGIN_MS = 10 * 60 * 1000;

const getAttempt = accountId => db.prepare(`SELECT * FROM checkout_attempts WHERE account_id=?`).get(accountId);

// Closes the account's open checkout page, if it has one, so it can no
// longer be paid. Answers 'complete' if it turns out it already was paid.
async function closeOpenAttempt(accountId) {
  const att = getAttempt(accountId);
  if (!att || att.status !== 'open' || !att.session_id) return 'none';
  let s = null;
  try { s = await stripe.checkout.sessions.retrieve(att.session_id); }
  catch (e) { if (!isMissing(e)) throw e; }
  if (s && s.status === 'open') s = await stripe.checkout.sessions.expire(att.session_id);
  const status = s && s.status === 'complete' ? 'complete' : 'expired';
  setAttemptStatus(accountId, att.session_id, status);
  return status;
}

// A paid page still stands in the way of another only while what it bought
// is pending or live. Once its subscription has ended, buying again is fine.
async function paidPageStillCounts(session) {
  if (!session || session.status !== 'complete') return false;
  const subId = session.subscription && typeof session.subscription === 'object' ? session.subscription.id : session.subscription;
  if (!subId) return true;                       // paid, subscription not visible yet
  const sub = await retrieveSubscription(subId);
  return !sub || isLiveStatus(sub.status);
}

const alreadyPaid = () => ({ status: 409, body: {
  error: 'That checkout has already been paid — your subscription will show here in a moment',
  completed: true } });

async function startCheckout(accountId, blocksIn) {
  // There is no tier to pick: the headcount decides it. The body may still
  // carry a plan from an older bundle; it is ignored.
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(accountId);
  const people = seatsUsed(a.id);
  const p = priceFor(people);
  const plan = p.tier.id;
  const seats = p.billedSeats;
  const ids = priceIdsFor(plan);
  const blocks = blocksIn === undefined
    ? (a.storage_blocks || 0)
    : Math.max(0, Math.min(500, parseInt(blocksIn, 10) || 0));

  // Same guard as the free endpoints: never let a purchase leave the account
  // holding more video than its headcount allows.
  const newLimit = (PLAN_VIDEO[plan] || PLAN_VIDEO.crew) + blocks * STORAGE_BLOCK;
  const used = accountUsage(a.id);
  if (used > newLimit) {
    return { status: 409, body: { error: 'Free up video storage before starting the subscription', used, newLimit } };
  }

  const customer = await ensureCustomer(a);
  let fresh = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(a.id);

  // A checkout finished in another tab (or just before a restart) has made a
  // subscription the webhook may not have reported yet. Look before opening
  // a second page that could be paid as well.
  if (!(fresh.stripe_sub_id && subIsLive(fresh))) {
    const subs = await stripe.subscriptions.list({ customer, status: 'all', limit: 10 });
    const live = subs.data.find(s => isLiveStatus(s.status));
    if (live && await adoptSubscription(a.id, live)) {
      fresh = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(a.id);
    }
  }

  if (fresh.stripe_sub_id && subIsLive(fresh)) {
    if (fresh.sub_status === 'incomplete') {
      return { status: 409, body: { error: 'The first payment is still being confirmed — try again in a minute', pending: true } };
    }
    // Paying already: nothing left to check out, so no page may stay payable.
    await closeOpenAttempt(a.id);
    const sub = await setSubscriptionItems(fresh.stripe_sub_id, people, blocks);
    applySubscription(a.id, sub);
    return { body: { ok: true, updated: true, plan, people, seats, blocks, total: p.total } };
  }

  // Three lines, reading the way the pricing page does: the tier's service
  // fee, everyone past the first at that tier's rate, and storage.
  const line_items = [{ price: ids.fee, quantity: 1 }];
  if (seats > 0) line_items.push({ price: ids.seat, quantity: seats });
  if (blocks > 0) line_items.push({ price: PRICE_STORAGE, quantity: blocks });
  const cartKey = JSON.stringify({ customer, line_items });
  const nowMs = Date.now();

  let att = getAttempt(a.id);
  // An attempt whose create never answered: replay it under its own key. If
  // Stripe did make the session it comes back (and is reused or closed
  // below); if not, this simply makes it now. Past the key's lifetime the
  // session, if any, has expired by itself.
  if (att && att.status === 'creating') {
    if (Date.parse(att.created_at) < nowMs - CHECKOUT_LIFETIME_S * 1000) {
      att = null;
    } else {
      const session = await stripe.checkout.sessions.create(JSON.parse(att.params_json),
                                                           { idempotencyKey: 'buildlog-checkout-' + att.attempt_id });
      db.prepare(`UPDATE checkout_attempts SET status=?, session_id=?, session_url=?, updated_at=? WHERE account_id=? AND attempt_id=?`)
        .run(session.status === 'complete' ? 'complete' : session.status === 'expired' ? 'expired' : 'open',
             session.id, session.url || null, now(), a.id, att.attempt_id);
      att = getAttempt(a.id);
    }
  }
  if (att && att.status === 'open') {
    let s = null;
    try { s = await stripe.checkout.sessions.retrieve(att.session_id); }
    catch (e) { if (!isMissing(e)) throw e; }
    if (s && s.status === 'complete') {
      setAttemptStatus(a.id, att.session_id, 'complete');
      if (await paidPageStillCounts(s)) return alreadyPaid();
    }
    const lasts = Date.parse(att.expires_at) - nowMs > CHECKOUT_REUSE_MARGIN_MS;
    if (s && s.status === 'open' && att.cart_key === cartKey && lasts) {
      return { body: { ok: true, url: s.url || att.session_url, id: s.id, reused: true } };
    }
    // The basket changed, or the page is about to lapse: close it before
    // opening another, so there is never more than one payable page.
    if (s && s.status === 'open') {
      s = await stripe.checkout.sessions.expire(att.session_id);
      if (s.status === 'complete') { setAttemptStatus(a.id, att.session_id, 'complete'); return alreadyPaid(); }
    }
    if (!s || s.status !== 'complete') setAttemptStatus(a.id, att.session_id, 'expired');
  } else if (att && att.status === 'complete' && att.session_id) {
    // Paid, and the subscription it made is not on the account: wait for it
    // rather than sell the same thing twice — unless it has already ended.
    let s = null;
    try { s = await stripe.checkout.sessions.retrieve(att.session_id); }
    catch (e) { if (!isMissing(e)) throw e; }
    if (await paidPageStillCounts(s)) return alreadyPaid();
  }

  const attemptId = crypto.randomBytes(16).toString('hex');
  const params = {
    mode: 'subscription',
    customer,
    line_items,
    allow_promotion_codes: true,
    client_reference_id: String(a.id),
    metadata: { accountId: String(a.id), plan, people: String(people),
                blocks: String(blocks), total: String(p.total), attempt: attemptId },
    subscription_data: { metadata: { accountId: String(a.id) } },
    expires_at: Math.floor(nowMs / 1000) + CHECKOUT_LIFETIME_S,
    success_url: `${PUBLIC_URL}/?billing=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${PUBLIC_URL}/?billing=cancelled`,
  };
  // Written before Stripe is asked, so a crash mid-request leaves a record
  // of exactly what to replay.
  db.prepare(`INSERT INTO checkout_attempts (account_id, attempt_id, cart_key, params_json, status, expires_at, created_at, updated_at)
              VALUES (?,?,?,?, 'creating', ?, ?, ?)
              ON CONFLICT(account_id) DO UPDATE SET attempt_id=excluded.attempt_id, cart_key=excluded.cart_key,
                params_json=excluded.params_json, status='creating', session_id=NULL, session_url=NULL,
                expires_at=excluded.expires_at, created_at=excluded.created_at, updated_at=excluded.updated_at`)
    .run(a.id, attemptId, cartKey, JSON.stringify(params),
         new Date(params.expires_at * 1000).toISOString(), now(), now());
  const session = await stripe.checkout.sessions.create(params, { idempotencyKey: 'buildlog-checkout-' + attemptId });
  db.prepare(`UPDATE checkout_attempts SET status='open', session_id=?, session_url=?, updated_at=? WHERE account_id=? AND attempt_id=?`)
    .run(session.id, session.url || null, now(), a.id, attemptId);
  return { body: { ok: true, url: session.url, id: session.id } };
}

app.post('/api/billing/checkout', auth, fullOnly, ownerOnly, async (req, res) => {
  if (!stripeReady()) {
    return res.status(503).json({ error: 'Billing is not configured on this server',
                                  missing: stripeConfigProblems() });
  }
  try {
    const out = await withAccountLock(req.account.id, () => startCheckout(req.account.id, (req.body || {}).blocks));
    res.status(out.status || 200).json(out.body);
  } catch (e) {
    console.error('Checkout failed:', e.message);
    res.status(502).json({ error: 'Stripe rejected the request: ' + e.message, retryable: true });
  }
});

// The Stripe-hosted page for updating a card, seeing invoices, or cancelling.
app.post('/api/billing/portal', auth, fullOnly, ownerOnly, async (req, res) => {
  if (!stripeReady()) {
    return res.status(503).json({ error: 'Billing is not configured on this server',
                                  missing: stripeConfigProblems() });
  }
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  if (!a.stripe_customer_id) {
    return res.status(409).json({ error: 'No billing account yet — pick a plan first' });
  }
  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: a.stripe_customer_id,
      return_url: `${PUBLIC_URL}/?billing=return`,
    });
    res.json({ ok: true, url: session.url });
  } catch (e) {
    console.error('Portal failed:', e.message);
    res.status(502).json({ error: 'Stripe rejected the request: ' + e.message });
  }
});

// Cancelling. Never immediate: the customer has paid through the end of the
// period, so that is what they get. Stripe is told to stop at the period end,
// and until then nothing about the account changes.
function subStateOf(accountId) {
  const a = db.prepare(`SELECT stripe_sub_id, sub_status, sub_period_end,
                               sub_cancel_at_period_end, plan, trial_ends, created_at
                          FROM accounts WHERE id=?`).get(accountId);
  return {
    id: a.stripe_sub_id || null,
    status: a.sub_status || null,
    periodEnd: a.sub_period_end || null,
    cancelAtPeriodEnd: !!a.sub_cancel_at_period_end,
    live: subIsLive(a),
  };
}

// Without a processor there is no Stripe period to run out, so the promise the
// app makes — "until the end of the month" — is the one it has to keep itself.
function endOfThisMonth() {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1) - 1).toISOString();
}

app.post('/api/billing/cancel', auth, fullOnly, ownerOnly, async (req, res) => {
  const reason = String((req.body || {}).reason || '').slice(0, 500).trim() || null;
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);

  if (stripeReady()) {
    if (!a.stripe_sub_id || !subIsLive(a)) {
      return res.status(409).json({ error: 'There is no active subscription to cancel' });
    }
    if (a.sub_cancel_at_period_end) {
      return res.status(409).json({ error: 'This subscription is already set to end',
                                    subscription: subStateOf(a.id) });
    }
    try {
      await withAccountLock(a.id, async () => {
        const sub = await stripe.subscriptions.update(a.stripe_sub_id, {
          cancel_at_period_end: true,
          ...(reason ? { cancellation_details: { comment: reason } } : {}),
        });
        applySubscription(a.id, sub);
      });
    } catch (e) {
      console.error('Cancel failed:', e.message);
      return res.status(502).json({ error: 'Stripe rejected the request: ' + e.message });
    }
  } else {
    // Local billing: nothing to tell a processor, but the account still has to
    // say the same thing to the customer that a Stripe account would.
    if (!a.card_json && !a.sub_status) {
      return res.status(409).json({ error: 'There is no active subscription to cancel' });
    }
    if (a.sub_cancel_at_period_end) {
      return res.status(409).json({ error: 'This subscription is already set to end',
                                    subscription: subStateOf(a.id) });
    }
    db.prepare(`UPDATE accounts SET sub_cancel_at_period_end=1, sub_period_end=COALESCE(sub_period_end,?)
                 WHERE id=?`).run(endOfThisMonth(), a.id);
  }

  db.prepare(`UPDATE accounts SET cancel_reason=?, cancel_requested_at=? WHERE id=?`)
    .run(reason, new Date().toISOString(), a.id);
  const sub = subStateOf(a.id);
  console.log(`Cancel requested by account ${a.id}${reason ? ` — "${reason}"` : ''}; runs to ${sub.periodEnd || 'end of month'}`);
  res.json({ ok: true, subscription: sub });
});

// Changed their mind before the period ran out. Nothing was taken away, so
// this is a flag flip rather than a new sale.
app.post('/api/billing/resume', auth, fullOnly, ownerOnly, async (req, res) => {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  if (!a.sub_cancel_at_period_end) {
    return res.status(409).json({ error: 'This subscription is not ending',
                                  subscription: subStateOf(a.id) });
  }
  const end = a.sub_period_end ? Date.parse(a.sub_period_end) : 0;
  if (end && Date.now() > end) {
    return res.status(409).json({ error: 'That subscription has already ended — pick a plan to start again',
                                  expired: true });
  }
  if (stripeReady() && a.stripe_sub_id) {
    try {
      await withAccountLock(a.id, async () => {
        const sub = await stripe.subscriptions.update(a.stripe_sub_id, { cancel_at_period_end: false });
        applySubscription(a.id, sub);
      });
    } catch (e) {
      console.error('Resume failed:', e.message);
      return res.status(502).json({ error: 'Stripe rejected the request: ' + e.message });
    }
  } else {
    db.prepare(`UPDATE accounts SET sub_cancel_at_period_end=0 WHERE id=?`).run(a.id);
  }
  db.prepare(`UPDATE accounts SET cancel_reason=NULL, cancel_requested_at=NULL WHERE id=?`).run(a.id);
  res.json({ ok: true, subscription: subStateOf(a.id) });
});

// Pulls the live state back from Stripe. Used when the browser returns from
// Checkout, so the app updates without waiting on the webhook.
app.post('/api/billing/refresh', auth, fullOnly, ownerOnly, async (req, res) => {
  if (!stripeReady()) return res.json({ ok: true, configured: false });
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  if (!a.stripe_customer_id) return res.json({ ok: true, subscription: null });
  try {
    await withAccountLock(a.id, async () => {
      const subs = await stripe.subscriptions.list({ customer: a.stripe_customer_id, status: 'all', limit: 10 });
      // The one on record while it is live; otherwise a live one replacing
      // it; otherwise whatever the one on record now says.
      const current = subs.data.find(s => s.id === a.stripe_sub_id);
      const sub = (current && isLiveStatus(current.status) ? current : null)
               || subs.data.find(s => isLiveStatus(s.status)) || current || subs.data[0];
      if (sub) await adoptSubscription(a.id, sub);
      await syncCard(a.id, a.stripe_customer_id);
    });
    const fresh = db.prepare(`SELECT plan, storage_blocks, sub_status, sub_period_end, card_json FROM accounts WHERE id=?`).get(a.id);
    res.json({ ok: true, plan: fresh.plan, blocks: fresh.storage_blocks,
               status: fresh.sub_status, periodEnd: fresh.sub_period_end,
               card: fresh.card_json ? JSON.parse(fresh.card_json) : null });
  } catch (e) {
    console.error('Billing refresh failed:', e.message);
    res.status(502).json({ error: e.message });
  }
});

// Direct plan/card writes. Once Stripe owns the subscription this is no longer
// the way plans change — /api/billing/checkout is — so it refuses rather than
// letting the app and Stripe disagree about what the customer is paying for.
app.put('/api/billing', auth, fullOnly, ownerOnly, (req, res) => {
  const { plan, card } = req.body || {};
  const acct = db.prepare(`SELECT stripe_sub_id, sub_status FROM accounts WHERE id=?`).get(req.account.id);
  const stripeOwns = stripeReady() && acct.stripe_sub_id && subIsLive(acct);
  // The plan is not settable any more — it is the band the headcount falls
  // on, written by touchSeatCount. An older bundle may still send one; saying
  // so plainly beats pretending the request worked.
  if (plan !== undefined && plan !== bandOf(seatsUsed(req.account.id)).id) {
    return res.status(409).json({
      error: 'There is no tier to choose — you are always on whichever one is cheapest ' +
             'for the people on the account, and we move you the month that changes.',
      seats: seatState(db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id)) });
  }
  if (card !== undefined) {
    if (stripeOwns || (stripeReady() && card !== null)) {
      return res.status(409).json({ error: 'Card details are handled by Stripe — use the billing portal',
                                    usePortal: true });
    }
    if (card === null) {
      db.prepare(`UPDATE accounts SET card_json=NULL WHERE id=?`).run(req.account.id);
    } else {
      // Accept only the safe summary fields, whatever was sent
      const safe = {
        brand: String(card.brand || 'Card').slice(0, 20),
        last4: String(card.last4 || '').replace(/\D/g, '').slice(-4),
        expMonth: parseInt(card.expMonth) || 0,
        expYear: parseInt(card.expYear) || 0,
        name: String(card.name || '').slice(0, 60),
      };
      if (safe.last4.length !== 4 || safe.expMonth < 1 || safe.expMonth > 12 || safe.expYear < 2020) {
        return res.status(400).json({ error: 'Invalid card details' });
      }
      db.prepare(`UPDATE accounts SET card_json=? WHERE id=?`).run(JSON.stringify(safe), req.account.id);
    }
  }
  const a = db.prepare(`SELECT plan, trial_ends, card_json FROM accounts WHERE id=?`).get(req.account.id);
  res.json({ plan: a.plan, trialEnds: a.trial_ends, card: a.card_json ? JSON.parse(a.card_json) : null });
});

// ── Storage quota ───────────────────────────────────────────────
// Usage is the sum of the blobs an account actually holds, so deleting photos
// and running the sweep below gives the space straight back. Add-on blocks are
// 100 GB each, matching what the pricing page promises.
const GB = 1024 * 1024 * 1024;
// The quota counts VIDEO only. A photo is compressed to roughly 350 KB on the
// way in, so a ten-person crew shooting 200 a day each takes three years to
// reach 500 GB — about $7.70 a month to hold. A cap none of them ever reach
// earns nothing and loses every comparison against unlimited photo storage.
// Video is the opposite: clips are stored as recorded, and three 50 MB clips
// per person per day is roughly 37 GB a year each. That is what fills a
// bucket, so that is what the plan limits and the add-on blocks are for.
// Derived from BANDS so the allowance a band shows and the allowance it
// enforces cannot drift apart.
const PLAN_VIDEO = Object.fromEntries(BANDS.map(b => [b.id, b.videoGB * GB]));
const STORAGE_BLOCK = 100 * GB;
// Photos and documents are unlimited on every plan. This is not a limit a
// customer can hit by working normally — it is the point at which somebody
// should look at the account. No upload is ever refused because of it.
const PLAN_FAIR_USE = { solo: 1024 * GB, crew: 5 * 1024 * GB, company: 20 * 1024 * GB, enterprise: 50 * 1024 * GB };
const VIDEO_SQL = `mime LIKE 'video/%'`;

function accountQuota(accountId) {
  const a = db.prepare(`SELECT plan, storage_blocks FROM accounts WHERE id=?`).get(accountId);
  const base = PLAN_VIDEO[(a && a.plan) || 'crew'] || PLAN_VIDEO.crew;
  return base + ((a && a.storage_blocks) || 0) * STORAGE_BLOCK;
}

// Video bytes — the ones the quota is about.
function accountUsage(accountId) {
  const row = db.prepare(`SELECT COALESCE(SUM(bytes),0) AS used FROM blobs
                          WHERE account_id=? AND ${VIDEO_SQL}`).get(accountId);
  return row ? row.used : 0;
}

// Everything else: photos and documents, reported but not capped.
function accountPhotoUsage(accountId) {
  const row = db.prepare(`SELECT COALESCE(SUM(bytes),0) AS used FROM blobs
                          WHERE account_id=? AND NOT ${VIDEO_SQL}`).get(accountId);
  return row ? row.used : 0;
}

function accountFairUse(accountId) {
  const a = db.prepare(`SELECT plan FROM accounts WHERE id=?`).get(accountId);
  return PLAN_FAIR_USE[(a && a.plan) || 'crew'] || PLAN_FAIR_USE.crew;
}

function quotaState(accountId) {
  const limit = accountQuota(accountId);
  const used = accountUsage(accountId);
  const pct = limit ? Math.min(100, Math.round((used / limit) * 1000) / 10) : 0;
  const photos = accountPhotoUsage(accountId);
  const fairUse = accountFairUse(accountId);
  return { used, limit, remaining: Math.max(0, limit - used), percent: pct,
           warn: pct >= 80, critical: pct >= 95, full: used >= limit,
           kind: 'video',
           // Unlimited, and reported so the office can see it. `fairUseOver`
           // is a flag to follow up on, never a reason to refuse an upload.
           photos, fairUse, fairUseOver: photos > fairUse };
}

app.get('/api/usage', auth, fullOnly, (req, res) => {
  const q = quotaState(req.account.id);
  const a = db.prepare(`SELECT plan, storage_blocks FROM accounts WHERE id=?`).get(req.account.id);
  const files = db.prepare(`SELECT COUNT(*) AS n FROM blobs WHERE account_id=?`).get(req.account.id);
  res.json({ ...q, plan: a.plan, blocks: a.storage_blocks || 0, files: files.n,
             blockBytes: STORAGE_BLOCK, uploads: uploadsAllowed(req.account),
             billingConfigured: stripeReady(), storage: blobStore.backend });
});

// Buying or releasing 100 GB blocks. Releasing is refused while the account is
// already using more than the smaller quota would allow.
app.post('/api/storage-blocks', auth, fullOnly, ownerOnly, async (req, res) => {
  const want = Math.max(0, Math.min(500, parseInt(req.body && req.body.blocks, 10) || 0));
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  const newLimit = (PLAN_VIDEO[a.plan] || PLAN_VIDEO.crew) + want * STORAGE_BLOCK;
  const used = accountUsage(req.account.id);
  if (used > newLimit) {
    return res.status(409).json({ error: 'That would leave the account over its limit',
                                  used, newLimit });
  }

  // With a live subscription the block count is a quantity on it, so Stripe has
  // to agree before the quota moves. Without one, this is still a local switch.
  if (stripeReady() && a.stripe_sub_id && subIsLive(a)) {
    try {
      await withAccountLock(a.id, async () => {
        const sub = await setSubscriptionItems(a.stripe_sub_id, seatsUsed(a.id), want);
        applySubscription(a.id, sub);
      });
      return res.json({ ok: true, blocks: want, billed: true, ...quotaState(req.account.id) });
    } catch (e) {
      console.error('Storage block change failed:', e.message);
      return res.status(502).json({ error: 'Stripe rejected the change: ' + e.message });
    }
  }
  if (stripeReady() && want > 0) {
    return res.status(409).json({ error: 'Start the subscription first — storage is added to it',
                                  useCheckout: true });
  }

  db.prepare(`UPDATE accounts SET storage_blocks=?, quota_notified=0 WHERE id=?`).run(want, req.account.id);
  res.json({ ok: true, blocks: want, ...quotaState(req.account.id) });
});

// Photos removed in the app leave their blobs behind. This sweeps anything
// nothing could still need, which is what makes "export and delete to free
// space" actually free space. A file is kept if anything refers to it:
//   · the saved data, searched all the way down — projects, documents, saved
//     reports' photos, and deleted projects and phases still in the trash;
//   · crew and upload-link batches not yet filed into the projects (a crew
//     video is stored before its batch is filed);
//   · restore points, so restoring one never brings back photos with no file;
//   · share links that still work, so a client's copy of a report keeps its photos.
// Anything uploaded in the last SWEEP_GRACE_DAYS is kept too: a photo's file
// goes up before the save that mentions it, and that save may be on its way.
const SWEEP_GRACE_DAYS = Number(process.env.SWEEP_GRACE_DAYS || 7);   // tests set 0
function blobIdsStillNeeded(accountId, state) {
  const keep = blobIdsInProjects(state || {});
  const addFrom = json => { try { blobIdsInProjects(JSON.parse(json)).forEach(id => keep.add(id)); } catch (e) {} };
  db.prepare(`SELECT payload FROM invite_uploads WHERE account_id=? AND applied=0`).all(accountId)
    .forEach(r => addFrom(r.payload));
  db.prepare(`SELECT data FROM snapshots WHERE account_id=?`).all(accountId).forEach(r => addFrom(r.data));
  db.prepare(`SELECT blob_ids FROM shares WHERE account_id=? AND revoked=0`).all(accountId).forEach(r => {
    try { (JSON.parse(r.blob_ids) || []).forEach(id => keep.add(String(id))); } catch (e) {}
  });
  return keep;
}

app.post('/api/blobs/sweep', auth, fullOnly, canWrite, async (req, res) => {
  const row = db.prepare(`SELECT data FROM states WHERE account_id=?`).get(req.account.id);
  if (!row) return res.json({ ok: true, removed: 0, freed: 0, skipped: 'no state saved yet' });
  let state = null;
  try { state = JSON.parse(row.data); } catch (e) { return res.status(400).json({ error: 'State unreadable' }); }

  const keep = blobIdsStillNeeded(req.account.id, state);
  const cutoff = new Date(Date.now() - SWEEP_GRACE_DAYS * 86400000).toISOString();
  const rows = db.prepare(`SELECT id, bytes, created_at FROM blobs WHERE account_id=?`).all(req.account.id);
  let removed = 0, freed = 0, failed = 0;
  for (const b of rows) {
    if (keep.has(b.id) || !(b.created_at < cutoff)) continue;
    try {
      await blobStore.del(req.account.id, b.id);
    } catch (e) {
      // Its row stays, so the next sweep tries this file again. Dropping the
      // row after a failed remote delete would strand a private object in the
      // bucket with nothing left pointing at it. The rest of the sweep still
      // runs: one stuck file does not hold up the others.
      console.error('Blob cleanup failed for account', req.account.id, '-', e.message);
      failed++;
      continue;
    }
    db.prepare(`DELETE FROM blobs WHERE account_id=? AND id=?`).run(req.account.id, b.id);
    removed++; freed += b.bytes || 0;
  }
  if (removed) db.prepare(`UPDATE accounts SET quota_notified=0 WHERE id=?`).run(req.account.id);
  if (failed) {
    return res.status(502).json({ ok: false, retryable: true, error: 'Some stored files could not be removed — try again shortly',
                                  removed, freed, failed, ...quotaState(req.account.id) });
  }
  res.json({ ok: true, removed, freed, failed: 0, ...quotaState(req.account.id) });
});

// ── Photo storage ────────────────────────────────────────────────────────────
// Pixels are objects keyed by the content hash the client computed. The state
// document keeps only metadata, so it stays small no matter how many photos an
// account holds.
//
// Two backends. With R2 credentials set, photos go to Cloudflare R2; without
// them they stay on local disk, which is what a self-hosted or LAN install
// wants. Reads try R2 first and fall back to disk, so switching a running
// server over to R2 costs nothing: old photos keep serving from disk until
// `node tools/migrate-blobs.js` moves them.
//
//   R2_ACCOUNT_ID         Cloudflare account id
//   R2_ACCESS_KEY_ID      R2 API token id
//   R2_SECRET_ACCESS_KEY  R2 API token secret
//   R2_BUCKET             bucket name
//   R2_ENDPOINT           optional override (an S3-compatible stand-in)
const BLOB_DIR = path.join(DATA_DIR, 'blobs');
fs.mkdirSync(BLOB_DIR, { recursive: true });

const R2_CFG = {
  accountId:       process.env.R2_ACCOUNT_ID || '',
  accessKeyId:     process.env.R2_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  bucket:          process.env.R2_BUCKET || '',
  endpoint:        process.env.R2_ENDPOINT || '',
};
const r2 = (R2_CFG.accessKeyId && R2_CFG.secretAccessKey && R2_CFG.bucket &&
            (R2_CFG.accountId || R2_CFG.endpoint)) ? makeR2(R2_CFG) : null;

function r2ConfigProblems() {
  const missing = [];
  if (!R2_CFG.accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!R2_CFG.secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!R2_CFG.bucket) missing.push('R2_BUCKET');
  if (!R2_CFG.accountId && !R2_CFG.endpoint) missing.push('R2_ACCOUNT_ID');
  return missing;
}

function blobPath(accountId, id) {
  return path.join(BLOB_DIR, String(accountId), id.replace(/[^a-zA-Z0-9_-]/g, '') + '.bin');
}
function blobKey(accountId, id) {
  return `blobs/${accountId}/${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

const blobStore = {
  backend: r2 ? 'r2' : 'disk',

  async put(accountId, id, buf, mime) {
    if (r2) { await r2.put(blobKey(accountId, id), buf, mime); return; }
    fs.mkdirSync(path.join(BLOB_DIR, String(accountId)), { recursive: true });
    fs.writeFileSync(blobPath(accountId, id), buf);
  },

  // R2 first, then disk. The fallback is what lets a server switch backends
  // without a maintenance window, and it costs one 404 per un-migrated photo.
  async get(accountId, id) {
    if (r2) {
      const hit = await r2.get(blobKey(accountId, id));
      if (hit) return hit;
    }
    const file = blobPath(accountId, id);
    if (fs.existsSync(file)) return fs.readFileSync(file);
    return null;
  },

  // Removes from both, because a half-migrated account can hold either.
  async del(accountId, id) {
    if (r2) await r2.del(blobKey(accountId, id));
    try { fs.unlinkSync(blobPath(accountId, id)); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  },

  // Removes every file of an account, then checks: true only when nothing of
  // it is left in R2 or on disk. A false answer is queued and retried
  // (pending_cleanup), so private photos never quietly outlive the account.
  async delAccount(accountId) {
    let clean = true;
    if (r2) {
      try {
        const keys = await r2.list(`blobs/${accountId}/`);
        for (const k of keys) { try { await r2.del(k); } catch (e) { clean = false; } }
        if ((await r2.list(`blobs/${accountId}/`)).length) clean = false;
      } catch (e) { clean = false; console.error('R2 cleanup failed for account', accountId, '-', e.message); }
    }
    const dir = path.join(BLOB_DIR, String(accountId));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    if (fs.existsSync(dir)) clean = false;
    return clean;
  },
};

// ── Health ───────────────────────────────────────────────────────────────────
// /api/ping answers "is a process listening". /api/health answers "can this
// server still do its job", which is the question a monitor actually wants
// asked. The distinction matters at 6am when crews are on site: a process that
// is up but whose disk is full accepts connections and loses photos.
//
// Two severities, and they are not the same alarm:
//
//   fail  — customers are affected right now. The endpoint returns 503, and an
//           external uptime monitor pages immediately.
//   warn  — nothing is broken yet but something will break. Still 200, because
//           a stale backup is no reason to pull the server out of rotation;
//           the watchdog is what notices these and tells you at a civil hour.
//
// The public body is deliberately thin — up/degraded/down and nothing else.
// Free disk, backup age and storage configuration are operational intelligence
// and are only returned to loopback (where the watchdog runs) or to a caller
// holding HEALTH_TOKEN.
const HEALTH_TOKEN = process.env.HEALTH_TOKEN || '';
const BACKUP_STATE = path.join(DATA_DIR, 'backup-state.json');
const BACKUP_STALE_H  = Number(process.env.BACKUP_STALE_HOURS || 36);   // nightly + slack
const RESTORE_STALE_D = Number(process.env.RESTORE_STALE_DAYS || 10);   // weekly + slack

// The probe row exists so the check can prove the database is *writable*.
// A read-only database — a full disk, a bad remount — still answers SELECTs
// perfectly well, which is exactly why read-only checks miss the outage.
db.exec(`CREATE TABLE IF NOT EXISTS health_probe (id INTEGER PRIMARY KEY, at TEXT NOT NULL)`);
try { db.prepare(`INSERT OR IGNORE INTO health_probe (id, at) VALUES (1, ?)`).run(now()); } catch (e) {}

function readBackupState() {
  try { return JSON.parse(fs.readFileSync(BACKUP_STATE, 'utf8')); } catch (e) { return null; }
}
const hoursSince = iso => (Date.now() - Date.parse(iso)) / 3600000;

// R2 is a network round trip, so the answer is held briefly. A monitor on a
// 60s interval must not turn into a paid request every minute, and a bucket
// does not usually recover within one of them either.
let _storageCache = { at: 0, result: null };
async function checkStorage() {
  if (Date.now() - _storageCache.at < 45000 && _storageCache.result) return _storageCache.result;
  let result;
  if (r2) {
    try {
      const r = await r2.check();
      result = r.ok
        ? { name: 'storage', level: 'ok', detail: `R2 bucket "${R2_CFG.bucket}" reachable` }
        : { name: 'storage', level: 'fail', detail: `R2 refused the request (${r.status}). Uploads are failing.` };
    } catch (e) {
      result = { name: 'storage', level: 'fail', detail: 'R2 unreachable: ' + e.message };
    }
  } else {
    try {
      const probe = path.join(BLOB_DIR, '.health');
      fs.writeFileSync(probe, String(Date.now()));
      fs.unlinkSync(probe);
      result = { name: 'storage', level: 'ok', detail: 'local disk writable' };
    } catch (e) {
      result = { name: 'storage', level: 'fail', detail: 'photo directory not writable: ' + e.message };
    }
  }
  _storageCache = { at: Date.now(), result };
  return result;
}

function checkDatabase() {
  try {
    db.prepare(`SELECT COUNT(*) AS n FROM accounts`).get();
    db.prepare(`UPDATE health_probe SET at=? WHERE id=1`).run(now());
    return { name: 'database', level: 'ok', detail: 'readable and writable' };
  } catch (e) {
    return { name: 'database', level: 'fail', detail: 'database unusable: ' + e.message };
  }
}

function checkDisk() {
  let st;
  try { st = fs.statfsSync(DATA_DIR); }
  catch (e) { return { name: 'disk', level: 'ok', detail: 'not measurable on this filesystem' }; }
  const free = st.bavail * st.bsize;
  const total = st.blocks * st.bsize;
  const pct = total ? (free / total) * 100 : 100;
  const human = Math.round(free / 1e9 * 10) / 10 + ' GB free of ' + Math.round(total / 1e9) + ' GB';
  // Photos arrive in bursts — a crew empties a phone at the end of a shift —
  // so "nearly full" has to fire while there is still room to absorb one.
  if (pct < 5)  return { name: 'disk', level: 'fail', detail: 'disk almost full: ' + human, free, pct };
  if (pct < 15) return { name: 'disk', level: 'warn', detail: 'disk filling: ' + human, free, pct };
  return { name: 'disk', level: 'ok', detail: human, free, pct };
}

function checkBackup() {
  const s = readBackupState();
  if (!s || !s.lastSuccess) {
    return { name: 'backup', level: 'warn',
             detail: 'no backup has ever completed — run: node tools/backup.js' };
  }
  const age = hoursSince(s.lastSuccess);
  if (age > BACKUP_STALE_H) {
    return { name: 'backup', level: 'warn',
             detail: `last backup was ${Math.round(age)}h ago (expected within ${BACKUP_STALE_H}h)`,
             lastSuccess: s.lastSuccess };
  }
  return { name: 'backup', level: 'ok', detail: `last backup ${Math.round(age)}h ago`,
           lastSuccess: s.lastSuccess, keptObjects: s.kept };
}

// A backup nobody has restored is a hope, not a backup. This is the check that
// turns it back into one.
function checkRestore() {
  const s = readBackupState();
  if (!s || !s.lastRestoreCheck) {
    return { name: 'restore', level: 'warn',
             detail: 'no backup has ever been test-restored — run: node tools/restore-check.js' };
  }
  const days = hoursSince(s.lastRestoreCheck) / 24;
  if (s.lastRestoreOk === false) {
    // 'warn', not 'fail', and the distinction is deliberate. A broken backup
    // is an emergency for the business but it is NOT an outage: the server is
    // serving customers perfectly well. Returning 503 here would have an
    // uptime monitor page for a downed site that isn't down, and a load
    // balancer pull a healthy machine out of rotation — turning a backup
    // problem into a real one. `urgent` is how it still gets escalated: the
    // watchdog treats an urgent warning as a high-priority push rather than
    // a line in the morning summary.
    return { name: 'restore', level: 'warn', urgent: true,
             detail: 'the last test restore FAILED: ' + (s.lastRestoreError || 'see the log') };
  }
  if (days > RESTORE_STALE_D) {
    return { name: 'restore', level: 'warn',
             detail: `last verified restore was ${Math.round(days)} days ago` };
  }
  return { name: 'restore', level: 'ok', detail: `restore verified ${Math.round(days)} days ago` };
}

const isLoopback = req => {
  const ip = (req.socket && req.socket.remoteAddress) || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
};

app.get('/api/health', async (req, res) => {
  const checks = [checkDatabase(), await checkStorage(), checkDisk(), checkBackup(), checkRestore(), checkMail(),
                  ...(ops ? [ops.healthCheck()] : [])];
  const failed = checks.filter(c => c.level === 'fail');
  const warned = checks.filter(c => c.level === 'warn');
  const urgent = warned.filter(c => c.urgent);
  const status = failed.length ? 'down' : warned.length ? 'degraded' : 'up';

  const trusted = isLoopback(req) ||
                  (HEALTH_TOKEN && req.query.token === HEALTH_TOKEN);
  const body = { ok: !failed.length, status };
  if (urgent.length) body.urgent = true;
  if (trusted) {
    body.checks = checks;
    body.uptimeSeconds = Math.round(process.uptime());
    body.storage = blobStore.backend;
    body.version = APP_VERSION;
  } else if (failed.length || warned.length) {
    // Enough for a human reading a status page to know who to call, without
    // telling an anonymous caller which part of the system is weak.
    body.summary = failed.length ? 'service degraded' : 'operating normally, maintenance due';
  }
  res.status(failed.length ? 503 : 200).json(body);
});

app.get('/api/blobs', auth, fullOnly, (req, res) => {
  const rows = db.prepare(`SELECT id FROM blobs WHERE account_id=?`).all(req.account.id);
  let ids = rows.map(r => r.id);
  if (req.role === 'sub') { const ok = subBlobIds(req.account.id, req.member); ids = ids.filter(id => ok.has(id)); }
  else if (isMember(req)) { const ok = memberBlobIds(req.account.id, req.member); ids = ids.filter(id => ok.has(id)); }
  res.json({ ids });
});

// ── What may be stored, and how big ─────────────────────────────────────────
// Video is an order of magnitude heavier than a photo, so it gets its own cap.
// Both are deliberately generous: a job-site clip off a modern phone is often
// 40–80MB for half a minute at 4K.
const PHOTO_MAX_BYTES = 25 * 1024 * 1024;
const VIDEO_MAX_BYTES = 200 * 1024 * 1024;
const ALLOWED_MIME = /^(image\/(jpeg|png|webp|gif|heic|heif)|video\/(mp4|quicktime|webm|x-matroska|3gpp|mpeg))$/i;

function mimeKind(mime) { return /^video\//i.test(mime || '') ? 'video' : 'photo'; }
function maxBytesFor(mime) { return mimeKind(mime) === 'video' ? VIDEO_MAX_BYTES : PHOTO_MAX_BYTES; }
function cleanMime(raw, fallback) {
  const m = String(raw || fallback || 'image/jpeg').split(';')[0].trim().slice(0, 40);
  return ALLOWED_MIME.test(m) ? m : null;
}

// Shared by the JSON and the raw upload paths so they cannot drift apart.
async function storeBlob(account, id, buf, mime, res) {
  if (!buf || !buf.length) { res.status(400).json({ error: 'Empty payload' }); return false; }
  const cap = maxBytesFor(mime);
  if (buf.length > cap) {
    res.status(413).json({
      error: `${mimeKind(mime) === 'video' ? 'Video' : 'Photo'} too large`,
      bytes: buf.length, max: cap,
    });
    return false;
  }
  // 507 rather than 400: the request is fine, there is simply no room. The app
  // keeps the file on the device and retries once space is freed or bought.
  // Photos and documents are unlimited, so only a video can be turned away.
  if (mimeKind(mime) === 'video') {
    const q = quotaState(account.id);
    if (q.used + buf.length > q.limit) {
      res.status(507).json({ error: 'Video storage full', used: q.used, limit: q.limit,
                             needed: buf.length, kind: 'video' });
      return false;
    }
  }
  // The row goes in only after the bytes are safely stored. Doing it the other
  // way round would let a failed upload count against the customer's quota and
  // leave a row pointing at nothing.
  try {
    await blobStore.put(account.id, id, buf, mime);
  } catch (e) {
    console.error('Blob store failed:', e.message);
    res.status(502).json({ error: 'Could not store the file — it is safe on the device. Try again shortly.' });
    return false;
  }
  db.prepare(`INSERT INTO blobs (id, account_id, mime, bytes, created_at) VALUES (?,?,?,?,?)`)
    .run(id, account.id, mime, buf.length, now());
  return true;
}


// Raw binary upload. Base64 inflates a payload by a third and has to be held in
// memory as a string before decoding, which a 150MB clip will not survive on a
// small box. Videos come through here; photos keep using the JSON route.
app.post('/api/blob/:id/raw',
  auth, fullOnly, canWrite,
  express.raw({ type: () => true, limit: VIDEO_MAX_BYTES + 1024 * 1024 }),
  async (req, res) => {
    const allowed = uploadsAllowed(req.account);
    if (!allowed.ok) return res.status(402).json({ error: allowed.reason, billing: true });

    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id) return res.status(400).json({ error: 'Missing id' });

    const have = db.prepare(`SELECT id FROM blobs WHERE account_id=? AND id=?`).get(req.account.id, id);
    if (have) return res.json({ ok: true, id, deduped: true });

    const mime = cleanMime(req.get('x-blob-mime') || req.get('content-type'));
    if (!mime) return res.status(415).json({ error: 'Unsupported file type' });

    if (!await storeBlob(req.account, id, req.body, mime, res)) return;
    res.json({ ok: true, id, bytes: req.body.length, kind: mimeKind(mime),
               usage: quotaState(req.account.id), stored: blobStore.backend });
  });

app.post('/api/blob', auth, fullOnly, canWrite, async (req, res) => {
  // 402 rather than 403: this is a billing state, not a permissions problem.
  // Existing photos stay readable and exportable either way.
  const allowed = uploadsAllowed(req.account);
  if (!allowed.ok) return res.status(402).json({ error: allowed.reason, billing: true });

  const b = req.body || {};
  const id = String(b.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!id) return res.status(400).json({ error: 'Missing id' });
  const data = String(b.data || '');
  if (!data) return res.status(400).json({ error: 'Missing data' });

  // already stored? the hash is the content, so there is nothing to do
  const have = db.prepare(`SELECT id FROM blobs WHERE account_id=? AND id=?`).get(req.account.id, id);
  if (have) return res.json({ ok: true, id, deduped: true });

  const buf = Buffer.from(data, 'base64');
  const mime = cleanMime(b.mime);
  if (!mime) return res.status(415).json({ error: 'Unsupported file type' });

  if (!await storeBlob(req.account, id, buf, mime, res)) return;
  res.json({ ok: true, id, bytes: buf.length, kind: mimeKind(mime),
             usage: quotaState(req.account.id), stored: blobStore.backend });
});

// Hand the page a short-lived token it can put in a <video src>.
app.get('/api/media-token', auth, fullOnly, (req, res) => {
  res.json(issueMediaToken(req.account.id, req.member && req.member.id));
});

// `fullOnly` is deliberately absent: a media token carries scope 'media', which
// is not 'full', and the token itself is the permission.
app.get('/api/blob/:id', authOrMediaToken, async (req, res) => {
  if (req.scope !== 'media' && req.scope !== 'full') {
    return res.status(403).json({ error: 'This session does not have full access' });
  }
  const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const row = db.prepare(`SELECT mime FROM blobs WHERE account_id=? AND id=?`).get(req.account.id, id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  // Same answer as a missing file, so a sub can't tell which ids exist.
  if (req.role === 'sub' && !subBlobIds(req.account.id, req.member).has(id)) {
    return res.status(404).json({ error: 'Not found' });
  }
  // A member, likewise, reads only the files in the phases they can see.
  if (isMember(req) && !memberBlobIds(req.account.id, req.member).has(id)) {
    return res.status(404).json({ error: 'Not found' });
  }
  let buf;
  try {
    buf = await blobStore.get(req.account.id, id);
  } catch (e) {
    console.error('Blob fetch failed:', e.message);
    return res.status(502).json({ error: 'Storage is unreachable right now' });
  }
  if (!buf) return res.status(404).json({ error: 'Not found' });

  const mime = row.mime || 'image/jpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  // Range support is not an optimisation for video, it is the price of entry:
  // Safari will not play a <video> whose source answers 200 to a Range request,
  // and no browser can seek without it. Served for every blob so a half-watched
  // clip resumes rather than re-downloading.
  res.setHeader('Accept-Ranges', 'bytes');

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      res.setHeader('Content-Range', `bytes */${buf.length}`);
      return res.status(416).end();
    }
    let start, end;
    if (m[1] === '') {
      // "bytes=-500" — the last 500 bytes, which is how players read an MP4's
      // moov atom when it was written at the end of the file.
      const want = Number(m[2]);
      start = Math.max(0, buf.length - want);
      end = buf.length - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? buf.length - 1 : Math.min(Number(m[2]), buf.length - 1);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= buf.length) {
      res.setHeader('Content-Range', `bytes */${buf.length}`);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${buf.length}`);
    res.setHeader('Content-Length', String(end - start + 1));
    return res.end(buf.subarray(start, end + 1));
  }

  res.setHeader('Content-Length', String(buf.length));
  res.send(buf);
});

// ── Invites: let someone upload photos without an account ────────────────────
// An invite is a signed-in user handing out one tokenised link. Opening it on a
// phone gives a plain upload page — pick from the camera roll, send. Photos land
// in invite_uploads and the app pulls them into the right phase on its next poll.
// The token is the only credential, so it is long, scoped to one project (and
// usually one phase), and expires.

function inviteBaseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

// Email is optional. With SMTP_URL set the invite is sent for you; without it,
// the app hands the user the link to send however they like. Not configuring
// email is not an error — but configuring it and having it not work is, and
// health says so instead of claiming "SMTP configured" on the strength of an
// environment variable. nodemailer is a declared dependency (the watchdog's
// email alerts use it too).
let _mailer = null;
let _mailerTried = false;
const mailState = {
  configured: !!process.env.SMTP_URL,
  ready: false,          // the SMTP server last answered a verify or took a message
  checkedAt: null,
  problem: null,         // why mail is not going out, when it is not
  lastSentAt: null,
  lastFailedAt: null,
};
// Errors from the transport can echo the connection string; never repeat
// the password in a log line or a health detail.
function scrubMailError(e) {
  let msg = String((e && e.message) || e || 'unknown error');
  const raw = process.env.SMTP_URL || '';
  try {
    const u = new URL(raw);
    if (u.password) msg = msg.split(u.password).join('***').split(decodeURIComponent(u.password)).join('***');
  } catch {}
  if (raw) msg = msg.split(raw).join('SMTP_URL');
  return msg.slice(0, 300);
}
function noteMail(ok, e) {
  const t = now();
  mailState.checkedAt = t;
  mailState.ready = ok;
  if (ok) { mailState.problem = null; } else { mailState.problem = scrubMailError(e); mailState.lastFailedAt = t; }
}
function getMailer() {
  if (_mailerTried) return _mailer;
  _mailerTried = true;
  if (!process.env.SMTP_URL) return null;
  try {
    const nodemailer = require('nodemailer');
    _mailer = nodemailer.createTransport(process.env.SMTP_URL);
  } catch (e) {
    noteMail(false, 'SMTP_URL could not be used: ' + scrubMailError(e));
    console.warn('Email disabled —', mailState.problem);
    _mailer = null;
  }
  return _mailer;
}
// Asks the SMTP server whether it will talk to us (connect, greet, log in).
async function verifyMail() {
  const mailer = getMailer();
  if (!mailer) return false;
  try { await mailer.verify(); noteMail(true); }
  catch (e) { noteMail(false, e); }
  return mailState.ready;
}
// The one way a message leaves this server. Resolves only once the SMTP
// server has accepted it for every recipient; rejects otherwise, so a caller
// can tell "sent" from "tried".
async function deliverMail(message) {
  const mailer = getMailer();
  if (!mailer) throw new Error(mailState.problem || 'email is not configured (SMTP_URL)');
  try {
    const info = await mailer.sendMail({
      from: process.env.SMTP_FROM || 'BuildLogger <no-reply@buildlog.app>', ...message });
    const rejected = (info && info.rejected) || [];
    if (rejected.length || !info || !(info.accepted || []).length) {
      throw new Error('the SMTP server refused ' + (rejected.length ? rejected.length + ' recipient(s)' : 'the message'));
    }
    noteMail(true);
    mailState.lastSentAt = mailState.checkedAt;
    return info;
  } catch (e) {
    noteMail(false, e);
    throw new Error(mailState.problem);
  }
}
// Mail as reported by /api/health. Unconfigured is fine (links are shown to
// copy); configured but failing is a warning — nothing is lost, but invites
// and alerts the owner believes went out did not.
function checkMail() {
  if (!mailState.configured) return { name: 'mail', level: 'ok', detail: 'not configured — invite links are shown to copy' };
  if (mailState.problem) return { name: 'mail', level: 'warn', detail: 'email not going out: ' + mailState.problem,
                                  checkedAt: mailState.checkedAt, lastSentAt: mailState.lastSentAt };
  if (!mailState.ready) return { name: 'mail', level: 'ok', detail: 'SMTP not checked yet' };
  return { name: 'mail', level: 'ok', detail: 'SMTP server accepting mail',
           checkedAt: mailState.checkedAt, lastSentAt: mailState.lastSentAt };
}

async function sendInviteEmail(to, name, link, target, company) {
  const mailer = getMailer();
  if (!mailer) return false;
  const text = [
    `Hi ${name},`, '',
    `${company} needs job site photos for ${target}.`, '',
    link, '',
    'Open that on your phone, tap Choose Photos, pick them from your camera roll and send.',
    'No app to install and no account to make.', '',
  ].join('\n');
  try {
    await deliverMail({
      to, subject: `Photos needed: ${target}`, text,
    });
    return true;
  } catch (e) {
    console.warn('Invite email failed:', e.message);
    return false;
  }
}

// The owner is told a seat was bought for them, in money and in plain words,
// with the way back out in the same message. A charge nobody saw coming is the
// one that ends up as a chargeback and a bad review.
// Nobody is billed for a person they did not hire, but a bill that moves on
// its own still deserves a sentence before the invoice rather than after it.
// The headcount the last invoice went out on, recovered from the count now
// and how many have joined since — so the email can tell whether this change
// moved the account onto a different tier.
const was = (a, people) => Math.max(1, people - (a.__added || 0));

async function sendSeatChangeEmail(a, added, wasTotal, nowTotal) {
  const mailer = getMailer();
  a = { ...a, __added: added };
  if (!mailer || !a.email || !added) return false;
  const people = seatsUsed(a.id);
  const text = [
    `Hi ${a.name || 'there'},`, '',
    `${added} ${added === 1 ? 'person has' : 'people have'} started using BuildLogger on your account.`,
    `That takes you to ${people} ${people === 1 ? 'person' : 'people'}, so your next invoice goes`,
    `from $${wasTotal} to $${nowTotal} a month, prorated from the day each of them started.`, '',
    `Nobody was asked to wait while this was sorted out — they were working the same day.`, '',
    ...(priceFor(people).tier.id !== priceFor(was(a, people)).tier.id
      ? [`That also moved you onto ${priceFor(people).tier.name}, which is cheaper per person`,
         `than where you were. We do that for you — there is nothing to pick.`, '']
      : []),
    `People get cheaper as the account grows: the next one after this costs`,
    `$${nextSeatPrice(people)} a month${priceFor(people).above
      ? `, and at ${TIER_STARTS[priceFor(people).tierIndex + 1]} people you move onto `
        + `${priceFor(people).above.tier.name} and they get cheaper again`
      : ''}.`, '',
    `If somebody should not be on the account, take them off in Your Team and the`,
    `bill comes straight back down.`, '',
    'BuildLogger',
  ].join('\n');
  try {
    await deliverMail({
      to: a.email,
      subject: `${added} ${added === 1 ? 'person' : 'people'} added — your next invoice is $${nowTotal}`,
      text,
    });
    return true;
  } catch (e) {
    console.warn('Seat change email failed:', e.message);
    return false;
  }
}

// Joining the team is a different message from "send me photos": this one ends
// in a login the person keeps.
async function sendJoinEmail(to, name, link, company, role) {
  const mailer = getMailer();
  if (!mailer) return false;
  const what = role === 'sub'
    ? `${company} has given you access to job photos on BuildLogger.`
    : `${company} has set you up with your own BuildLogger sign-in.`;
  const text = [
    `Hi ${name || 'there'},`, '', what, '',
    'Open this link and pick a password:', link, '',
    'After that you sign in with your own email address and password.', '',
  ].join('\n');
  try {
    await deliverMail({
      to, subject: `Your BuildLogger sign-in for ${company}`, text,
    });
    return true;
  } catch (e) {
    console.warn('Join email failed:', e.message);
    return false;
  }
}

app.post('/api/invites', auth, fullOnly, canWrite, async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  if (!email.includes('@')) return res.status(400).json({ error: 'A valid email is required' });
  if (!b.projectId) return res.status(400).json({ error: 'Missing project' });
  if (isMember(req) && memberLevel(req.account.id, req.member, b.projectId, b.phaseId) !== 'upload') {
    return res.status(403).json({ error: 'You need Upload access to that job to send an upload link' });
  }

  const days = Math.min(365, Math.max(1, parseInt(b.expiresDays, 10) || 30));
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + days * 86400000).toISOString();

  db.prepare(`INSERT INTO invites
      (account_id, token, email, name, project_id, project_name, phase_id, phase_name, expires_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(req.account.id, token, email, String(b.name || '').slice(0, 80),
         String(b.projectId), String(b.projectName || '').slice(0, 120),
         b.phaseId ? String(b.phaseId) : null, b.phaseName ? String(b.phaseName).slice(0, 120) : null,
         expiresAt, now());

  const link = `${inviteBaseUrl(req)}/invite?t=${token}`;
  const target = b.phaseName ? `${b.projectName} — ${b.phaseName}` : (b.projectName || 'your project');
  const emailed = await sendInviteEmail(email, b.name || email.split('@')[0], link, target, req.account.company);

  res.json({ ok: true, token, link, emailed, expiresAt });
});

app.get('/api/invites', auth, fullOnly, canWrite, (req, res) => {
  const rows = db.prepare(
    `SELECT id, email, name, project_id, project_name, phase_id, phase_name, expires_at, created_at, revoked, used_count
       FROM invites WHERE account_id=?
      ORDER BY id DESC LIMIT 100`).all(req.account.id);
  res.json({ invites: isMember(req)
    ? rows.filter(r => memberLevel(req.account.id, req.member, r.project_id, r.phase_id) !== 'none')
    : rows });
});

app.post('/api/invites/:id/revoke', auth, fullOnly, canWrite, (req, res) => {
  // A team member may turn off only links they could have sent: Upload on
  // that job (and phase).
  if (isMember(req)) {
    const inv = db.prepare(`SELECT project_id, phase_id FROM invites WHERE account_id=? AND id=?`)
      .get(req.account.id, Number(req.params.id));
    if (!inv || memberLevel(req.account.id, req.member, inv.project_id, inv.phase_id) !== 'upload') {
      return res.status(404).json({ error: 'No such link' });
    }
  }
  db.prepare(`UPDATE invites SET revoked=1 WHERE account_id=? AND id=?`).run(req.account.id, Number(req.params.id));
  res.json({ ok: true });
});

// ── The invite link itself (no session — the token is the credential) ────────
function inviteByToken(token) {
  const row = db.prepare(`SELECT * FROM invites WHERE token=?`).get(String(token || ''));
  if (!row) return null;
  if (row.revoked) return null;
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) return null;
  return row;
}

// ── Approval links ──────────────────────────────────────────────────────────
// A report, sent to the person who has to accept it. They open a link on their
// phone, read the document, and press Approve; their name and the time are
// recorded against it and print on the page from then on.
//
// What the link can reach is deliberately tiny: ONE report, as it was rendered
// when it was shared, plus exactly the photos that appear in it. It carries no
// session, cannot see the account, cannot list anything, and dies when the
// owner revokes it or when it expires.
const SHARE_TTL_DAYS = 30;
const SHARE_HTML_MAX = 4 * 1024 * 1024;

// The document is written by the account owner, but it is served on our origin
// to someone who did not write it, so everything that could execute comes out.
function scrubShareHTML(html) {
  return String(html || '')
    .replace(/<\s*(script|iframe|object|embed|link|meta|base|form)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|iframe|object|embed|link|meta|base|form)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '')
    .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '')
    .replace(/(href|src|xlink:href)\s*=\s*("|')?\s*javascript:[^"'>\s]*/gi, '$1="#"')
    .slice(0, SHARE_HTML_MAX);
}

function shareByToken(token) {
  const row = db.prepare(`SELECT * FROM shares WHERE token=?`).get(String(token || ''));
  if (!row) return null;
  if (row.revoked) return null;
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) return null;
  return row;
}

function sharePublic(row, origin) {
  return {
    token: row.token,
    url: (origin || '') + '/r/' + row.token,
    projectId: row.project_id, reportId: row.report_id,
    title: row.title, projectName: row.project_name,
    createdAt: row.created_at, expiresAt: row.expires_at,
    viewedAt: row.viewed_at, views: row.view_count,
    approvedAt: row.approved_at, approvedName: row.approved_name || '',
    approvedNote: row.approved_note || '',
    revoked: !!row.revoked,
  };
}

function originOf(req) {
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  return proto + '://' + req.get('host');
}

// Sharing a report again replaces the old link rather than leaving a second
// one alive: one report, one link, so revoking means something.
app.post('/api/reports/share', auth, fullOnly, canWrite, (req, res) => {
  const b = req.body || {};
  const projectId = String(b.projectId || '').slice(0, 64);
  const reportId = String(b.reportId || '').slice(0, 64);
  if (!projectId || !reportId) return res.status(400).json({ error: 'Which report?' });
  if (isMember(req) && memberLevel(req.account.id, req.member, projectId) === 'none') {
    return res.status(403).json({ error: 'You do not have access to that job' });
  }
  const html = scrubShareHTML(b.html);
  if (!html) return res.status(400).json({ error: 'Nothing to share' });
  // The document's stylesheet travels with it. It comes from our own app, but
  // it is still served to someone else's browser, so nothing that can fetch
  // or execute survives.
  const css = String(b.css || '')
    .replace(/@import[^;]*;/gi, '')
    .replace(/expression\s*\(/gi, '')
    .replace(/url\(\s*["']?\s*(?!data:)[a-z]+:\/\/[^)]*\)/gi, 'none')
    .slice(0, 400 * 1024);
  if (String(b.html || '').length > SHARE_HTML_MAX) {
    return res.status(413).json({ error: 'That report is too large to share as a link' });
  }
  // Only the photos that are actually in this document can be fetched through
  // the link, so a share can never be used to walk the account's library.
  // The list the app sends is checked, not trusted: an id has to appear in
  // the document itself (data-blob="…"), be a file of this account, and —
  // for a team member — be a file they may open themselves.
  const ids = Array.isArray(b.blobIds) ? b.blobIds : [];
  const inDoc = new Set();
  html.replace(/data-blob="([A-Za-z0-9_-]+)"/g, (m, id) => { inDoc.add(id); return m; });
  const mayOpen = isMember(req) ? memberBlobIds(req.account.id, req.member) : null;
  const ofAccount = db.prepare(`SELECT 1 FROM blobs WHERE account_id=? AND id=?`);
  const blobIds = [...new Set(ids.map(x => String(x).replace(/[^a-zA-Z0-9_-]/g, ''))
    .filter(Boolean))]
    .filter(id => inDoc.has(id) && (!mayOpen || mayOpen.has(id)) && !!ofAccount.get(req.account.id, id))
    .slice(0, 400);
  const days = Math.max(1, Math.min(365, parseInt(b.days, 10) || SHARE_TTL_DAYS));
  const token = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + days * 86400000).toISOString();

  db.prepare(`DELETE FROM shares WHERE account_id=? AND project_id=? AND report_id=?`)
    .run(req.account.id, projectId, reportId);
  db.prepare(`INSERT INTO shares (account_id, token, project_id, report_id, title,
      project_name, html, css, blob_ids, expires_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(req.account.id, token, projectId, reportId,
         String(b.title || 'Report').slice(0, 160),
         String(b.projectName || '').slice(0, 160),
         html, css, JSON.stringify(blobIds), expires, now());
  const row = db.prepare(`SELECT * FROM shares WHERE token=?`).get(token);
  res.json({ ok: true, ...sharePublic(row, originOf(req)) });
});

// Every link this account has out, so the app can show what has been opened
// and what has been approved.
// A team member sees only the links for jobs they can see.
app.get('/api/shares', auth, fullOnly, canWrite, (req, res) => {
  let rows = db.prepare(`SELECT * FROM shares WHERE account_id=? AND revoked=0
                           ORDER BY created_at DESC LIMIT 500`).all(req.account.id);
  if (isMember(req)) rows = rows.filter(r => memberLevel(req.account.id, req.member, r.project_id) !== 'none');
  const origin = originOf(req);
  res.json({ shares: rows.map(r => sharePublic(r, origin)) });
});

app.post('/api/shares/:token/revoke', auth, fullOnly, canWrite, (req, res) => {
  const t = String(req.params.token || '');
  const row = db.prepare(`SELECT * FROM shares WHERE token=? AND account_id=?`)
    .get(t, req.account.id);
  // Same answer as a missing link for a job the member cannot see.
  if (!row || (isMember(req) && memberLevel(req.account.id, req.member, row.project_id) === 'none')) {
    return res.status(404).json({ error: 'No such link' });
  }
  db.prepare(`UPDATE shares SET revoked=1 WHERE id=?`).run(row.id);
  res.json({ ok: true });
});

// ── What the person with the link can do ────────────────────────────────────
// The policy pages the App Store and Google Play listings link to, at short
// addresses. The files are plain pages in public/; the apps open these in the
// phone's browser (openLegalPage in index.html).
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'terms.html')));

app.get('/r/:token', (req, res) => {
  // The document on this page was written by someone else's account. The
  // scrub on the way in removes anything executable; this makes sure that
  // even if something slipped through, the browser will not run it.
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; " +
    "form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(__dirname, 'public', 'approve.html'));
});

app.get('/api/share/:token', (req, res) => {
  const row = shareByToken(req.params.token);
  if (!row) return res.status(404).json({ error: 'This link has expired or been turned off.' });
  const acct = db.prepare(`SELECT company FROM accounts WHERE id=?`).get(row.account_id);
  db.prepare(`UPDATE shares SET view_count=view_count+1, viewed_at=? WHERE id=?`)
    .run(now(), row.id);
  res.json({
    ok: true,
    company: acct ? acct.company : '',
    title: row.title, projectName: row.project_name, html: row.html, css: row.css || '',
    approvedAt: row.approved_at, approvedName: row.approved_name || '',
    approvedNote: row.approved_note || '',
  });
});

app.get('/api/share/:token/blob/:id', async (req, res) => {
  const row = shareByToken(req.params.token);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  let allowed = [];
  try { allowed = JSON.parse(row.blob_ids) || []; } catch (e) {}
  if (!allowed.includes(id)) return res.status(404).json({ error: 'Not found' });
  const meta = db.prepare(`SELECT mime FROM blobs WHERE account_id=? AND id=?`)
    .get(row.account_id, id);
  if (!meta) return res.status(404).json({ error: 'Not found' });
  let buf;
  try { buf = await blobStore.get(row.account_id, id); }
  catch (e) { return res.status(502).json({ error: 'Storage is unreachable right now' }); }
  if (!buf) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Content-Type', meta.mime || 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.end(buf);
});

app.post('/api/share/:token/approve', (req, res) => {
  const row = shareByToken(req.params.token);
  if (!row) return res.status(404).json({ error: 'This link has expired or been turned off.' });
  if (row.approved_at) {
    return res.status(409).json({ error: 'This report has already been approved.',
                                  approvedAt: row.approved_at, approvedName: row.approved_name });
  }
  const name = String((req.body && req.body.name) || '').trim().slice(0, 120);
  if (name.length < 2) return res.status(400).json({ error: 'Please type your name.' });
  const note = String((req.body && req.body.note) || '').trim().slice(0, 600);
  const at = now();
  db.prepare(`UPDATE shares SET approved_at=?, approved_name=?, approved_note=? WHERE id=?`)
    .run(at, name, note, row.id);
  res.json({ ok: true, approvedAt: at, approvedName: name, approvedNote: note });
});

app.get('/invite', (req, res) => res.sendFile(path.join(__dirname, 'public', 'invite.html')));

app.get('/api/invite/:token', (req, res) => {
  const inv = inviteByToken(req.params.token);
  if (!inv) return res.status(404).json({ error: 'This upload link has expired or been turned off.' });
  const acct = db.prepare(`SELECT company FROM accounts WHERE id=?`).get(inv.account_id);
  res.json({
    ok: true, name: inv.name, company: acct ? acct.company : '',
    projectName: inv.project_name, phaseName: inv.phase_name, expiresAt: inv.expires_at,
  });
});

const INVITE_UPLOAD_LIMIT = 40 * 1024 * 1024; // per submission

app.post('/api/invite/:token/photos', (req, res) => {
  const inv = inviteByToken(req.params.token);
  if (!inv) return res.status(404).json({ error: 'This upload link has expired or been turned off.' });

  const photos = (req.body && req.body.photos) || [];
  if (!Array.isArray(photos) || !photos.length) return res.status(400).json({ error: 'No photos received' });

  const clean = photos.slice(0, 60).map(p => ({
    src:   String(p.src || ''),
    name:  String(p.name || 'photo.jpg').slice(0, 120),
    date:  String(p.date || '').slice(0, 40),
    size:  String(p.size || '').slice(0, 20),
    bytes: Number(p.bytes) || 0,
  })).filter(p => p.src.startsWith('data:image/'));
  if (!clean.length) return res.status(400).json({ error: 'No usable images in that upload' });

  const payload = JSON.stringify({
    projectId: inv.project_id, phaseId: inv.phase_id,
    uploader: String((req.body && req.body.uploader) || inv.name || inv.email).slice(0, 80),
    photos: clean,
  });
  if (payload.length > INVITE_UPLOAD_LIMIT) {
    return res.status(413).json({ error: 'That batch is too large — send fewer photos at a time.' });
  }

  db.prepare(`INSERT INTO invite_uploads (account_id, invite_id, payload, created_at) VALUES (?,?,?,?)`)
    .run(inv.account_id, inv.id, payload, now());
  db.prepare(`UPDATE invites SET used_count = used_count + 1, last_used_at = ? WHERE id = ?`).run(now(), inv.id);

  res.json({ ok: true, received: clean.length });
});


// ── App side: pull uploads in, acknowledge once merged ───────────────────────
app.get('/api/invite-uploads', auth, fullOnly, canWrite, (req, res) => {
  const rows = db.prepare(
    `SELECT id, payload, created_at FROM invite_uploads
      WHERE account_id=? AND applied=0 ORDER BY id ASC LIMIT 20`).all(req.account.id);
  const uploads = rows.map(r => {
    let d = {};
    try { d = JSON.parse(r.payload); } catch (e) {}
    return { id: r.id, createdAt: r.created_at, projectId: d.projectId, phaseId: d.phaseId,
             uploader: d.uploader || '', photos: d.photos || [] };
  });
  res.json({ uploads: isMember(req)
    ? uploads.filter(u => memberLevel(req.account.id, req.member, u.projectId, u.phaseId) === 'upload')
    : uploads });
});

app.post('/api/invite-uploads/ack', auth, fullOnly, canWrite, (req, res) => {
  let ids = ((req.body && req.body.ids) || []).filter(n => Number.isInteger(n));
  if (isMember(req) && ids.length) {
    // Only uploads this member could have filed may be marked as filed.
    const get = db.prepare(`SELECT payload FROM invite_uploads WHERE account_id=? AND id=?`);
    ids = ids.filter(id => {
      const r = get.get(req.account.id, id);
      let d = {}; try { d = JSON.parse(r ? r.payload : '{}'); } catch (e) {}
      return !!r && memberLevel(req.account.id, req.member, d.projectId, d.phaseId) === 'upload';
    });
  }
  if (ids.length) {
    const q = db.prepare(`UPDATE invite_uploads SET applied=1 WHERE account_id=? AND id=?`);
    ids.forEach(id => q.run(req.account.id, id));
  }
  // applied uploads are already inside the customer's state — don't keep a second copy
  db.prepare(`DELETE FROM invite_uploads WHERE applied=1 AND created_at < ?`)
    .run(new Date(Date.now() - 7 * 86400000).toISOString());
  res.json({ ok: true, acked: ids.length });
});

// ── Admin API ────────────────────────────────────────────────────────────────
function accountStats(accountId) {
  const row = db.prepare(`SELECT data, updated_at FROM states WHERE account_id=?`).get(accountId);
  if (!row) return { hasData: false };
  try {
    const s = JSON.parse(row.data);
    return {
      hasData: true, updatedAt: row.updated_at, bytes: row.data.length,
      projects: (s.projects || []).length, quotes: (s.quotes || []).length,
      leads: (s.leads || []).length, invoices: (s.invoices || []).length,
      timeEntries: (s.timeEntries || []).length,
    };
  } catch (e) { return { hasData: true, corrupt: true }; }
}


app.get('/api/admin/accounts', auth, fullOnly, adminOnly, (req, res) => {
  const accounts = db.prepare(`SELECT id, company, name, email, role, created_at, last_seen, plan, trial_ends, card_json FROM accounts ORDER BY created_at DESC`).all();
  res.json({ accounts: accounts.map(a => ({ ...a, hasCard: !!a.card_json, card_json: undefined, stats: accountStats(a.id) })) });
});

app.get('/api/admin/accounts/:id', auth, fullOnly, adminOnly, (req, res) => {
  const acct = db.prepare(`SELECT id, company, name, email, role, created_at, last_seen, plan, trial_ends, card_json FROM accounts WHERE id=?`).get(req.params.id);
  if (acct) { acct.card = acct.card_json ? JSON.parse(acct.card_json) : null; delete acct.card_json; }
  if (!acct) return res.status(404).json({ error: 'Account not found' });
  const state = db.prepare(`SELECT data, updated_at FROM states WHERE account_id=?`).get(acct.id);
  const snapshots = db.prepare(`SELECT id, reason, created_at, LENGTH(data) AS bytes FROM snapshots WHERE account_id=? ORDER BY created_at DESC`).all(acct.id);
  res.json({
    account: acct, stats: accountStats(acct.id),
    state: state ? JSON.parse(state.data) : null, updatedAt: state ? state.updated_at : null,
    snapshots,
  });
});

// Admin correction: overwrite an account's state (previous state is snapshotted first)
app.put('/api/admin/accounts/:id/state', auth, fullOnly, adminOnly, (req, res) => {
  const acct = db.prepare(`SELECT id FROM accounts WHERE id=?`).get(req.params.id);
  if (!acct) return res.status(404).json({ error: 'Account not found' });
  const prev = db.prepare(`SELECT data FROM states WHERE account_id=?`).get(acct.id);
  if (prev) takeSnapshot(acct.id, prev.data, 'before-admin-edit');
  const data = JSON.stringify(req.body || {});
  if (prev) db.prepare(`UPDATE states SET data=?, updated_at=? WHERE account_id=?`).run(data, now(), acct.id);
  else db.prepare(`INSERT INTO states (account_id, data, updated_at) VALUES (?,?,?)`).run(acct.id, data, now());
  res.json({ ok: true, savedAt: now() });
});

app.get('/api/admin/accounts/:id/snapshots/:sid', auth, fullOnly, adminOnly, (req, res) => {
  const snap = db.prepare(`SELECT * FROM snapshots WHERE id=? AND account_id=?`).get(req.params.sid, req.params.id);
  if (!snap) return res.status(404).json({ error: 'Snapshot not found' });
  res.json({ id: snap.id, reason: snap.reason, createdAt: snap.created_at, data: JSON.parse(snap.data) });
});

// Recovery: restore an account to a snapshot (current state snapshotted first)
app.post('/api/admin/accounts/:id/restore/:sid', auth, fullOnly, adminOnly, (req, res) => {
  const snap = db.prepare(`SELECT * FROM snapshots WHERE id=? AND account_id=?`).get(req.params.sid, req.params.id);
  if (!snap) return res.status(404).json({ error: 'Snapshot not found' });
  const prev = db.prepare(`SELECT data FROM states WHERE account_id=?`).get(snap.account_id);
  if (prev) takeSnapshot(snap.account_id, prev.data, 'before-restore');
  if (prev) db.prepare(`UPDATE states SET data=?, updated_at=? WHERE account_id=?`).run(snap.data, now(), snap.account_id);
  else db.prepare(`INSERT INTO states (account_id, data, updated_at) VALUES (?,?,?)`).run(snap.account_id, snap.data, now());
  res.json({ ok: true, restoredFrom: snap.created_at });
});

// Support: set a temporary password for a customer who's locked out
app.post('/api/admin/accounts/:id/reset-password', auth, fullOnly, adminOnly, (req, res) => {
  const acct = db.prepare(`SELECT id FROM accounts WHERE id=?`).get(req.params.id);
  if (!acct) return res.status(404).json({ error: 'Account not found' });
  const temp = crypto.randomBytes(6).toString('base64url');
  db.prepare(`UPDATE accounts SET pass_hash=? WHERE id=?`).run(bcrypt.hashSync(temp, 10), acct.id);
  db.prepare(`DELETE FROM sessions WHERE account_id=?`).run(acct.id); // sign out everywhere
  res.json({ ok: true, tempPassword: temp });
});

// Full account backup download
app.get('/api/admin/accounts/:id/export', auth, fullOnly, adminOnly, (req, res) => {
  const acct = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.params.id);
  if (!acct) return res.status(404).json({ error: 'Account not found' });
  const state = db.prepare(`SELECT data FROM states WHERE account_id=?`).get(acct.id);
  res.setHeader('Content-Disposition', `attachment; filename="buildlog-${acct.email}-${new Date().toISOString().split('T')[0]}.json"`);
  res.json({ exportedAt: now(), app: 'BuildLog', account: publicUser(acct), ...(state ? JSON.parse(state.data) : {}) });
});

// Everything an account owns, gone: its subscription, its photos and files,
// and every row that points at it. Foreign keys are enforced, so the rows go
// child-first and the account last — the old admin delete missed members and
// share links, which made any account with a team impossible to remove. The
// subscription is cancelled outright, not at period end: nobody is left to use
// what they would be paying for.
const ACCOUNT_TABLES = ['sessions', 'snapshots', 'states', 'blobs', 'shares',
  'invite_uploads', 'invites', 'members', 'checkout_attempts'];
async function purgeAccount(id) {
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(id);
  if (!a) return false;
  // Any subscription on file is cancelled, or the debt is recorded — even when
  // the prices are not configured (or the key is missing) right now.
  if (a.stripe_sub_id) {
    const done = stripe ? await cancelStripeSub(a.stripe_sub_id) : 'Stripe key not configured';
    if (done !== true) {
      // The account is still deleted, as asked; the cancellation is owed and retried.
      queueCleanup('stripe-cancel', a.stripe_sub_id, `account ${id} <${a.email}>`, done);
    }
  }
  // A checkout page still open for a deleted account must not be payable.
  if (stripe) {
    try { await withAccountLock(id, () => closeOpenAttempt(id)); }
    catch (e) { console.error('Could not close checkout page for deleted account', id, '-', e.message); }
  }
  if (!(await blobStore.delAccount(id))) queueCleanup('blobs', String(id), `account ${id} <${a.email}>`, 'files left after delete');
  db.exec('BEGIN');
  try {
    for (const t of ACCOUNT_TABLES) db.prepare(`DELETE FROM ${t} WHERE account_id=?`).run(id);
    db.prepare(`DELETE FROM accounts WHERE id=?`).run(id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return true;
}

// true when the subscription is cancelled (or Stripe has no record of it);
// otherwise the error message.
async function cancelStripeSub(subId) {
  try {
    const sub = await stripe.subscriptions.retrieve(subId);
    if (sub.status === 'canceled') return true;
    await stripe.subscriptions.cancel(subId);
    return true;
  } catch (e) {
    if (e && e.code === 'resource_missing') return true;
    return String((e && e.message) || e);
  }
}

function queueCleanup(kind, ref, detail, error) {
  db.prepare(`INSERT INTO pending_cleanup (kind, ref, detail, created_at, attempts, last_try, last_error)
              VALUES (?,?,?,?,1,?,?)`).run(kind, String(ref), detail || '', now(), now(), String(error || ''));
  console.error(`Cleanup owed (${kind} ${ref}, ${detail}): ${error} — will retry`);
}

// Hourly, and once shortly after start: everything still owed is tried again
// and removed from the list only when it is confirmed done.
async function retryPendingCleanup() {
  let rows = [];
  try { rows = db.prepare(`SELECT * FROM pending_cleanup ORDER BY id`).all(); } catch (e) { return; }
  for (const r of rows) {
    if (r.kind === 'seat-sync') continue;   // retried by retrySeatSyncs
    let result;
    if (r.kind === 'stripe-cancel') result = stripe ? await cancelStripeSub(r.ref) : 'Stripe key not configured';
    else if (r.kind === 'blobs') result = (await blobStore.delAccount(Number(r.ref))) ? true : 'files still present';
    else result = true;
    if (result === true) {
      db.prepare(`DELETE FROM pending_cleanup WHERE id=?`).run(r.id);
      console.log(`Cleanup done: ${r.kind} ${r.ref} (${r.detail})`);
    } else {
      db.prepare(`UPDATE pending_cleanup SET attempts=attempts+1, last_try=?, last_error=? WHERE id=?`)
        .run(now(), String(result), r.id);
    }
  }
}
const _cleanupRetry = setInterval(() => { retryPendingCleanup().catch(() => {}); }, 60 * 60 * 1000);
if (_cleanupRetry.unref) _cleanupRetry.unref();
setTimeout(() => { retryPendingCleanup().catch(() => {}); }, 60 * 1000).unref?.();

app.delete('/api/admin/accounts/:id', auth, fullOnly, adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.account.id) return res.status(400).json({ error: "You can't delete your own admin account" });
  await purgeAccount(id);
  res.json({ ok: true });
});

// Deleting your own account from inside the app, which the App Store and
// Google Play both require of any app you can sign up in. The password is
// asked again so a phone left unlocked can't be used to wipe a company.
//   owner  → the whole company account and everything in it
//   member → only their own sign-in; the owner's projects are not theirs
app.post('/api/account/delete', auth, fullOnly, async (req, res) => {
  const password = textOnly((req.body || {}).password);
  if (req.member) {
    if (!req.member.pass_hash || !bcrypt.compareSync(password, req.member.pass_hash)) {
      return res.status(401).json({ error: 'That password is not right' });
    }
    db.prepare(`DELETE FROM sessions WHERE member_id=?`).run(req.member.id);
    db.prepare(`DELETE FROM members WHERE id=?`).run(req.member.id);
    console.log(`Member ${req.member.id} deleted their own sign-in on account ${req.account.id}`);
    syncSeats(req.account.id);
    return res.json({ ok: true, deleted: 'member' });
  }
  const a = db.prepare(`SELECT * FROM accounts WHERE id=?`).get(req.account.id);
  if (a.role === 'admin') return res.status(400).json({ error: "The admin account can't be deleted from the app" });
  if (!bcrypt.compareSync(password, a.pass_hash)) {
    return res.status(401).json({ error: 'That password is not right' });
  }
  await purgeAccount(a.id);
  console.log(`Account ${a.id} deleted by its owner`);
  res.json({ ok: true, deleted: 'account' });
});

// Once a day, tell owners whose headcount has moved what their next invoice
// will be. Nothing is charged here — the charge follows the people — but a
// bill that changes on its own should never be the first anyone hears of it.
const SEAT_NOTICE_MS = 24 * 60 * 60 * 1000;
async function sweepSeatNotices() {
  let rows = [];
  try { rows = db.prepare(`SELECT * FROM accounts WHERE people_added_since IS NOT NULL`).all(); }
  catch (e) { return; }
  for (const a of rows) {
    try {
      const now = seatsUsed(a.id);
      const was = a.billed_people == null ? now : a.billed_people;
      if (now <= was) continue;
      // One note per change, not one a day until the invoice.
      if (a.people_notified_at && Date.parse(a.people_notified_at) >= Date.parse(a.people_added_since)) continue;
      // Marked as told only once the email actually went: a failed send (or no
      // email service yet) is tried again on the next daily pass.
      if (await sendSeatChangeEmail(a, now - was, priceFor(was).total, priceFor(now).total)) {
        db.prepare(`UPDATE accounts SET people_notified_at=? WHERE id=?`)
          .run(new Date().toISOString(), a.id);
      }
    } catch (e) { /* next account */ }
  }
}
const _seatSweep = setInterval(() => { sweepSeatNotices().catch(() => {}); }, SEAT_NOTICE_MS);
if (_seatSweep.unref) _seatSweep.unref();

// Last in line: anything a handler threw or rejected with. One request fails;
// the process and everyone else's requests carry on. Body-parser errors keep
// their own status (a malformed JSON body is the caller's 400, not ours).
app.use((err, req, res, next) => {
  const status = Number(err && (err.status || err.statusCode)) || 500;
  if (status >= 500) console.error('Request failed:', req.method, req.path, '-', (err && err.stack) || err);
  if (res.headersSent) return next(err);
  res.status(status >= 400 && status < 600 ? status : 500)
     .json({ error: status >= 500 ? 'Something went wrong on the server — try again' : 'Bad request' });
});

// Scheduled backup / restore drill / watchdog on this same runtime and disk
// (tools/start-operations.js). Off unless NODE_ENV=production or
// OPS_SCHEDULER=on. Email alerts go through deliverMail, which resolves only
// once the SMTP server accepted the message, so an alert stays queued until
// it is really delivered. ntfy is added by the hook when NTFY_TOPIC is set.
let ops = null;
function startOps() {
  const alertTo = process.env.ALERT_EMAIL || '';
  ops = require('./tools/start-operations').startOperations({
    dataDir: DATA_DIR,
    alert: alertTo
      ? msg => deliverMail({ to: alertTo, subject: (msg.urgent ? '[URGENT] ' : '') + msg.subject, text: msg.text })
      : undefined,
  });
  if (ops) {
    process.once('SIGTERM', async () => {
      try { await ops.stop(); } catch (e) { console.error('scheduler stop failed:', e.message); }
      process.exit(0);
    });
  }
}

app.listen(PORT, () => {
  startOps();
  console.log(`BuildLog server running → http://localhost:${PORT}`);
  console.log(`Admin dashboard        → http://localhost:${PORT}/admin`);
  console.log('Pricing                → ' +
              TIERS.map((t, i) => {
                const r = tierRange(i);
                return `${t.name} $${t.fee}+$${t.rate} ` +
                       `(${r.from}${r.to === Infinity ? '+' : '–' + r.to})`;
              }).join(', ') + ' — cheapest tier chosen for you, no cap, nobody blocked');
  if (process.env.SMTP_URL) {
    // Proved rather than assumed, like R2 below: a wrong host or password
    // should show at boot and in /api/health, not as invites nobody got.
    verifyMail().then(ok => console.log(ok
      ? 'Invite email           → SMTP verified'
      : 'Invite email           → SMTP NOT WORKING — ' + mailState.problem + ' (links still work)'));
  } else {
    console.log('Invite email           → not configured (set SMTP_URL to email invites; links still work)');
  }
  if (r2) {
    console.log(`Photo storage          → Cloudflare R2, bucket "${R2_CFG.bucket}"`);
    // Proved rather than assumed: bad credentials should surface at boot, not
    // on a customer's first upload.
    r2.check().then(r => {
      if (r.ok) console.log('R2 credentials         → verified');
      else console.error(`R2 credentials         → FAILED (${r.status}). Photos will not save. ${r.body || ''}`);
    }).catch(e => console.error('R2 credentials         → could not be checked:', e.message));
  } else {
    const missing = r2ConfigProblems();
    console.log(`Photo storage          → local disk at ${path.join(DATA_DIR, 'blobs')}`);
    console.log(`                         (set ${missing.join(', ')} to use Cloudflare R2)`);
  }
  if (stripeReady()) {
    console.log(`Billing                → Stripe ${STRIPE_SECRET.startsWith('sk_live') ? 'LIVE' : 'test'} mode`);
    console.log(`Stripe webhook         → ${PUBLIC_URL}/api/stripe/webhook`);
  } else {
    const missing = stripeConfigProblems();
    console.log(`Billing                → not configured (missing ${missing.join(', ')})`);
    console.log('                         plans can still be set; nothing is charged');
  }
});
