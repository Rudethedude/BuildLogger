# BuildLogger Server

The backend for BuildLogger, the job site photo organizer: real customer
accounts, cloud-synced data, automatic
versioned snapshots (recovery), and an admin dashboard for support work —
viewing any account, correcting data, restoring lost work, resetting passwords.

```
buildlog-server/
├── server.js            ← the whole backend (Node + Express + SQLite)
├── public/
│   ├── index.html       ← the BuildLogger app (served at /)
│   ├── invite.html      ← phone upload page for invited people (served at /invite)
│   └── admin.html       ← YOUR admin dashboard (served at /admin)
├── data/                ← created on first run
│   ├── buildlog.db      ← the database. Back up this ONE file = all customer data.
│   └── ADMIN_CREDENTIALS.txt
└── package.json
```

## Invite links

Anyone in Share & Access can be emailed a link that opens a phone-friendly
upload page — no account, no app install. Photos land on the server and the
app pulls them into the right phase every 20 seconds while you're signed in.

Email sending is optional:

```bash
npm install nodemailer                     # only needed if you want emails sent
SMTP_URL='smtps://user:pass@smtp.host:465' \
SMTP_FROM='BuildLogger <no-reply@yourco.com>' \
PUBLIC_URL='https://buildlog.yourco.com' \
node server.js
```

Without `SMTP_URL` nothing is emailed and the app hands you the link to send
yourself — the link works either way. Set `PUBLIC_URL` whenever the server sits
behind a proxy or tunnel, so invite links point somewhere a phone can reach.
Links expire (7/30/90 days) and can be revoked from `/api/invites/:id/revoke`.

## Run it

Requires **Node.js 22+** (uses the built-in SQLite module).

```bash
npm install
node server.js
```

- App: **http://localhost:3000**
- Admin dashboard: **http://localhost:3000/admin**
- Admin login is printed to the console on first boot and saved to
  `data/ADMIN_CREDENTIALS.txt`. Override with env vars:
  `ADMIN_EMAIL=you@co.com ADMIN_PASSWORD=strongpass node server.js`

## How it works

**Customers:** anyone visiting the site creates a real account (bcrypt-hashed
password). The app detects the server automatically and switches from local-only
mode to cloud sync — every change is pushed ~2 seconds after they make it, and
their data follows them across devices. Sessions persist, so returning visitors
land straight in the app.

**You (admin dashboard at /admin):**
- **Track all client data** — every account listed with live stats (projects,
  photos, storage, last active). Click any account to see everything.
- **Do corrections** — edit any customer's data directly in the JSON editor.
  A snapshot of the previous version is taken automatically before your save,
  so a bad edit is always reversible.
- **Recover documents** — the server auto-snapshots each account's data
  (at most every 10 minutes, keeping the latest 100 versions). "Customer
  deleted a project last Tuesday" → open Snapshots, find the version before
  it happened, click Restore. Restores are themselves snapshotted, so even a
  wrong restore can be undone.
- **Support** — reset a locked-out customer's password (issues a temp password
  and signs them out everywhere), download full account backups, delete accounts.

## API summary

| Method | Endpoint | Who | Purpose |
|---|---|---|---|
| POST | /api/signup, /api/login, /api/logout | public/customer | accounts & sessions |
| GET/PUT | /api/state | customer | data sync |
| POST | /api/change-password | customer | self-service |
| GET | /api/admin/accounts | admin | list all + stats |
| GET/PUT | /api/admin/accounts/:id(/state) | admin | inspect / correct |
| GET | /api/admin/accounts/:id/snapshots/:sid | admin | view a version |
| POST | /api/admin/accounts/:id/restore/:sid | admin | roll back |
| POST | /api/admin/accounts/:id/reset-password | admin | support |
| GET | /api/admin/accounts/:id/export | admin | backup download |
| DELETE | /api/admin/accounts/:id | admin | remove account |

## Deploying for real (so customers can reach it)

Any Node host works. The simplest paths:

1. **Railway / Render** (~$5/mo): connect a repo containing this folder, set the
   start command to `node server.js`. Note: their default disks are ephemeral —
   add a persistent volume mounted at `./data` so the database survives deploys.
2. **A $6 VPS** (DigitalOcean/Hetzner): `node server.js` behind
   [Caddy](https://caddyserver.com) for automatic HTTPS. Most control, data
   lives on the box.

**Production checklist (do these before real customers):**
- HTTPS only (Caddy or the host's TLS — never send passwords over plain HTTP)
- Back up `data/buildlog.db` on a schedule (it's one file — a nightly copy to
  cloud storage is fine)
- Change the admin password after first login
- Add rate limiting on /api/login (e.g. `express-rate-limit`) to slow
  password-guessing

## Updating the app

Replace `public/index.html` with the new version. That's it — the same file
also feeds the website and the native iOS/Android builds.

## Native apps + this server

The iOS/Android owner app (`buildlog-app/`) runs the same `index.html` as the
website. Tell it where the server is with the one setting near the top of the
SERVER SYNC section of `public/index.html`:
```js
const BUILDLOG_SERVER_URL = 'https://your-server.onrender.com';
```
The website ignores it (it is served by this server and always uses its own
address); only the apps use it. Then copy it into the app and rebuild:
```bash
node tools/sync.js                 # public/index.html → buildlog-app/www/
cd ../buildlog-app && npx cap sync # → the iOS and Android projects
```
Left empty, the apps run local-only. To point one test phone at a different
server, set `localStorage.buildlog_api` on it.

The apps load their page from the phone (`capacitor://localhost` on iOS,
`https://localhost` on Android), so their calls to `/api` are cross-origin;
the server allows exactly those origins (CORS, see `CORS_ORIGINS` in
server.js to add more). Use HTTPS in production — Android release builds
refuse plain HTTP. Debug builds may reach `http://localhost` (via
`adb reverse tcp:3000 tcp:3000`) or `http://10.0.2.2` for local testing.

### How devices stay in step

Each save carries the version of the server copy the device last saw. If that
is still current, the save is taken exactly as sent, so deletions and
restores from trash reach every device. If another device saved in between,
the two are merged (nothing either side added is lost) and the merged copy is
sent back. Devices also fetch the latest copy every 30 seconds while open and
whenever the app returns to the foreground, and only upload when something
actually changed.

## Billing (Stripe)

Billing is off until it's configured. With no keys set, the server behaves
exactly as it did before Stripe existed: plans can be picked in the app, the
card form records a brand/last4 summary for your own books, and nothing is
charged. That's the mode to run in on a LAN or while self-hosting.

### Turning it on

1. **Create four recurring prices** in the Stripe dashboard (Products → Add):

   | Product | Price | Billing | Notes |
   |---|---|---|---|
   | BuildLogger Solo | $19 | monthly | 50 GB included |
   | BuildLogger Crew | $49 | monthly | 250 GB included |
   | BuildLogger Company | $99 | monthly | 1 TB included |
   | Extra Storage | $5 | monthly | **quantity = number of 100 GB blocks** |

   The storage price must allow a quantity. Buying 3 blocks means one
   subscription item at quantity 3, not three items.

2. **Set the environment** (see `.env.example`): `STRIPE_SECRET_KEY`,
   `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, the four price IDs, and
   `PUBLIC_URL`. Missing any of them leaves billing off, and the boot banner
   names what's missing.

3. **Point a webhook** at `https://your-server.com/api/stripe/webhook` and
   subscribe it to:
   `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated`, `customer.subscription.deleted`,
   `invoice.paid`, `invoice.payment_failed`, `payment_method.attached`,
   `payment_method.detached`.
   Copy the signing secret into `STRIPE_WEBHOOK_SECRET`.

   Locally: `stripe listen --forward-to localhost:3000/api/stripe/webhook`.

4. **Enable the Billing Portal** (Stripe → Settings → Billing → Customer
   portal). The app's "Manage billing" button opens it; that's where customers
   change cards, download invoices and cancel.

### How money and storage line up

A customer has one subscription holding a plan item plus, optionally, a storage
item whose quantity is the number of 100 GB blocks. Changing plan or storage
rewrites those items with `proration_behavior: create_prorations`, so Stripe
handles the mid-cycle maths. The account's quota is
`plan allowance + blocks × 100 GB`, recomputed from whatever the subscription
says every time a webhook lands.

### Card data

The card number never reaches this server. When Stripe is configured the app
shows no card fields at all — Checkout and the Billing Portal take the number
on Stripe's own pages. All this database ever holds is the brand, last four
digits and expiry, pulled back from Stripe for display.

### What happens when someone stops paying

Nothing is deleted, and nothing becomes unreadable. A failed payment marks the
account `past_due` and it keeps working. A cancelled subscription keeps the
account's existing quota and every photo in it; the customer can still browse,
download and export. Only **new uploads** stop, and only 14 days after the paid
period ended (`GRACE_DAYS` in server.js). Uploads blocked this way return
`402`, which the app treats like a full disk: the photo stays safe on the
device and retries once the subscription is restarted.

### Webhook reliability

Every event id is recorded in the `stripe_events` table before its handler
runs, so a redelivery is ignored rather than applied twice. If a handler
throws, the row is removed and a 500 is returned so Stripe retries. Signature
verification uses the raw request body — the webhook route is registered
**before** `express.json()`, and moving it below would break every signature.

### Testing without Stripe

`npm run test:stripe` runs the full billing flow against a local stand-in for
the Stripe API (`stripemock.js`), with real HMAC signature verification.

## Theme contrast

Both themes are held to WCAG 2.2 AA by a measured audit, not by eye:

```
npm run test:contrast     # walks every visible text element, both themes
npm run shots             # screenshots of each surface, light and dark
```

`test/contrast.js` loads the app in a real Chromium, composites each element's
actual backdrop through every translucent ancestor, and reports any text/background
pair below its AA threshold (4.5:1, or 3:1 for large text). Both themes are
currently at zero. It needs Playwright: `npm i -D playwright`.

Measuring in a real browser matters here. An earlier audit ran in jsdom, which
has no layout engine and cannot composite a translucent chip tint over the panel
behind it, so every "coloured text on a wash of the same colour" pair read as a
pass when several were near 3:1.

### Theme tokens

Colour lives in CSS variables, defined once for dark on `:root` and overridden
for light on `body.light-mode`. Two groups matter when adding UI:

- **Text roles** — `--chalk` (primary), `--fog` / `--muted` (secondary),
  `--rebar-text`, `--amber`, `--success`. Every one is measured against the
  lightest and the deepest surface it can land on.
- **Surfaces** — `--sink-1/2/3` for recessed strips (pane headers, rails,
  status bars), `--lift-1/2` for raised rows, plus `--stripe`, `--row-hover`,
  `--chip` and the `--tint-*` chip washes.

Use the tokens rather than writing `rgba(0,0,0,0.28)` or `rgba(255,255,255,0.06)`
into a rule. A hardcoded wash only reads correctly against the theme it was
tuned for: black washes on a light page produce mid-grey bands, which is exactly
what put grey text on grey rows.

Accent colours come in two forms. `--rebar-text` / `--amber` / `--success` are
for TEXT and shift per theme; `--rebar` / `--amber-fill` / `--success-fill` are
the bright brand fills for dots, bars and buttons and stay put. A label on the
solid brand fill uses `--on-rebar`, never `white`.

## Photo storage

Photos are objects keyed by the content hash the app computed, which is what
makes the same photo uploaded twice cost nothing. Two backends:

| | When | Where photos live |
|---|---|---|
| **Local disk** | No R2 credentials set | `DATA_DIR/blobs/<account>/<hash>.bin` |
| **Cloudflare R2** | R2 credentials set | `blobs/<account>/<hash>` in your bucket |

Disk is the right answer for a self-hosted or LAN install and needs no setup.
R2 is the right answer once you have customers: no egress fees, and your server
stops being the thing that runs out of disk.

### Turning R2 on

1. Create a bucket in the Cloudflare dashboard, and an **R2 API token** with
   Object Read & Write on it.
2. Set `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and
   `R2_BUCKET` (see `.env.example`).
3. Restart. The boot banner names the bucket and then actually calls it —
   `R2 credentials → verified`, or a loud failure. Bad credentials surface at
   startup rather than on a customer's first upload.

**Do not make the bucket public.** Photos are served through
`GET /api/blob/:id`, which checks the session first. A public bucket would make
every customer's job-site photos readable by anyone holding a URL.

### Moving photos that are already on disk

Reads try R2 and fall back to disk, so switching a running server costs nothing:
old photos keep serving while new ones go to the bucket. Move the old ones when
it suits you:

```
node tools/migrate-blobs.js --dry-run        # report what would move
node tools/migrate-blobs.js                  # copy to R2, keep the local files
node tools/migrate-blobs.js --delete-local   # remove local files, once verified
```

Every photo is uploaded, read back, and compared byte for byte before anything
is deleted; a photo already in R2 is skipped, so the script is safe to re-run
and safe to interrupt. Keep the local files until you have looked at the bucket
and are happy — `--delete-local` is a separate, deliberate second pass.

A row whose bytes are missing from both disk and R2 is reported rather than
silently skipped, because that photo is already lost and the sweep should clear
the row.

### Why there is no AWS SDK here

R2 speaks S3, and this needs four verbs from it. `lib/r2.js` signs its own
requests — SigV4 in about eighty lines — rather than pulling in tens of
megabytes of SDK. That is only defensible if the signing is actually right, so
`npm run test:sigv4` checks every signature against `aws4`, an independent
implementation, plus the published AWS test vector. Install the reference first:

```
npm i --no-save aws4
npm run test:sigv4
```

Testing a signer against a mock you wrote yourself proves nothing — that is
what the cross-check is for.

### Testing the storage path

```
npm i --no-save aws4          # for the signature cross-check
npm run test:sigv4            # signing, against an independent implementation
PORT=4570 node test/r2mock.js &
npm run test:migrate          # the whole disk → R2 move on a populated server
```

`test:r2` needs a server started against the mock; see the command in
`test/r2check.js`'s header.

### A note on the browser tests

`test:help`, `test:contrast` and `shots` drive a real Chromium
through Playwright, which is **not** a dependency of this package on purpose —
installing it downloads a browser, and nobody running the server needs that.
Install it only when you want to run those:

```
npm i -D playwright && npx playwright install chromium
```

If Playwright reports a missing browser after an upgrade, its version and the
downloaded browser build have drifted apart; `npx playwright install chromium`
fixes it.

## The deliverables

BuildLogger is one app, shipped three ways from one source page:

| | What it is | Where its content comes from |
|---|---|---|
| `buildlog-server/public/index.html` | The app — and the website | Edited directly — this is the source |
| `buildlog-app/` | Capacitor app (iOS/Android) | `www/index.html` is a copy of the source |

The office and the field crew use the same app; each person has their own
sign-in and is one seat. The old separate crew app (`buildlog-field-app/`, `public/field.html`, crew-code sign-in) was retired in Dec 2026.

```
npm run sync          # copy the source into the app's www/
npm run sync:check    # report drift and exit non-zero (use this in CI)
```

Change anything in the app and the order is: edit the source, `npm run sync`,
then `npx cap sync` inside `buildlog-app` before building. Ship them together —
a server update without the matching app builds leaves phones talking to an API
they were not built against. Before a store build, `node tools/sync.js --release`
refuses unless the page points at an https server.

## Running more than one instance

`DATA_DIR` moves the database and photo files somewhere else:

```
DATA_DIR=/var/lib/buildlogger PORT=3000 node server.js
```

In production point it at the mounted volume, so a redeploy cannot take the
database with it. Two instances sharing one directory will fight over the
SQLite file — give each its own.

## Field crews

Field crews use the same app as the office, with their own sign-in: the owner
adds them in **Your Team** and sends a sign-in link. Each person is one seat.

What each team member can see and change is enforced by the server, not just
the app: a member gets the jobs whose people list has them (by roster id
`srv<member id>` or email), minus phases set to **None**; their saves change
only phases set to **Upload** (plus jobs they start themselves), and everything
else — other jobs, View and None phases, each job's people and access settings,
hidden recycle-bin entries — is kept exactly as the server has it. Files,
video links, upload links and upload-link photos follow the same levels
(`test/accesscheck.js`). The owner always has everything.

A phase never set for someone falls back to that person's own level (the
job's people-list entry, else their roster "New jobs" level), and only then
to the group default, so a Field hand set to None or View is never lifted to
Field's Upload. The recycle bin is filtered phase by phase: a deleted job shows
only the phases the member could see, deleted phases and photos follow their
phase, and emptying or restoring from a filtered copy never loses the rest.
Report links and upload links are held to the same levels when created,
listed and turned off, and a report link serves only files that are in its
document, belong to the account and — for a member — that member may open
(`test/memberrulescheck.js`). Billing is never read from, written to or
returned in the shared document (an old stored block is left in place), and
`/api/billing` gives non-owners no card, subscription id or Stripe key.

Adding, removing, turning off or back on a member updates the live Stripe
subscription straight away (fee line on the right tier, seat line at the right
quantity, storage untouched). It only writes to Stripe when the subscription
differs from the headcount, runs one at a time per account, and an outage is
kept as a `seat-sync` row in `pending_cleanup` and retried every
`SEAT_SYNC_RETRY_MS` (default 5 min) until it lands (`test/seatsynccheck.js`).
A paying account's change made while the server has no Stripe settings stays
owed and goes through once they are back (`test/seatconfigcheck.js`).

### The retired crew app

The separate crew app and its shared access code (`/field`, `/api/field-login`,
`/api/field-code`) were retired in Dec 2026; no phone can sign in to it.

Crew phones keep photos taken offline in their own queue (IndexedDB) and only
drop them once the server confirms it has them, so a phone that was signed in
at the switch still holds them. Until `CREW_DRAIN_UNTIL` (default
2027-03-31) such a phone keeps a **send-only** route: `GET /api/field/bootstrap`
tells it the app is retired and shows no jobs, and `POST /api/field/photos`
(plus `/api/blob/:id/raw` for clips) takes its queue into `invite_uploads`,
where the office app files it like upload-link photos. That sign-in can read
nothing and cannot sign in again (`test/crewdraincheck.js`). After the date,
those sign-ins are ended at start-up. `field_devices` rows and
`accounts.field_code` are kept, never deleted.

If a crew still has photos waiting: open the old crew app with signal and keep
it open until its count reaches zero, then give them a Build Logger sign-in.
The `CREW_DRAIN_UNTIL` default of 2027-03-31 is a placeholder awaiting Rudy's
confirmation; do not change it without that.

**Phones already signed out.** A server that ran the first Dec 2026 build
(910085c), before this drain existed, ended every crew sign-in at start-up.
Whether that build ever reached a real server is not recorded here — ask Rudy
before assuming either way. On such a phone the photos are still there: the
old app clears its queue only after the server confirms a send, and signing
out keeps the queue (it is filed under the company id, `owner`, in the
`buildlogger-field` IndexedDB). But that app can only send after signing in
again with the company email and crew code (`/api/field-login`), which no
longer exists. The codes themselves are still stored (`accounts.field_code`).
The options, safest first:

1. **Do nothing to the phone.** Keep the old app installed and do not clear
   its data or the phone's browser storage; the photos stay recoverable.
2. **Owner-approved recovery sign-in (not built — needs Rudy's decision).** A
   send-only `/api/field-login` that, before `CREW_DRAIN_UNTIL`, only for an
   account whose owner has turned recovery on, and with the stored crew code,
   issues the same drain sign-in as above: the phone can hand over its queue
   and nothing else (no jobs, no reading). It does not bring the crew app back.
   It needs from Rudy: yes/no, the end date, and whether the owner switch is
   wanted (recommended) or a support-run switch.
3. **By hand, one phone at a time.** Only for a debug build of the old app:
   Android `chrome://inspect` or Safari's Web Inspector can read the IndexedDB
   queue. Release builds from the stores cannot be inspected this way.

Subs outside the company still send photos through per-project **upload
links** (`/api/invites`, `/invite?t=…`), which land in `invite_uploads` and are
filed by the app's polling.
