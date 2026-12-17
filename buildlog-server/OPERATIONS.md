# Running BuildLogger

Everything needed to keep this service alive, written so that someone who is
not you can do it. That includes you at 6am, which is a different person.

If you read only one section, read [Set-up day](#set-up-day) — in particular
the external uptime monitor, which is five minutes of work and the single most
valuable thing in this document.

---

## Contents

- [The shape of it](#the-shape-of-it)
- [Set-up day](#set-up-day)
- [The weekly rhythm](#the-weekly-rhythm)
- [When an alert arrives](#when-an-alert-arrives)
- [Restoring from a backup](#restoring-from-a-backup)
- [Deploying a change](#deploying-a-change)
- [Rolling back](#rolling-back)
- [Rotating keys and secrets](#rotating-keys-and-secrets)
- [The yearly jobs](#the-yearly-jobs)
- [What is deliberately not automated](#what-is-deliberately-not-automated)

---

## The shape of it

Four things, and only one of them is yours to look after.

| Piece | Where | If it dies |
|---|---|---|
| The app | Node on your Hetzner box, behind Caddy | Everything stops. This is the only thing that pages you. |
| Photos | Cloudflare R2 | Uploads fail; the app keeps working; queued photos wait on the phones. |
| The database | One SQLite file on the box | **This is the one that ends you.** Photos in R2 without it are anonymous blobs. Hence the backups. |
| Billing | Stripe | Nothing breaks. New signups can't subscribe. |

The asymmetry is the point. Photos are replicated by Cloudflare and are not
your problem. The database exists in exactly one place, and everything in this
document that looks like paranoia is about that file.

---

## Set-up day

### 1. External uptime monitor — do this first

Nothing that runs on the server can tell you the server is down. A box that has
crashed, run out of memory or been rebooted by Hetzner is also a box not
running your watchdog.

Sign up for [UptimeRobot](https://uptimerobot.com) (free tier is enough) or
Better Stack, and create one monitor:

- **URL** `https://app.yourdomain.com/api/health`
- **Interval** 1 minute
- **Alert on** status code other than 200
- **Notify** your phone (install their app — SMS is not needed)

That one monitor catches a dead server, an expired TLS certificate, a lapsed
domain and a broken DNS record. All four are silent otherwise, and all four
take you completely offline.

### 2. Alerts to your phone

Install the **ntfy** app (iOS or Android). Pick a long random topic — anyone
who knows the name can read your alerts:

```bash
openssl rand -hex 6          # e.g. a7f3c1e9b2d4
```

Subscribe to `buildlog-a7f3c1e9b2d4` in the app, then put the same value in
`/etc/buildlogger/env`:

```
NTFY_TOPIC=buildlog-a7f3c1e9b2d4
```

Prove it reaches you before you rely on it:

```bash
node tools/watchdog.js --test
```

> **On iPhone**, open the ntfy app's settings for this topic and allow
> notifications to bypass Do Not Disturb. Urgent alerts are sent at high
> priority, but iOS only honours that if you have said it may.

### 3. The service and its timers

```bash
sudo cp deploy/buildlogger*.service deploy/buildlogger*.timer /etc/systemd/system/
sudo cp 'deploy/buildlogger-alert@.service' /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now buildlogger
sudo systemctl enable --now buildlogger-backup.timer
sudo systemctl enable --now buildlogger-restore-check.timer
sudo systemctl enable --now buildlogger-watchdog.timer
```

Confirm they are scheduled:

```bash
systemctl list-timers 'buildlogger*'
```

### 4. Prove the backups work before you need them

Do not wait for the timer. Run both now:

```bash
sudo -u buildlogger node tools/backup.js
sudo -u buildlogger node tools/restore-check.js
```

The second one downloads the backup you just made, restores it, and boots a
real server against it. If it says anything other than *"this backup restores
cleanly"*, stop and fix that before going live.

### 5. Check the health endpoint agrees

```bash
curl -s localhost:3000/api/health | jq
```

Every check should read `ok`. Anything on `warn` now will be on `warn` at 3am.

---

## The weekly rhythm

This is the whole job. Fifteen minutes, once a week.

- **Read the support inbox.** Reply within a business day. Anything you answer
  twice belongs in `public/help.html` — that is how the support load stays flat
  as customers grow.
- **Glance at the health endpoint.** `curl -s localhost:3000/api/health | jq`
- **Check the timers ran.** `systemctl list-timers 'buildlogger*'`
- **Look at Stripe** for failed payments. Stripe retries and emails customers
  on its own; you are looking for a pattern, not individual failures.
- **Seat changes Stripe has not taken yet.** Team changes are pushed to the
  subscription at once and retried on their own; any still owed are listed:
  `sqlite3 data/buildlog.db "SELECT * FROM pending_cleanup WHERE kind='seat-sync'"`.
  A row that keeps growing `attempts` means Stripe is refusing the change —
  read `last_error`.
- **Until 2027-03-31: retired crew phones.** `journalctl -u buildlogger | grep 'retired crew phone'`
  shows queued photos still arriving from the old crew app. When they stop,
  nothing is waiting; `CREW_DRAIN_UNTIL` then ends those sign-ins.

Everything else is alert-driven. If nothing has buzzed, nothing needs you.

---

## When an alert arrives

Every alert names the problem and the command to run. Here is what each one
means and how worried to be.

### `server` — not answering

**Customers are down.** Most urgent thing in this document.

```bash
systemctl status buildlogger
journalctl -u buildlogger -n 100 --no-pager
systemctl restart buildlogger
```

If it will not start, the log's last few lines say why. Common causes: the disk
is full (`df -h`), a bad edit to `/etc/buildlogger/env`, or a deploy that
shipped a syntax error — see [Rolling back](#rolling-back).

### `database` — unusable

Almost always a full disk or a bad mount, not corruption.

```bash
df -h
ls -l /var/lib/buildlogger/
```

Free space, then restart. If SQLite genuinely reports corruption, go to
[Restoring from a backup](#restoring-from-a-backup).

### `storage` — R2 refusing

Photos cannot be uploaded or served. The app still runs and queued photos wait
safely on the phones, so this is serious but not data loss.

Check the R2 API token in the Cloudflare dashboard — the usual cause is a token
that expired or was rotated. Check [Cloudflare status](https://www.cloudflarestatus.com)
before assuming it is you.

### `disk` — filling

Warns at 15% free, fails at 5%. Photos arrive in bursts, so deal with it at the
warning rather than the failure.

```bash
df -h
journalctl --disk-usage
sudo journalctl --vacuum-time=14d      # usually the culprit
du -sh /var/lib/buildlogger/*
```

If `blobs/` is large, you have local photos that were never migrated to R2:

```bash
node tools/migrate-blobs.js            # copies to R2, verifies, leaves local
node tools/migrate-blobs.js --delete-local
```

### `backup` — stale or never run

Photos are fine. The record of which photo belongs to which job is now only on
one machine, so fix it today.

```bash
sudo -u buildlogger node tools/backup.js
```

### `restore` — the test restore FAILED

**Treat this as an emergency even though nothing is visibly broken.** It means
that if you lost the box right now, you might not get the data back.

```bash
sudo -u buildlogger node tools/backup.js
sudo -u buildlogger node tools/restore-check.js
```

If a fresh backup still fails to restore, the problem is the live database, not
the backup. Do not let it be overwritten by the next nightly run:

```bash
sqlite3 /var/lib/buildlogger/buildlog.db 'PRAGMA integrity_check;'
sudo systemctl stop buildlogger-backup.timer     # stop the clock, then investigate
```

This alert is a `warn` rather than a `fail` on purpose: the service is healthy
and should stay in rotation. It is still pushed to your phone at high priority.

---

## Restoring from a backup

The procedure you hope never to use. Read it once now so it is not new when it
matters.

```bash
# 1. Stop the service so nothing writes underneath you.
sudo systemctl stop buildlogger

# 2. Keep whatever is currently there, however broken. It is evidence, and
#    sometimes it turns out to be more recent than the backup.
sudo -u buildlogger cp /var/lib/buildlogger/buildlog.db \
                       /var/lib/buildlogger/buildlog.db.before-restore

# 3. See what you have to choose from.
sudo -u buildlogger node -e "
  const {makeR2}=require('/opt/buildlogger/lib/r2');
  const r2=makeR2({accountId:process.env.R2_ACCOUNT_ID,accessKeyId:process.env.R2_ACCESS_KEY_ID,
                   secretAccessKey:process.env.R2_SECRET_ACCESS_KEY,bucket:process.env.R2_BUCKET});
  r2.list('backups/').then(k=>k.sort().forEach(x=>console.log(x)));
"

# 4. Check the one you intend to use BEFORE you rely on it. --keep leaves the
#    restored copy on disk so you can look at it.
sudo -u buildlogger node tools/restore-check.js \
     --key backups/buildlog-2026-09-18T0312Z.db.gz --keep

# 5. Put it in place. The path is printed by step 4 as "kept".
sudo -u buildlogger cp /tmp/buildlog-restore-XXXX/buildlog.db \
                       /var/lib/buildlogger/buildlog.db

# 6. Start, and check.
sudo systemctl start buildlogger
curl -s localhost:3000/api/health | jq
```

**What you lose:** everything between the backup's timestamp and now — at most
one day. Photos are unaffected; they are in R2 either way. What goes missing is
the record of which job and phase the most recent ones belong to. Crews can
re-send from their phones if the photos are still in their camera rolls, which
is why the help page tells them not to delete until the upload badge clears.

**Tell your customers.** A short, specific email saying what happened, what was
lost and what you have changed buys more goodwill than silence ever has.

---

## Deploying a change

```bash
cd /opt/buildlogger
sudo -u buildlogger git pull                  # or upload the new files
sudo -u buildlogger npm ci --omit=dev

# Never skip this. It is the guard against the phone apps shipping a version
# behind the web app, which is the single easiest mistake to make here.
sudo -u buildlogger node tools/sync.js --check

sudo systemctl restart buildlogger
curl -s localhost:3000/api/health | jq
```

Take a backup first if the change touches the schema:

```bash
sudo -u buildlogger node tools/backup.js
```

Restarting drops in-flight uploads. Phones retry on their own, so deploy at a
quiet hour anyway — crews work early.

---

## Rolling back

```bash
sudo -u buildlogger git log --oneline -5
sudo -u buildlogger git checkout <previous-commit>
sudo -u buildlogger npm ci --omit=dev
sudo systemctl restart buildlogger
```

Code and data roll back independently. If the bad deploy also migrated the
database, roll the code back first, confirm the service is up, and only then
decide whether the data needs restoring — usually it does not.

---

## Rotating keys and secrets

All of these live in `/etc/buildlogger/env`. Edit, then
`sudo systemctl restart buildlogger`.

| Secret | Rotate when | Notes |
|---|---|---|
| R2 API token | Yearly, or on any suspicion | Create the new token **before** deleting the old one, or uploads fail in the gap. |
| `STRIPE_SECRET_KEY` | On suspicion | Roll in the Stripe dashboard; update here immediately — billing breaks until you do. |
| `STRIPE_WEBHOOK_SECRET` | If the endpoint is recreated | A mismatch means webhooks are silently rejected and subscription states quietly drift. |
| `HEALTH_TOKEN` | Freely | Nothing depends on it; the watchdog uses loopback. |
| `NTFY_TOPIC` | If you ever pasted it somewhere public | Re-subscribe on your phone afterwards, then `node tools/watchdog.js --test`. |

---

## The yearly jobs

Non-negotiable and easy to forget, because eleven months pass between each one.

- **Apple and Google force SDK/target-API updates annually.** Your apps stop
  accepting updates — and eventually get delisted — if you miss them. Budget a
  few days. Put a reminder in your calendar now, not when the email arrives.
- **Apple Developer Program renews at $99/year.** Miss it and your apps come
  out of the App Store. The renewal card expiring is the usual way this goes
  wrong.
- **Domain renewal.** Turn on auto-renew, and keep the registrar's card current.
- **Rotate the R2 token.**
- **Actually restore a backup by hand**, following this document, and time
  yourself. The weekly automated check proves the file is good; this proves the
  *procedure* is good and that the document is still accurate.

---

## What is deliberately not automated

Judgement calls that should stay yours:

- **Deletions.** The sweep only removes photos your saved state no longer
  references, and the trash is what makes "deleted by mistake" recoverable.
  Nothing on a schedule ever deletes a customer's photos.
- **Restores.** Automated restore-on-failure would have happily overwritten a
  good database with an older one during a transient error.
- **Plan changes and refunds.** These are conversations, not scripts.
- **Scaling.** One box handles far more customers than you think. Add a second
  only when `/api/health` and real customer complaints both say so — not
  because a graph looked busy.
