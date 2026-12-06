// Zombie Survival: the multiplayer relay for http://game.lan
//
//   node server/relay.js
//
// Uses only Node's own modules (nothing to npm install). Listens on PORT (default 8094).
// The game connects to ws://<the page's host>/ws, and nginx forwards /ws to this program.
//
// Everyone who connects plays in the same world. The first player is the "host": their browser moves
// the zombies and decides where the loot is, and the other players' browsers follow along.
// This program doesn't know anything about the game: it hands out player numbers and the world
// "seed" (so everyone builds the same city), keeps track of who the host is, and passes messages on.
// It saves nothing.
//
// Settings (environment variables, all optional):
//   PORT=8094            port to listen on
//   HOST=0.0.0.0         address to listen on (the game's nginx container needs to reach it)
//   ALLOW_ORIGINS=a,b    page hostnames allowed to connect (default: game.lan, localhost and private LAN addresses)
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 8094;
const HOST = process.env.HOST || '0.0.0.0';
const ALLOW = (process.env.ALLOW_ORIGINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const MAX_PLAYERS = 8;
const MAX_MSG = 64 * 1024;          // biggest message we accept (bytes)
const MAX_BACKLOG = 2 * 1024 * 1024; // a player whose connection can't keep up gets dropped
const RATE = 80, BURST = 160;        // messages per second each player may send
const PING_MS = 15000;               // check that everyone is still there
const MAX_NAME = 16;

const clients = new Map();           // id -> player
let nextId = 1, hostId = null, seed = newSeed();

function newSeed() { return crypto.randomInt(1, 2147483646); }
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- who may connect ----------
function originOk(origin) {
  if (!origin) return true;   // not a browser (a test tool): fine on the LAN
  let h;
  try { h = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  if (ALLOW.length) return ALLOW.includes(h);
  if (h === 'game.lan' || h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [+m[1], +m[2]];
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

// ---------- WebSocket frames (RFC 6455), just the parts we need ----------
function frame(op, payload) {
  const n = payload.length;
  let head;
  if (n < 126) { head = Buffer.alloc(2); head[1] = n; }
  else if (n < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(n, 6); }
  head[0] = 0x80 | op;
  return Buffer.concat([head, payload]);
}
function sendRaw(c, text) {
  if (c.closed || !c.sock.writable) return;
  if (c.sock.writableLength > MAX_BACKLOG) { drop(c, 1008, 'too slow'); return; }
  c.sock.write(frame(0x1, Buffer.from(text)));
}
const send = (c, obj) => sendRaw(c, JSON.stringify(obj));
function toOthers(c, obj) {
  const text = JSON.stringify(obj);
  for (const d of clients.values()) if (d !== c) sendRaw(d, text);
}

function drop(c, code = 1000, why = '') {
  if (c.closed) return;
  c.closed = true;
  try {
    const p = Buffer.alloc(2); p.writeUInt16BE(code, 0);
    c.sock.end(frame(0x8, p));
  } catch { /* already gone */ }
  setTimeout(() => c.sock.destroy(), 1000).unref();
  leave(c, why);
}

function onData(c, chunk) {
  c.missed = 0;   // anything at all from them means they're still there
  c.buf = c.buf.length ? Buffer.concat([c.buf, chunk]) : chunk;
  if (c.buf.length > MAX_MSG + 16) return drop(c, 1009, 'message too big');
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) {
      if (b.length < 10) return;
      if (b.readUInt32BE(2) !== 0) return drop(c, 1009, 'message too big');
      len = b.readUInt32BE(6); off = 10;
    }
    if (!masked) return drop(c, 1002, 'unmasked frame');
    if (len > MAX_MSG) return drop(c, 1009, 'message too big');
    if (b.length < off + 4 + len) return;   // wait for the rest
    const mask = b.subarray(off, off + 4);
    const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
    c.buf = b.subarray(off + 4 + len);

    if (op === 0x8) return drop(c, 1000, 'closed');                         // close
    if (op === 0x9) { if (!c.closed) c.sock.write(frame(0xA, data)); continue; } // ping -> pong
    if (op === 0xA) continue;                                                 // pong (onData already counted it)
    if (op === 0x1 || op === 0x2 || op === 0x0) {                             // text, binary, continuation
      if (op !== 0x0) { c.parts = []; c.partLen = 0; }
      c.parts.push(data); c.partLen += len;
      if (c.partLen > MAX_MSG) return drop(c, 1009, 'message too big');
      if (fin) {
        const text = Buffer.concat(c.parts).toString('utf8');
        c.parts = []; c.partLen = 0;
        onMessage(c, text);
        if (c.closed) return;
      }
      continue;
    }
    return drop(c, 1002, 'bad frame');
  }
}

// ---------- the game room ----------
function cleanName(n) {
  return String(n ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, MAX_NAME) || 'Player';
}
function pickHost() {
  // the player who has been here longest and isn't away (tab hidden), else the longest-here one
  const list = [...clients.values()];
  return (list.find(c => !c.away) || list[0] || { id: null }).id;
}
function setHost(id) {
  if (id === hostId) return;
  hostId = id;
  if (id !== null) { log(`host is now player ${id}`); for (const d of clients.values()) send(d, { t: 'host', id }); }
}

function join(sock) {
  const c = { id: nextId++, sock, buf: Buffer.alloc(0), parts: [], partLen: 0, name: 'Player', look: null,
              tokens: BURST, last: Date.now(), missed: 0, away: false, closed: false };
  if (clients.size === 0) seed = newSeed();   // an empty room starts a brand new city
  clients.set(c.id, c);
  if (hostId === null) hostId = c.id;
  send(c, { t: 'welcome', id: c.id, seed, host: hostId,
            players: [...clients.values()].filter(d => d !== c).map(d => ({ id: d.id, name: d.name, look: d.look })) });
  toOthers(c, { t: 'join', id: c.id });
  log(`player ${c.id} joined (${clients.size} playing)`);
  sock.on('data', chunk => { if (!c.closed) onData(c, chunk); });
  sock.on('error', () => {});
  sock.on('close', () => { c.closed = true; leave(c, 'disconnected'); });
}

function leave(c, why) {
  if (!clients.has(c.id)) return;
  clients.delete(c.id);
  log(`player ${c.id} left${why ? ' (' + why + ')' : ''} (${clients.size} playing)`);
  toOthers(c, { t: 'leave', id: c.id });
  if (c.id === hostId) { hostId = null; setHost(pickHost()); }
}

function onMessage(c, text) {
  const now = Date.now();
  c.tokens = Math.min(BURST, c.tokens + (now - c.last) / 1000 * RATE); c.last = now;
  if (c.tokens < 1) return;   // sending too fast: ignore
  c.tokens--;
  let m;
  try { m = JSON.parse(text); } catch { return; }
  if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string' || m.t.length > 12) return;

  if (m.t === 'hello') {      // name and character look (new players get these in their welcome)
    c.name = cleanName(m.name);
    c.look = m.look && typeof m.look === 'object' && !Array.isArray(m.look) ? m.look : null;
    toOthers(c, { t: 'look', from: c.id, name: c.name, look: c.look });
    return;
  }
  if (m.t === 'away') {       // tab hidden: the browser slows it right down, so it shouldn't run the zombies
    c.away = !!m.v;
    if (c.away && c.id === hostId) { const h = pickHost(); if (h !== null && !clients.get(h).away) setHost(h); }
    return;
  }
  m.from = c.id;
  if (m.to !== undefined) {   // a message for one player
    const d = clients.get(m.to);
    if (d) sendRaw(d, JSON.stringify(m));
    return;
  }
  toOthers(c, m);
}

// ---------- the server ----------
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`Zombie Survival relay: ${clients.size} playing\n`);
});
server.on('upgrade', (req, sock) => {
  sock.on('error', () => {});
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return;
  }
  if (!originOk(req.headers.origin)) { sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
  if (clients.size >= MAX_PLAYERS) { sock.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
             `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.setNoDelay(true);
  join(sock);
});
// say hello to everyone now and then, and drop anyone who hasn't answered for a long time
// (a browser tab in the background can be slow to answer, so give it 3 chances: about 45 seconds)
setInterval(() => {
  for (const c of clients.values()) {
    if (++c.missed > 3) { drop(c, 1001, 'no answer'); continue; }
    if (!c.closed) c.sock.write(frame(0x9, Buffer.alloc(0)));
  }
}, PING_MS).unref();

server.listen(PORT, HOST, () => log(`Zombie Survival relay listening on ${HOST}:${PORT}`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  for (const c of clients.values()) drop(c, 1001, 'server stopping');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
});
