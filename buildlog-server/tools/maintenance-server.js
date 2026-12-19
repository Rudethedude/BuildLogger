#!/usr/bin/env node
/* ===========================================================================
   maintenance-server.js — keep the service "up" with NOTHING writing to the
   database, so a data restore can happen on Render.

   On Render the persistent disk is only mounted while the service runs, and
   the Render Shell only exists while it runs. Stopping (suspending) the
   service takes the disk away with it. So "stop the writers, keep the disk"
   is done by temporarily changing the service's Start Command to:

       node tools/maintenance-server.js

   and deploying. Render stops the real server before starting this one (a
   service with a disk never runs two instances), so when this is answering,
   no BuildLogger code is touching DATA_DIR.

   This process:
     · never opens the database
     · answers /api/health and /api/ping with 200 {status:"maintenance"} so
       Render's health check passes and the deploy completes
     · answers everything else with 503 + Retry-After; the apps keep their
       queued photos and changes and retry later
     · holds DATA_DIR/MAINTENANCE while running — tools/restore-apply.js
       refuses to touch the database without it

   Change the Start Command back to `node server.js` to end maintenance.
   =========================================================================== */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const LOCK = path.join(DATA_DIR, 'MAINTENANCE');
const PORT = Number(process.env.PORT || 3000);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, host: os.hostname(),
                                        since: new Date().toISOString() }, null, 2));
const cleanup = () => {
  try {
    const cur = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(LOCK);
  } catch (e) {}
};

const server = http.createServer((req, res) => {
  const url = String(req.url || '').split('?')[0];
  if (url === '/api/health' || url === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, status: 'maintenance',
                                    summary: 'down for maintenance — data is safe, try again shortly' }));
  }
  res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '600', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'BuildLogger is down for maintenance. Your changes are kept on this device and will send when it is back.' }));
});

server.listen(PORT, () => {
  console.log(`BuildLogger MAINTENANCE mode on :${PORT} — database untouched; lock ${LOCK}`);
});
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { server.close(); cleanup(); process.exit(0); });
}
process.on('exit', cleanup);
