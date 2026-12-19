# Running BuildLogger

Everything needed to keep this service alive, written so that someone who is
not you can do it. That includes you at 6am, which is a different person.

If you read only one section, read [Set-up day](#set-up-day) — in particular
the external uptime monitor, which is five minutes of work and the single most
valuable thing in this document.

---

## Contents

- [Running on Render](#running-on-render) ← start here if you host on Render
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

## Running on Render

The rest of this document was written for a self-managed box (systemd,
Caddy). On Render most of it still applies, but four things are different and
they are the ones that matter. **Everything here is configuration you apply in
the Render dashboard; nothing in this repository changes Render by itself.**

### 1. Backups run inside the web service

A Render persistent disk belongs to exactly one service. Render cron jobs and
background workers are separate runtimes with their own empty filesystems.
They cannot see `/var/data`, so they cannot back it up. The backup, the weekly
restore drill and the watchdog therefore run inside the web service, started
by `tools/start-operations.js`:

| Job | When (defaults) | Timeout | On failure |
|---|---|---|---|
| `backup` → R2 `backups/` | nightly, 09:00 UTC (`OPS_BACKUP_HOUR_UTC`); catches up at any hour if 6h overdue | 20 min | alert; retried hourly |
| `restore-check` (boots a throwaway server on a temp copy) | weekly, 10:00 UTC, only once a backup exists | 15 min | **urgent** alert |
| `watchdog` (reads `/api/health` over loopback) | every 15 min | 2 min | its findings are alerts |

- Only one job runs at a time. A lock file (`/var/data/ops-job.lock`) also
  keeps an old instance and a new one from both running a job during a deploy.
- A job that runs past its timeout is killed, together with anything it
  started.
- The outcome of every job is saved in `/var/data/ops-schedule.json`: last
  start, last success, last error, failures in a row, and any alerts not yet
  delivered. A restart picks up where it left off.
- Alerts are kept until a channel confirms delivery. If mail is down, they
  are retried every minute and `/api/health` shows a `scheduler` warning.
- Off-host means R2. Without the `R2_*` variables, `backup` fails and alerts
  every hour. It does **not** fall back to a copy on the same disk.
- The restore drill boots a second Node process for under a minute, using a
  copy in `/tmp`. Your live data is never touched. Expect a short memory bump
  on the instance at 10:00 UTC on drill day.

Run any of them by hand from the **Render Shell**:

```bash
node tools/backup.js
node tools/restore-check.js
node tools/watchdog.js --test      # proves NTFY_TOPIC / ALERT_EMAIL reach you
cat /var/data/ops-schedule.json    # what the scheduler last did
```

`OPS_SCHEDULER=off` turns scheduling off (e.g. on a preview service with no
R2). It is on by default whenever `NODE_ENV=production`.

### 2. Two external monitors, because warnings return 200

`/api/health` returns **503 only for a real outage**. A stale backup, a failed
restore drill, a filling disk or an undelivered alert is a *warning*: still
HTTP 200, so Render does not restart a healthy service over it. A monitor that
only looks at the status code will therefore **never** tell you backups have
stopped. The body still says so, even without the token:

| Body | Meaning |
|---|---|
| `"status":"up"` | all clear |
| `"status":"degraded"` | maintenance due — a warning (backup, restore, disk, scheduler) |
| `"status":"maintenance"` | the maintenance server is running (restore in progress) |
| HTTP 503 `"status":"down"` | customers affected |

In UptimeRobot (free) or Better Stack, set up both:

1. **Availability:** HTTP(s) monitor on `https://<your domain>/api/health`,
   1-minute interval, alerting on any status other than 200.
2. **Warnings:** keyword monitor on the same URL, alerting when the keyword
   `"status":"up"` is **missing**. Use a 15–60 minute interval. This one
   still works when the server itself, and so its own watchdog, has stopped
   scheduling. It is the dead-man's switch for the backups.

For details, `https://<domain>/api/health?token=<HEALTH_TOKEN>` returns every
check. The token is a secret: keep it out of monitor names, screenshots and
logs.

### 3. Rolling back code on Render (no data change)

Code and data recover separately. Rolling back code never touches
`/var/data`.

1. Turn off Auto-Deploy (Settings) so main cannot redeploy over the rollback.
2. **Check the old code can run on today's database first.** A newer release
   may have added tables or columns that the old code cannot handle. On your
   own machine, with the R2 read credentials for this environment in the
   shell:
   ```bash
   git worktree add /tmp/known-good <known-good-commit>
   (cd /tmp/known-good/buildlog-server && npm ci --omit=dev)
   cd buildlog-server     # the current checkout
   DATA_DIR=/tmp/rb node tools/restore-check.js --server /tmp/known-good/buildlog-server/server.js
   ```
   That downloads the newest backup, which has today's schema, and boots the
   *old* code on a copy. "restores cleanly" means it is compatible. A failure
   means **do not roll back that far**: fix forward, or pick a newer commit.
3. Render dashboard → Events → the last good deploy → **Rollback**, or
   Manual Deploy → *Deploy a specific commit*.
4. Check `/api/health` returns 200 with `"status":"up"` or `"degraded"`,
   sign in, open a job and load a photo.

Render stops the old instance before starting the new one on a service with a
disk, so expect about a minute of 502s. The apps queue changes and retry.

### 4. Restoring data on Render (stops writers, preserves live data)

Only when the live database is actually lost or damaged, and only with the
owner's explicit go-ahead. It loses everything since the backup was taken.
**Never run a restore while `node server.js` is running.**

On Render the disk, and the Shell, only exist while the service is running,
so "stop the writers" means running a different program for a while:

1. Settings → **Start Command** → `node tools/maintenance-server.js` → save
   and deploy. Render stops the real server first. The maintenance server
   never opens the database, answers `/api/health` with 200 `maintenance`
   (so the deploy completes), returns 503 to everything else, and holds
   `/var/data/MAINTENANCE`.
2. Render Shell — pick the backup and verify it in isolation:
   ```bash
   node -e "require('./lib/r2').makeR2({accountId:process.env.R2_ACCOUNT_ID,accessKeyId:process.env.R2_ACCESS_KEY_ID,secretAccessKey:process.env.R2_SECRET_ACCESS_KEY,bucket:process.env.R2_BUCKET}).list('backups/').then(k=>k.sort().forEach(x=>console.log(x)))"
   node tools/restore-check.js --key backups/buildlog-<stamp>.db.gz --keep
   ```
3. Dry run, then apply:
   ```bash
   node tools/restore-apply.js --from /tmp/buildlog-restore-XXXX/buildlog.db
   node tools/restore-apply.js --from /tmp/buildlog-restore-XXXX/buildlog.db --confirm
   ```
   It refuses unless the maintenance server holds the disk, and refuses a file
   that fails `integrity_check` or lacks the server's tables. It **moves**
   (never deletes) the current `buildlog.db`, `-wal` and `-shm` into
   `/var/data/pre-restore-<time>/`, then puts the backup in place. To undo,
   move those files back while still in maintenance.
4. Start Command back to `node server.js` → deploy → check `/api/health`,
   sign in, check a recent job and its photos.

Photos live in R2 and are not part of this restore. Photos kept on the local
disk (no R2) are **not** in the database backup, so don't run production that
way.

### 5. R2: separate staging and production

- One **private** bucket per environment (e.g. `buildlogger-prod`,
  `buildlogger-staging`). Never point staging at the production bucket: its
  backup retention would prune production's backups.
- One API token per environment, scoped to that bucket only, with Object Read
  & Write (the server needs get/put/list/delete for photos, backups and
  retention). No account-wide tokens.
- No public access, no custom-domain bucket, and **no CORS policy**. The apps
  never talk to R2 directly. Every photo goes through the server, which checks
  the user's access.
- Leave `R2_ENDPOINT` unset in both environments. It exists only for the local
  test stand-in.

### 6. Wiring (done in server.js)

`server.js` calls `startOperations()` from `app.listen`, with an `alert` that
sends through the server's own `deliverMail()` to `ALERT_EMAIL` (resolves only
once the SMTP server accepted it, so an undelivered alert stays queued). The
scheduler's check is part of `/api/health`, and on SIGTERM the server stops the
scheduler (killing a running job's process group, releasing the job lock)
before exiting. The scheduler is on when `NODE_ENV=production` or
`OPS_SCHEDULER=on`; `OPS_SCHEDULER=off` turns it off. NTFY is added
automatically when `NTFY_TOPIC` is set.

`test/opsschedulecheck.js` covers the scheduler, the hook, the maintenance
server and the guarded restore. `test/opswirecheck.js` boots the real server
and proves the wiring: scheduler off by default, a failing scheduled backup
emailed to `ALERT_EMAIL` through a local SMTP sink, the warning in
`/api/health`, a refused alert kept queued, and a clean SIGTERM.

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

On Render, use [Rolling back code on Render](#3-rolling-back-code-on-render-no-data-change)
instead. On a self-managed box:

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
