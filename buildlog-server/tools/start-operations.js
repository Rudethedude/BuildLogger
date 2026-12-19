/* ===========================================================================
   start-operations.js — the one call server.js makes to turn on scheduled
   backups, restore drills and the watchdog on this runtime.

   Wire-up (in server.js, inside app.listen's callback):

     const ops = require('./tools/start-operations').startOperations({
       // Optional. Resolve ONLY when the message was accepted for delivery,
       // reject otherwise. msg = { subject, text, urgent }.
       alert: msg => sendOpsMail(msg),
     });
     // and, in /api/health, add: ...(ops ? [ops.healthCheck()] : [])
     // and on SIGTERM:          if (ops) await ops.stop();

   Returns null (and schedules nothing) when:
     · OPS_SCHEDULER=off            — restore-check's throwaway server sets
                                      this, so a drill never schedules a drill
     · NODE_ENV is not production   — unless OPS_SCHEDULER=on; local dev and
                                      the test suites stay quiet by default

   Alert channels: the `alert` function above (email through the server's own
   mailer) and/or ntfy when NTFY_TOPIC is set. With neither, alerts are kept
   in DATA_DIR/ops-schedule.json and the health check warns about it.
   =========================================================================== */
'use strict';
const path = require('path');
const { createOperations, ntfyChannel } = require('./operations');

function startOperations({ alert, dataDir, log, env = process.env } = {}) {
  const mode = String(env.OPS_SCHEDULER || '').toLowerCase();
  if (mode === 'off' || mode === '0' || mode === 'false') return null;
  if (env.NODE_ENV !== 'production' && mode !== 'on') return null;

  const channels = [];
  if (typeof alert === 'function') {
    channels.push({ name: 'email', send: msg => Promise.resolve().then(() => alert(msg)) });
  }
  const ntfy = ntfyChannel({ topic: env.NTFY_TOPIC, base: env.NTFY_URL || 'https://ntfy.sh',
                             clickUrl: env.PUBLIC_URL });
  if (ntfy) channels.push(ntfy);

  const ops = createOperations({
    dataDir: dataDir || env.DATA_DIR || path.join(__dirname, '..', 'data'),
    toolsDir: __dirname,
    channels, log,
  });
  return ops.start();
}

module.exports = { startOperations };
