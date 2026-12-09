// NEON APEX online race server.
// Plain HTTP for /health and a WebSocket at /ws for the rooms. All state lives
// in memory: rooms, players, laps and finish order. No database is required.
// Render starts this file with `npm start` and gives it process.env.PORT.

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8787);
const VERSION = '1.0.0';
const MAX_PLAYERS = 4;
const LAPS = 3;
const COUNTDOWN_MS = 3200;
const TICK_MS = 50; // relays cars 20 times a second
const RACE_TIMEOUT_MS = 6 * 60 * 1000;
const FINISH_GRACE_MS = 45 * 1000;
const LOBBY_TTL_MS = 30 * 60 * 1000;
const MAX_STATE_HZ = 30;

// Circuits that can be raced online. Endless has no finish line, so it is not
// in the list; an unknown id falls back to APEX GP.
const TRACKS = new Set(['apex', 'harbor', 'summit', 'switchback']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const rooms = new Map();
const sockets = new Map();
const startedAt = Date.now();

const log = (...args) => console.log(new Date().toISOString(), ...args);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

function cleanName(raw) {
  const text = String(raw ?? '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (text || 'RACER').slice(0, 14);
}

function makeCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
}

function json(res, status, body, extra = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    ...extra,
  });
  res.end(data);
}

// ------------------------------------------------------------------ HTTP

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  if (url.pathname === '/health') {
    let players = 0;
    for (const room of rooms.values()) players += room.players.size;
    json(res, 200, {
      ok: true,
      service: 'neon-apex-online',
      version: VERSION,
      rooms: rooms.size,
      players,
      uptime: Math.round((Date.now() - startedAt) / 1000),
      now: Date.now(),
    });
    return;
  }

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end('NEON APEX online server. WebSocket: /ws. Health: /health\n');
    return;
  }

  json(res, 404, { ok: false, error: 'not found' });
});

// ---------------------------------------------------------------- websocket

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

function send(ws, message) {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(message));
  } catch (err) {
    log('send failed', err.message);
  }
}

function broadcast(room, message) {
  for (const player of room.players.values()) send(player.ws, message);
}

function publicRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    trackId: room.trackId,
    laps: room.laps,
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      slot: p.slot,
    })),
  };
}

function broadcastRoom(room) {
  broadcast(room, { t: 'room', room: publicRoom(room) });
}

function takeSlot(room) {
  const used = new Set([...room.players.values()].map((p) => p.slot));
  for (let slot = 0; slot < MAX_PLAYERS; slot++) if (!used.has(slot)) return slot;
  return -1;
}

function createRoom() {
  const room = {
    code: makeCode(),
    hostId: null,
    phase: 'lobby',
    trackId: 'apex',
    laps: LAPS,
    players: new Map(),
    createdAt: Date.now(),
    lastActivity: Date.now(),
    startAt: 0,
    raceStartedAt: 0,
    firstFinishAt: 0,
    goTimer: null,
    finishOrder: [],
  };
  rooms.set(room.code, room);
  return room;
}

function destroyRoom(room) {
  if (room.goTimer) clearTimeout(room.goTimer);
  room.goTimer = null;
  rooms.delete(room.code);
}

function leaveRoom(ws, reason = 'leave') {
  const meta = ws.meta;
  if (!meta || !meta.room) return;
  const room = rooms.get(meta.room);
  meta.room = null;
  meta.state = null;
  if (!room) return;

  const player = room.players.get(meta.id);
  if (!player) return;
  room.players.delete(meta.id);
  room.lastActivity = Date.now();

  broadcast(room, {
    t: 'left',
    id: player.id,
    name: player.name,
    hostId: room.hostId,
    reason,
  });

  if (room.players.size === 0) {
    destroyRoom(room);
    return;
  }

  if (room.hostId === player.id) {
    room.hostId = room.players.keys().next().value;
  }

  if (room.phase === 'racing') {
    const allHome = [...room.players.values()].every((p) => p.finishPlace);
    if (allHome) endRace(room, 'all');
  }

  broadcastRoom(room);
}

function joinRoom(ws, room, name) {
  if (room.players.size >= MAX_PLAYERS) {
    send(ws, { t: 'error', message: 'That room is full (4 players).' });
    return false;
  }
  if (room.phase !== 'lobby') {
    send(ws, { t: 'error', message: 'That race already started. Ask the host for a new room.' });
    return false;
  }
  const slot = takeSlot(room);
  if (slot < 0) {
    send(ws, { t: 'error', message: 'That room is full (4 players).' });
    return false;
  }

  const player = {
    id: ws.meta.id,
    name: cleanName(name),
    slot,
    ws,
    joinedAt: Date.now(),
    state: null,
    finishPlace: 0,
    finishTime: 0,
  };
  room.players.set(player.id, player);
  room.lastActivity = Date.now();
  if (!room.hostId) room.hostId = player.id;
  ws.meta.room = room.code;

  send(ws, {
    t: 'welcome',
    id: player.id,
    name: player.name,
    serverNow: Date.now(),
    laps: room.laps,
    countdownMs: COUNTDOWN_MS,
    room: publicRoom(room),
  });
  broadcastRoom(room);
  return true;
}

function startRace(room) {
  if (room.phase !== 'lobby' && room.phase !== 'finished') return;
  if (room.players.size === 0) return;
  room.phase = 'countdown';
  room.startAt = Date.now() + COUNTDOWN_MS;
  room.raceStartedAt = 0;
  room.firstFinishAt = 0;
  room.finishOrder = [];
  room.lastActivity = Date.now();
  for (const player of room.players.values()) {
    player.state = null;
    player.finishPlace = 0;
    player.finishTime = 0;
  }

  broadcast(room, {
    t: 'countdown',
    startAt: room.startAt,
    serverNow: Date.now(),
    countdownMs: COUNTDOWN_MS,
    trackId: room.trackId,
    laps: room.laps,
  });
  broadcastRoom(room);

  if (room.goTimer) clearTimeout(room.goTimer);
  room.goTimer = setTimeout(() => {
    room.goTimer = null;
    if (rooms.get(room.code) !== room || room.phase !== 'countdown') return;
    beginRace(room);
  }, COUNTDOWN_MS + 15);
}

function beginRace(room) {
  if (room.phase !== 'countdown') return;
  room.phase = 'racing';
  room.raceStartedAt = Date.now();
  room.lastActivity = Date.now();
  broadcast(room, { t: 'go', startAt: room.startAt, serverNow: Date.now() });
  broadcastRoom(room);
  log(`race started in ${room.code} with ${room.players.size} player(s)`);
}

function finishPlayer(room, player) {
  if (room.phase !== 'racing' || player.finishPlace) return;
  // The finish message can arrive between two 20 Hz states. The client has
  // crossed the line, so keep the final lap count at the race distance.
  player.state = {
    ...(player.state || { x: 0, y: 0, z: 0, yaw: 0, dist: 0, speed: 0 }),
    lap: room.laps,
  };
  player.finishPlace = room.finishOrder.length + 1;
  player.finishTime = Math.max(0, Date.now() - room.startAt);
  room.finishOrder.push(player.id);
  if (!room.firstFinishAt) room.firstFinishAt = Date.now();

  broadcast(room, {
    t: 'finished',
    id: player.id,
    name: player.name,
    place: player.finishPlace,
    time: player.finishTime,
    serverNow: Date.now(),
  });

  const allHome = [...room.players.values()].every((p) => p.finishPlace);
  if (allHome) endRace(room, 'all');
}

function endRace(room, reason = 'all') {
  if (room.phase !== 'racing') return;
  room.phase = 'finished';
  room.lastActivity = Date.now();

  const ranked = [...room.players.values()].sort((a, b) => {
    if (a.finishPlace && b.finishPlace) return a.finishPlace - b.finishPlace;
    if (a.finishPlace) return -1;
    if (b.finishPlace) return 1;
    return (b.state?.dist || 0) - (a.state?.dist || 0);
  });

  const order = ranked.map((p, i) => ({
    id: p.id,
    name: p.name,
    slot: p.slot,
    place: i + 1,
    laps: p.finishPlace ? room.laps : clamp(Math.floor(p.state?.lap || 0), 0, room.laps),
    time: p.finishTime || 0,
    dnf: !p.finishPlace,
  }));

  broadcast(room, { t: 'results', reason, order, serverNow: Date.now() });
  broadcastRoom(room);
  log(`race finished in ${room.code}: ${order.map((p) => `${p.place}.${p.name}${p.dnf ? '(DNF)' : ''}`).join(' ')}`);
}

function handleMessage(ws, raw) {
  let msg;
  try {
    const text = raw.toString();
    if (text.length > 4096) return;
    msg = JSON.parse(text);
  } catch (err) {
    send(ws, { t: 'error', message: 'Bad message.' });
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;

  const meta = ws.meta;
  const now = Date.now();

  if (msg.t === 'create') {
    if (meta.room) leaveRoom(ws, 'switch');
    const room = createRoom();
    joinRoom(ws, room, msg.name);
    log(`room ${room.code} created by ${cleanName(msg.name)}`);
    return;
  }

  if (msg.t === 'join') {
    const code = String(msg.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      send(ws, { t: 'error', message: `Room ${code || '----'} was not found.` });
      return;
    }
    if (meta.room) leaveRoom(ws, 'switch');
    joinRoom(ws, room, msg.name);
    return;
  }

  if (msg.t === 'ping') {
    send(ws, { t: 'pong', now, serverNow: now });
    return;
  }

  const room = meta.room ? rooms.get(meta.room) : null;
  const player = room ? room.players.get(meta.id) : null;
  if (!room || !player) {
    send(ws, { t: 'error', message: 'You are not in a room.' });
    return;
  }

  room.lastActivity = now;

  switch (msg.t) {
    case 'start': {
      if (room.hostId !== meta.id) {
        send(ws, { t: 'error', message: 'Only the host can start the race.' });
        return;
      }
      if (room.phase === 'countdown' || room.phase === 'racing') return;
      if (typeof msg.trackId === 'string' && TRACKS.has(msg.trackId)) room.trackId = msg.trackId;
      startRace(room);
      break;
    }

    case 'state': {
      if (room.phase !== 'racing' || player.finishPlace) return;
      if (now - meta.lastStateAt < 1000 / MAX_STATE_HZ) return;
      meta.lastStateAt = now;

      const x = finite(msg.x) ? clamp(msg.x, -1e6, 1e6) : 0;
      const y = finite(msg.y) ? clamp(msg.y, -1e4, 1e4) : 0;
      const z = finite(msg.z) ? clamp(msg.z, -1e6, 1e6) : 0;
      let yaw = finite(msg.yaw) ? msg.yaw : 0;
      yaw = Math.atan2(Math.sin(yaw), Math.cos(yaw));
      const lap = finite(msg.lap) ? clamp(Math.floor(msg.lap), 0, LAPS) : 0;
      const dist = finite(msg.dist) ? clamp(msg.dist, 0, 5e6) : 0;
      const speed = finite(msg.speed) ? clamp(Math.abs(msg.speed), 0, 250) : 0;

      player.state = { x, y, z, yaw, lap, dist, speed };

      if (lap >= room.laps) finishPlayer(room, player);
      break;
    }

    case 'finish': {
      if (room.phase !== 'racing') return;
      const lap = finite(msg.lap) ? Math.floor(msg.lap) : 0;
      if (lap < room.laps) return; // ignore a finish before the race distance
      finishPlayer(room, player);
      break;
    }

    case 'leave': {
      leaveRoom(ws, 'leave');
      send(ws, { t: 'bye' });
      try {
        ws.close(1000, 'left');
      } catch (err) {
        /* already closing */
      }
      break;
    }

    default:
      break;
  }
}

wss.on('connection', (ws) => {
  const id = randomUUID();
  ws.meta = {
    id,
    room: null,
    state: null,
    lastStateAt: 0,
    alive: true,
  };
  sockets.set(id, ws);
  send(ws, {
    t: 'welcome',
    id,
    serverNow: Date.now(),
    laps: LAPS,
    countdownMs: COUNTDOWN_MS,
    room: null,
  });

  ws.on('pong', () => {
    ws.meta.alive = true;
  });
  ws.on('message', (raw) => {
    try {
      handleMessage(ws, raw);
    } catch (err) {
      log('message failed', err.stack || err.message);
      send(ws, { t: 'error', message: 'Server error.' });
    }
  });
  ws.on('close', () => {
    leaveRoom(ws, 'disconnect');
    sockets.delete(id);
  });
  ws.on('error', (err) => log('socket error', err.message));
});

// -------------------------------------------------------------- room ticker

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.phase === 'countdown' && now >= room.startAt) beginRace(room);
    if (room.phase !== 'racing') continue;

    const players = [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      slot: p.slot,
      x: p.state ? p.state.x : 0,
      y: p.state ? p.state.y : 0,
      z: p.state ? p.state.z : 0,
      yaw: p.state ? p.state.yaw : 0,
      speed: p.state ? p.state.speed : 0,
      lap: p.state ? p.state.lap : 0,
      dist: p.state ? p.state.dist : 0,
      finished: !!p.finishPlace,
      place: p.finishPlace,
    }));
    broadcast(room, { t: 'states', now, startAt: room.startAt, players });

    if (room.firstFinishAt && now - room.firstFinishAt > FINISH_GRACE_MS) {
      endRace(room, 'grace');
    } else if (room.raceStartedAt && now - room.raceStartedAt > RACE_TIMEOUT_MS) {
      endRace(room, 'timeout');
    }
  }
}, TICK_MS);

// Empty rooms are removed when the last player leaves. Lobbies that nobody
// ever joins, or that sit unused, are removed too.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.players.size === 0) destroyRoom(room);
    else if (room.phase === 'lobby' && now - room.lastActivity > LOBBY_TTL_MS) {
      for (const player of room.players.values()) {
        send(player.ws, { t: 'error', message: 'Room closed after 30 minutes idle.' });
        player.ws.meta.room = null;
      }
      destroyRoom(room);
    }
  }
  for (const [id, ws] of sockets) {
    if (ws.meta && ws.meta.alive === false) {
      ws.terminate();
      sockets.delete(id);
    } else if (ws.meta) {
      ws.meta.alive = false;
      try {
        ws.ping();
      } catch (err) {
        /* closing */
      }
    }
  }
}, 30000);

// ----------------------------------------------------------------- shutdown

function shutdown(signal) {
  log(`${signal}: closing`);
  for (const room of rooms.values()) {
    for (const player of room.players.values()) {
      send(player.ws, { t: 'error', message: 'Server restarting.' });
      player.ws.close(1001, 'restart');
    }
  }
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, '0.0.0.0', () => {
  log(`NEON APEX online server ${VERSION} on port ${PORT} (health /health, socket /ws)`);
});
