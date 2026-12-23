'use strict';

// Private LAN relay for omp /collab.
// Wire-compatible with packages/collab-web/scripts/local-relay.ts:
//   GET /r/<roomId>?role=host|guest -> WebSocket
//   host binary frame: 4-byte BE peerId (0 = broadcast) + sealed payload -> forwarded unchanged
//   guest binary frame: first 4 bytes rewritten to sender's peerId -> forwarded to host
//   TEXT to host: {"t":"peer-joined","peer":N} / {"t":"peer-left","peer":N}
//   host disconnect: TEXT {"t":"room-closed"} to guests, then close 4001
// The relay never sees plaintext; payloads are AES-GCM sealed end to end.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 7466);
const HOST = process.env.HOST || '0.0.0.0';
const LOOPBACK_PORT = Number(process.env.LOOPBACK_PORT || 7467);
const LOOPBACK_HOST = process.env.LOOPBACK_HOST || '127.0.0.1';
const BASE = __dirname;
const TLS_CERT = process.env.TLS_CERT || path.join(BASE, 'tls', 'server.crt');
const TLS_KEY = process.env.TLS_KEY || path.join(BASE, 'tls', 'server.key');
const CA_CERT = process.env.CA_CERT || path.join(BASE, 'tls', 'ca.crt');
const WEB_DIR = process.env.WEB_DIR || path.join(BASE, 'web');
const MAX_GUESTS = Number(process.env.MAX_GUESTS || 64);
const MAX_PAYLOAD = Number(process.env.MAX_PAYLOAD || 64 * 1024 * 1024);
const ADMIN_PORT = Number(process.env.ADMIN_PORT || 8100);
const ADMIN_HOST = process.env.ADMIN_HOST || '127.0.0.1';
const ADMIN_HOSTNAME = 'dashboard.joeai.live';

const ROOM_PATH_RE = /^\/r\/([A-Za-z0-9_-]{10,64})$/;
const ROOT = path.resolve(WEB_DIR);

/** roomId -> { host, guests: Map<peerId, ws>, nextPeerId } */
const rooms = new Map();
let nextRoomSeq = 1;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.crt': 'application/x-x509-ca-cert',
  '.txt': 'text/plain; charset=utf-8',
};

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function sendText(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}

function sendBinary(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(data, { binary: true }); } catch {}
  }
}

function closeRoom(room) {
  for (const guest of room.guests.values()) {
    sendText(guest, { t: 'room-closed' });
    try { guest.close(4001, 'room closed'); } catch {}
  }
  room.guests.clear();
}

function handleOpen(ws) {
  const { roomId, role } = ws.data;
  if (role === 'host') {
    if (rooms.has(roomId)) {
      try { ws.close(4009, 'a host is already connected for this room'); } catch {}
      return;
    }
    const room = { host: ws, guests: new Map(), nextPeerId: 1, seq: nextRoomSeq++ };
    rooms.set(roomId, room);
    log(`room opened (${room.seq}), rooms=${rooms.size}`);
    return;
  }
  const room = rooms.get(roomId);
  if (!room) {
    try { ws.close(4004, 'no such room'); } catch {}
    return;
  }
  if (room.guests.size >= MAX_GUESTS) {
    try { ws.close(4029, 'room is full'); } catch {}
    return;
  }
  const peerId = room.nextPeerId++;
  ws.data.peerId = peerId;
  ws.data.roomSeq = room.seq;
  room.guests.set(peerId, ws);
  sendText(room.host, { t: 'peer-joined', peer: peerId });
  log(`room ${room.seq}: guest joined peer=${peerId}, guests=${room.guests.size}`);
}

function handleMessage(ws, data, isBinary) {
  if (!isBinary) return;  // clients never send TEXT control frames
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const roomId = ws.data.roomId;
  const room = rooms.get(roomId);
  if (!room) return;

  if (ws.data.role === 'host') {
    if (buf.length < 4) return;
    const peerId = buf.readUInt32BE(0);
    if (peerId === 0) {
      for (const guest of room.guests.values()) sendBinary(guest, buf);
    } else {
      const guest = room.guests.get(peerId);
      if (guest) sendBinary(guest, buf);
    }
    return;
  }

  if (buf.length < 4) return;
  buf.writeUInt32BE(ws.data.peerId >>> 0, 0);
  sendBinary(room.host, buf);
}

function handleClose(ws) {
  const { roomId, role, peerId } = ws.data;
  const room = rooms.get(roomId);
  if (!room) return;
  if (role === 'host') {
    // A rejected second host's close must not tear down the live room.
    if (room.host !== ws) return;
    rooms.delete(roomId);
    closeRoom(room);
    log(`room ${room.seq}: host closed, rooms=${rooms.size}`);
    return;
  }
  if (room.guests.get(peerId) === ws) {
    room.guests.delete(peerId);
    sendText(room.host, { t: 'peer-left', peer: peerId });
    log(`room ${room.seq}: guest left peer=${peerId}, guests=${room.guests.size}`);
  }
}

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('bad path');
    return;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  let servePath = file;
  const acceptsBr = /\bbr\b/.test(req.headers['accept-encoding'] || '');
  if (acceptsBr) {
    const brFile = file + '.br';
    try {
      if (fs.statSync(brFile).isFile()) servePath = brFile;
    } catch {
      // No precompressed sidecar; serve the original.
    }
  }
  let stat;
  try { stat = fs.statSync(servePath); } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const hashed = /^\.?[a-z0-9]{8}\.(js|css)$/i.test(path.basename(file));
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': ext === '.html' ? 'no-cache' : hashed ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
  };
  if (servePath !== file) {
    headers['Content-Encoding'] = 'br';
    headers['Vary'] = 'Accept-Encoding';
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  fs.createReadStream(servePath).pipe(res);
}

function proxyAdmin(req, res) {
  const headers = { ...req.headers, host: ADMIN_HOSTNAME };
  delete headers['accept-encoding'];
  delete headers['connection'];
  const upstream = http.request(
    { host: ADMIN_HOST, port: ADMIN_PORT, method: req.method, path: req.url, headers },
    upstreamRes => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'agents backend unavailable' }));
    } else {
      res.end();
    }
  });
  req.pipe(upstream);
}

function isAdminPath(pathname) {
  return (
    pathname === '/agents' ||
    pathname.startsWith('/agents/') ||
    pathname === '/api/agents' ||
    pathname.startsWith('/api/agents/') ||
    pathname === '/login' ||
    pathname === '/logout'
  );
}

const requestHandler = (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'https://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('bad request');
    return;
  }
  if (isAdminPath(url.pathname)) {
    proxyAdmin(req, res);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain', Allow: 'GET, HEAD' });
    res.end('method not allowed');
    return;
  }
  if (url.pathname === '/healthz') {
    const body = JSON.stringify({
      ok: true,
      rooms: rooms.size,
      connections: wss.clients.size,
      uptime: Math.round(process.uptime()),
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  if (url.pathname === '/ca.crt') {
    try {
      const pem = fs.readFileSync(CA_CERT);
      res.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="omp-collab-ca.crt"',
        'Content-Length': pem.length,
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : pem);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
    return;
  }
  if (url.pathname.startsWith('/r/')) {
    res.writeHead(426, { 'Content-Type': 'text/plain', Upgrade: 'websocket' });
    res.end('websocket upgrade required');
    return;
  }
  serveStatic(req, res, url.pathname);
};

let wss;
const server = https.createServer({
  cert: fs.readFileSync(TLS_CERT),
  key: fs.readFileSync(TLS_KEY),
  minVersion: 'TLSv1.2',
}, requestHandler);

wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: MAX_PAYLOAD,
  clientTracking: true,
});

function handleUpgrade(req, socket, head) {
  let url;
  try {
    url = new URL(req.url, 'https://localhost');
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const match = ROOM_PATH_RE.exec(url.pathname);
  const role = url.searchParams.get('role');
  if (!match || (role !== 'host' && role !== 'guest')) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.data = { roomId: match[1], role, peerId: 0 };
    wss.emit('connection', ws, req);
  });
}
server.on('upgrade', handleUpgrade);

// Plain HTTP/WSS on loopback for the Cloudflare tunnel origin (localhost:7467).
const loopbackServer = LOOPBACK_PORT > 0 ? http.createServer(requestHandler) : null;
if (loopbackServer) {
  loopbackServer.on('upgrade', handleUpgrade);
  loopbackServer.on('error', (err) => {
    console.error('loopback server error:', err.message);
    process.exit(1);
  });
  loopbackServer.listen(LOOPBACK_PORT, LOOPBACK_HOST, () => {
    log(`loopback HTTP relay listening on http://${LOOPBACK_HOST}:${LOOPBACK_PORT} (tunnel origin)`);
  });
}

wss.on('connection', (ws) => {
  ws.on('error', () => {});
  ws.on('message', (data, isBinary) => handleMessage(ws, data, isBinary));
  ws.on('close', () => handleClose(ws));
  handleOpen(ws);
});

wss.on('error', (err) => {
  console.error('websocket server error:', err.message);
});

server.on('error', (err) => {
  console.error('relay server error:', err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log(`omp private collab relay listening on wss://${HOST}:${PORT} (web=${ROOT})`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down (${signal})`);
  for (const room of rooms.values()) {
    closeRoom(room);
    try { room.host.close(1001, 'relay shutting down'); } catch {}
  }
  rooms.clear();
  wss.close();
  if (loopbackServer) loopbackServer.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
