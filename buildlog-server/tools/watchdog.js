#!/usr/bin/env node
/* ===========================================================================
   watchdog.js — notice the slow failures, and tell you on your phone.

   READ THIS FIRST, because it decides what you install:

   This watchdog runs ON THE SERVER. That means it cannot tell you the server
   is down — a box that has crashed, run out of memory, lost its network or
   been rebooted by the host is also a box that is not running this script.
   Anything that claims otherwise is lying to you.

   So you need BOTH, and they do different jobs:

     External monitor   an uptime service (UptimeRobot's free tier is fine,
     (is it up?)        Better Stack too) hitting https://yourdomain/api/health
                        every minute from outside. This is what catches a dead
                        server, a lapsed TLS certificate, an expired domain and
                        a broken DNS record. It pages you in seconds.
                        SET THIS UP FIRST. It is five minutes of work and it is
                        the single highest-value thing in this kit.

     This watchdog      the failures a pinger cannot see from outside: the disk
     (is it healthy?)   filling, backups that stopped running, a test restore
                        that failed, a storage bucket that started refusing
                        writes, Stripe webhooks piling up unprocessed. These
                        are the ones that do not hurt today and ruin you in
                        three weeks.

   Alerting is deliberately boring:

     · It alerts on a CHANGE of state, not on every run. A disk that is 91%
       full at 12:05 is the same news at 12:10 and you will start ignoring it.
     · While something is still broken it reminds you once every 24h.
     · When something recovers it says so, so you are never left wondering.
     · Urgent problems (the service is down, a backup will not restore) are
       pushed at high priority. Everything else waits for the daily reminder.

   Where alerts go — set either or both:

     NTFY_TOPIC     a topic on ntfy.sh. Free, no account, install the ntfy app
                    on your phone and subscribe to the same topic. Pick a long
                    random topic name — anyone who knows it can read your
                    alerts and send you fake ones. e.g.
                      NTFY_TOPIC=buildlog-a7f3c1e9b2d4
                    Self-hosting or a paid instance: set NTFY_URL too.
     ALERT_EMAIL    an address, using the same SMTP_URL the server already has
                    configured for invites.

   With neither set it prints to stdout and exits, which is still useful from
   cron with MAILTO= set.

     node tools/watchdog.js             check and alert if anything changed
     node tools/watchdog.js --test      send a test alert and exit
     node tools/watchdog.js --force     alert on current state even if unchanged
     node tools/watchdog.js --quiet     print nothing when all is well
     node tools/watchdog.js --emit-json do not deliver; print {"alerts":[…]} as
                                        the last stdout line (the in-process
                                        scheduler in tools/operations.js
                                        delivers them and retries until a
                                        channel confirms)
   =========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');

const argv   = process.argv.slice(2);
const TEST   = argv.includes('--test');
const FORCE  = argv.includes('--force');
const QUIET  = argv.includes('--quiet');
const EMIT   = argv.includes('--emit-json');
const emitted = [];

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const ALERT_STATE = path.join(DATA_DIR, 'watchdog-state.json');

const PORT        = process.env.PORT || 3000;
const HEALTH_URL  = process.env.HEALTH_URL || `http://127.0.0.1:${PORT}/api/health`;
const SITE_NAME   = process.env.SITE_NAME || 'BuildLogger';
const PUBLIC_URL  = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');

const NTFY_URL    = (process.env.NTFY_URL || 'https://ntfy.sh').replace(/\/+$/, '');
const NTFY_TOPIC  = process.env.NTFY_TOPIC || '';
const ALERT_EMAIL = process.env.ALERT_EMAIL || '';

const REMIND_AFTER_H = Number(process.env.ALERT_REMIND_HOURS || 24);

const say = (...a) => { if (!QUIET) console.log(...a); };

// ── state ────────────────────────────────────────────────────────────────────
function readState() {
  try { return JSON.parse(fs.readFileSync(ALERT_STATE, 'utf8')); } catch (e) { return { open: {} }; }
}
function writeState(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ALERT_STATE, JSON.stringify(s, null, 2));
}

// ── delivery ─────────────────────────────────────────────────────────────────
async function pushNtfy(title, message, priority, tags) {
  if (!NTFY_TOPIC) return false;
  try {
    const res = await fetch(`${NTFY_URL}/${encodeURIComponent(NTFY_TOPIC)}`, {
      method: 'POST',
      headers: {
        // Header values must be latin-1 clean: ntfy rejects the request
        // outright on a stray em dash, and losing the alert to an encoding
        // detail would be a poor way to find out.
        Title: String(title).replace(/[^\x20-\x7e]/g, '-'),
        Priority: String(priority || 'default'),
        Tags: (tags || []).join(','),
        ...(PUBLIC_URL ? { Click: PUBLIC_URL } : {}),
      },
      body: message,
    });
    if (!res.ok) { console.error('ntfy refused the alert: HTTP ' + res.status); return false; }
    return true;
  } catch (e) {
    console.error('ntfy unreachable: ' + e.message);
    return false;
  }
}

async function emailAlert(subject, message) {
  if (!ALERT_EMAIL || !process.env.SMTP_URL) return false;
  let nodemailer;
  try { nodemailer = require('nodemailer'); }
  catch (e) { console.error('ALERT_EMAIL is set but nodemailer is not installed — run: npm install nodemailer'); return false; }
  try {
    const t = nodemailer.createTransport(process.env.SMTP_URL);
    await t.sendMail({
      from: process.env.SMTP_FROM || `${SITE_NAME} <no-reply@buildlog.app>`,
      to: ALERT_EMAIL, subject, text: message,
    });
    return true;
  } catch (e) {
    console.error('Alert email failed: ' + e.message);
    return false;
  }
}

async function deliver(title, message, { urgent = false, good = false } = {}) {
  if (EMIT) { emitted.push({ title, body: message, urgent: !!urgent, good: !!good }); return ['emit']; }
  const priority = urgent ? 'urgent' : good ? 'low' : 'high';
  const tags = good ? ['white_check_mark'] : urgent ? ['rotating_light'] : ['warning'];
  const sent = [];
  if (await pushNtfy(title, message, priority, tags)) sent.push('ntfy');
  if (await emailAlert(title, message)) sent.push('email');
  if (!sent.length) {
    console.log('\n' + title + '\n' + message + '\n');
    if (!NTFY_TOPIC && !ALERT_EMAIL) {
      console.log('(no alert channel configured — set NTFY_TOPIC or ALERT_EMAIL)');
    }
  } else say(`  alerted via ${sent.join(' + ')}: ${title}`);
  return sent;
}

// ── the checks ───────────────────────────────────────────────────────────────
// Each returns { id, level: 'ok'|'warn'|'fail', urgent?, detail }. The id is
// the alert's identity across runs — it is what makes "still broken" and
// "recovered" distinguishable from "a new problem".
async function gather() {
  const out = [];
  let health = null, reachable = true;

  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(10000) });
    health = await res.json();
  } catch (e) {
    reachable = false;
    out.push({
      id: 'server', level: 'fail', urgent: true,
      detail: `the server is not answering on ${HEALTH_URL} (${e.message}). ` +
              `It may have crashed or been stopped. ` +
              (process.env.RENDER ? 'Check Render → Logs.' : 'Try: systemctl status buildlogger'),
    });
  }

  if (reachable && health) {
    if (Array.isArray(health.checks)) {
      // The health endpoint has already done the work; carry its verdicts
      // through with their own identities so each can open and close alone.
      for (const c of health.checks) {
        out.push({ id: c.name, level: c.level, urgent: c.urgent || c.level === 'fail',
                   detail: c.detail });
      }
    } else {
      // No detail came back, which means this watchdog is not talking to the
      // server over loopback and has no HEALTH_TOKEN. Worth saying plainly:
      // it will still catch outages but none of the slow failures.
      out.push({ id: 'health-detail', level: 'warn',
                 detail: `${HEALTH_URL} answered but returned no detail. Point HEALTH_URL at ` +
                         `127.0.0.1, or set HEALTH_TOKEN on the server and append ?token=… here.` });
      out.push({ id: 'server', level: health.ok ? 'ok' : 'fail', urgent: !health.ok,
                 detail: health.ok ? 'answering' : 'reporting itself as down' });
    }
  }

  return out;
}

// ── alert lifecycle ──────────────────────────────────────────────────────────
function decide(checks, state) {
  const nowMs = Date.now();
  const open = state.open || {};
  const fire = [];        // problems to announce
  const clear = [];       // recoveries to announce
  const nextOpen = {};

  for (const c of checks) {
    const bad = c.level === 'fail' || c.level === 'warn';
    if (!bad) continue;
    const prev = open[c.id];
    nextOpen[c.id] = {
      level: c.level, detail: c.detail, urgent: !!c.urgent,
      since: (prev && prev.since) || new Date(nowMs).toISOString(),
      lastAlert: (prev && prev.lastAlert) || null,
    };

    if (!prev) {
      fire.push({ ...c, kind: 'new', since: nextOpen[c.id].since });
    } else if (prev.level !== c.level || prev.detail !== c.detail) {
      // Changed shape — a warning that became a failure is news.
      fire.push({ ...c, kind: 'changed', since: prev.since });
    } else if (!prev.lastAlert || (nowMs - Date.parse(prev.lastAlert)) / 3600000 >= REMIND_AFTER_H) {
      fire.push({ ...c, kind: 'reminder', since: prev.since });
    }
  }

  for (const id of Object.keys(open)) {
    if (!nextOpen[id]) clear.push({ id, was: open[id] });
  }

  for (const f of fire) nextOpen[f.id].lastAlert = new Date(nowMs).toISOString();
  return { fire, clear, nextOpen };
}

const ago = iso => {
  const h = (Date.now() - Date.parse(iso)) / 3600000;
  if (h < 1) return Math.max(1, Math.round(h * 60)) + ' minutes';
  if (h < 48) return Math.round(h) + ' hours';
  return Math.round(h / 24) + ' days';
};

// What to actually do about it. An alert that says "disk warn" at 2am is a
// puzzle; an alert that says which command to run is a task.
const RENDER_REMEDY = {
  server:   'Render dashboard → buildlogger → Logs and Events. If a deploy broke it, see OPERATIONS.md "Rolling back on Render"',
  database: 'usually a full disk. Render Shell: df -h /var/data && ls -l /var/data',
  storage:  'check the R2 token has not expired or been rotated in the Cloudflare dashboard',
  disk:     'Render Shell: du -sh /var/data/*; local photos can move to R2 with node tools/migrate-blobs.js; or grow the disk in the dashboard',
  backup:   'Render Shell: node tools/backup.js and read the error',
  restore:  'the backups are not restorable. Render Shell NOW: node tools/backup.js && node tools/restore-check.js',
  scheduler:'Render Shell: cat /var/data/ops-schedule.json — shows which scheduled job failed and any undelivered alerts',
};
const REMEDY_HOST = {
  server:   'ssh in and run: systemctl status buildlogger, then journalctl -u buildlogger -n 100',
  database: 'usually a full disk or a bad mount. Check: df -h and ls -l $DATA_DIR',
  storage:  'check the R2 token has not expired or been rotated in the Cloudflare dashboard',
  disk:     'free space: node tools/backup.js prunes old backups; also check journal size with journalctl --disk-usage',
  backup:   'run it by hand and read the error: node tools/backup.js',
  restore:  'the backups are not restorable. Take a fresh one and check it NOW: node tools/backup.js && node tools/restore-check.js',
};
// Render sets RENDER=true in every service; there is no systemctl there.
const REMEDY = process.env.RENDER ? RENDER_REMEDY : REMEDY_HOST;

async function main() {
  if (TEST) {
    await deliver(`${SITE_NAME}: test alert`,
      'If this reached your phone, the watchdog can reach you.\n\n' +
      'This is what a real alert will look like. It will name the problem, ' +
      'how long it has been going on, and the command to run.', { urgent: false });
    process.exit(0);
  }

  const state = readState();
  const checks = await gather();
  const { fire, clear, nextOpen } = decide(checks, state);

  const problems = checks.filter(c => c.level !== 'ok');
  if (!problems.length) say('  all clear');
  else problems.forEach(c => say(`  ${c.level.toUpperCase()} ${c.id}: ${c.detail}`));

  const toFire = FORCE ? problems.map(c => ({ ...c, kind: 'forced', since: new Date().toISOString() }))
                       : fire;

  // One message per delivery, not one per problem — a phone that buzzes five
  // times for one incident trains you to swipe all five away.
  if (toFire.length) {
    const urgent = toFire.some(c => c.urgent);
    const lead = toFire.length === 1 ? toFire[0] : null;
    const title = lead
      ? `${SITE_NAME}: ${lead.id} ${lead.level === 'fail' ? 'FAILED' : 'needs attention'}`
      : `${SITE_NAME}: ${toFire.length} problems`;

    const body = toFire.map(c => {
      const head = `${c.level === 'fail' ? '[DOWN]' : '[WARN]'} ${c.id}` +
                   (c.kind === 'reminder' ? ` (still, ${ago(c.since)})` : '');
      const fix = REMEDY[c.id] ? `\n  → ${REMEDY[c.id]}` : '';
      return `${head}\n  ${c.detail}${fix}`;
    }).join('\n\n');

    await deliver(title, body, { urgent });
  }

  if (clear.length) {
    const body = clear.map(c =>
      `${c.id} is back to normal (was: ${c.was.detail}, for ${ago(c.was.since)})`).join('\n');
    await deliver(`${SITE_NAME}: recovered`, body, { good: true });
  }

  writeState({ open: nextOpen, lastRun: new Date().toISOString() });
  if (EMIT) process.stdout.write('\n' + JSON.stringify({ alerts: emitted }) + '\n');

  // Exit code mirrors severity, so a cron MAILTO or a systemd OnFailure= has
  // something to key off even with no alert channel configured.
  process.exit(checks.some(c => c.level === 'fail') ? 1 : 0);
}

module.exports = { decide, gather, REMEDY };

if (require.main === module) {
  main().catch(e => { console.error('Watchdog itself failed: ' + (e && e.stack || e)); process.exit(2); });
}
