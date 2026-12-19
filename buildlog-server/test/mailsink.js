// mailsink.js — a tiny local SMTP server for tests. Nothing leaves the
// machine. Speaks just enough SMTP for nodemailer: EHLO, AUTH PLAIN, MAIL,
// RCPT, DATA, RSET, NOOP, QUIT. No TLS.
//
//   const sink = await require('./mailsink').start(2525);
//   sink.mode = 'accept' | 'reject-rcpt' | 'reject-data' | 'bad-auth';
//   sink.messages → [{ from, to: [...], data }]
//   await sink.close();
const net = require('node:net');

function start(port, { user = 'mailer', pass = 'sink-test-password' } = {}) {
  const sink = { mode: 'accept', messages: [], sessions: 0 };
  const sockets = new Set();
  const server = net.createServer(sock => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    sink.sessions++;
    let buf = '';
    let inData = false;
    let msg = null;
    const say = line => sock.write(line + '\r\n');
    say('220 mailsink ESMTP ready');
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          msg.data = buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          if (sink.mode === 'reject-data') { say('554 5.6.0 message refused by test sink'); }
          else { sink.messages.push(msg); say('250 2.0.0 queued'); }
          msg = null;
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') { say('250-mailsink'); say('250-AUTH PLAIN'); say('250 8BITMIME'); }
        else if (cmd === 'AUTH') {
          const parts = line.split(' ');
          const decoded = Buffer.from(parts[2] || '', 'base64').toString('utf8').split('\0');
          const good = sink.mode !== 'bad-auth' && decoded[1] === user && decoded[2] === pass;
          say(good ? '235 2.7.0 authenticated' : '535 5.7.8 authentication failed');
        }
        else if (cmd === 'MAIL') { msg = { from: line.replace(/^MAIL FROM:\s*/i, ''), to: [] }; say('250 2.1.0 ok'); }
        else if (cmd === 'RCPT') {
          if (sink.mode === 'reject-rcpt') { say('550 5.1.1 mailbox unavailable'); }
          else { if (msg) msg.to.push(line.replace(/^RCPT TO:\s*/i, '')); say('250 2.1.5 ok'); }
        }
        else if (cmd === 'DATA') { inData = true; say('354 end with <CRLF>.<CRLF>'); }
        else if (cmd === 'RSET') { msg = null; say('250 2.0.0 ok'); }
        else if (cmd === 'NOOP') { say('250 2.0.0 ok'); }
        else if (cmd === 'QUIT') { say('221 2.0.0 bye'); sock.end(); return; }
        else { say('502 5.5.2 not implemented'); }
      }
    });
  });
  sink.close = () => new Promise(resolve => {
    for (const s of sockets) s.destroy();
    server.close(() => resolve());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(sink));
  });
}

module.exports = { start };
