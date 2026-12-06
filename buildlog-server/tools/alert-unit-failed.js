#!/usr/bin/env node
/* ===========================================================================
   alert-unit-failed.js — tell someone when a scheduled job failed.

   A systemd timer that fails is silent by default. A backup that has been
   failing since March looks exactly like one that has been working since
   March, right up until the morning you need it. Every scheduled unit in
   deploy/ carries OnFailure=buildlogger-alert@%n.service, which lands here.

     node tools/alert-unit-failed.js buildlogger-backup.service

   Uses the same NTFY_TOPIC / ALERT_EMAIL settings as the watchdog, so there
   is one place to configure where alerts go.
   =========================================================================== */
'use strict';
const { execFileSync } = require('child_process');

const unit = process.argv[2] || 'a BuildLogger job';
const SITE_NAME   = process.env.SITE_NAME || 'BuildLogger';
const NTFY_URL    = (process.env.NTFY_URL || 'https://ntfy.sh').replace(/\/+$/, '');
const NTFY_TOPIC  = process.env.NTFY_TOPIC || '';
const ALERT_EMAIL = process.env.ALERT_EMAIL || '';

// The last few log lines turn "the backup failed" into something actionable
// without an ssh session. Best effort: journalctl may not be readable, and a
// missing log is no reason to swallow the alert.
function tail(n) {
  try {
    return execFileSync('journalctl', ['-u', unit, '-n', String(n), '--no-pager', '-o', 'cat'],
                        { encoding: 'utf8', timeout: 10000 }).trim();
  } catch (e) { return '(could not read the journal: ' + e.message + ')'; }
}

const WHAT = {
  'buildlogger-backup.service':
    'The nightly database backup did not complete. Photos are unaffected — they are in R2 — ' +
    'but the record of which photo belongs to which job is now only on this server.\n' +
    'Run it by hand and read the error:  node tools/backup.js',
  'buildlogger-restore-check.service':
    'The weekly restore verification failed. This means the backups may not be restorable. ' +
    'Treat it as urgent.\nRun:  node tools/backup.js && node tools/restore-check.js',
};

async function main() {
  const logs = tail(12);
  const title = `${SITE_NAME}: ${unit} FAILED`;
  const body = [
    WHAT[unit] || `The scheduled job ${unit} exited with an error.`,
    '',
    'Last log lines:',
    logs.split('\n').slice(-12).join('\n'),
  ].join('\n');

  let delivered = false;

  if (NTFY_TOPIC) {
    try {
      const res = await fetch(`${NTFY_URL}/${encodeURIComponent(NTFY_TOPIC)}`, {
        method: 'POST',
        headers: {
          // Header values must be latin-1; strip anything else rather than
          // losing the whole alert to an encoding error.
          Title: title.replace(/[^\x20-\x7e]/g, '-'),
          Priority: 'urgent',
          Tags: 'rotating_light',
        },
        body,
      });
      delivered = res.ok;
      if (!res.ok) console.error('ntfy refused the alert: HTTP ' + res.status);
    } catch (e) { console.error('ntfy unreachable: ' + e.message); }
  }

  if (ALERT_EMAIL && process.env.SMTP_URL) {
    try {
      const nodemailer = require('nodemailer');
      await nodemailer.createTransport(process.env.SMTP_URL).sendMail({
        from: process.env.SMTP_FROM || `${SITE_NAME} <no-reply@buildlog.app>`,
        to: ALERT_EMAIL, subject: title, text: body,
      });
      delivered = true;
    } catch (e) { console.error('Alert email failed: ' + e.message); }
  }

  // Always print. With no channel configured this is what MAILTO= in cron or
  // a human reading the journal will find.
  console.error('\n' + title + '\n' + body + '\n');
  if (!delivered) console.error('(no alert channel reached — set NTFY_TOPIC or ALERT_EMAIL)');
  process.exit(0);
}

main().catch(e => { console.error('alert-unit-failed itself failed: ' + e.message); process.exit(0); });
