'use strict';
// Treasure Isle 3D - multiplayer server.
// Serves index.html and relays/arbitrates game state over WebSockets.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DIFF = {
  easy:   { time: 240, chests: 6 },
  normal: { time: 180, chests: 8 },
  hard:   { time: 150, chests: 10 }
};
const MAX_PLAYERS = 12;
const HINT_COST = 50;
const RACE_MAX_MS = 75000; // storm carries every ship ashore after this long

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/healthz') {            // used by hosting platforms to check the server is alive
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return;
  }
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(500); res.end('index.html missing'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else { res.writeHead(404); res.end('Not found'); }
});

const wss = new WebSocketServer({ server });
const rooms = new Map();
let nextId = 1;

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function makeCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}
const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
function broadcast(room, o, exceptId) {
  const s = JSON.stringify(o);
  for (const p of room.players.values()) if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(s);
}
// A team's captain sails the ship. Teammates can pick one in the lobby; otherwise it is the first member.
function captainOf(room, team) {
  const id = room.captains && room.captains[team];
  const c = id && room.players.get(id);
  if (c && c.team === team) return c.id;
  for (const p of room.players.values()) if (p.team === team) return p.id;
  return 0;
}
const playerList = room => [...room.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, cap: captainOf(room, p.team) === p.id }));

// A team "lands" when its ship reaches the island. The first landing starts the shared hunt clock.
function landTeam(room, team, forced) {
  if (room.state !== 'play' || room.landed.has(team)) return;
  const place = room.landed.size + 1;
  room.landed.set(team, place);
  if (!room.endAt) {
    room.endAt = Date.now() + room.duration * 1000;
    room.timer = setTimeout(() => endGame(room, 'time'), room.duration * 1000 + 800);
  }
  broadcast(room, { t: 'landed', team, place, forced: !!forced, left: Math.max(0, room.endAt - Date.now()) / 1000 });
}
function forceLand(room) {
  if (room.state !== 'play') return;
  for (let t = 0; t < room.teams; t++)
    if ([...room.players.values()].some(p => p.team === t)) landTeam(room, t, true);
}
function lobbyMsg(room) {
  return { t: 'lobby', code: room.code, hostId: room.hostId, teams: room.teams, diff: room.diff, players: playerList(room), inGame: room.state === 'play' };
}
function smallestTeam(room) {
  const counts = Array(room.teams).fill(0);
  for (const p of room.players.values()) if (p.team < room.teams) counts[p.team]++;
  return counts.indexOf(Math.min(...counts));
}
const cleanName = n => String(n || 'Player').replace(/[^\w \-.]/g, '').trim().slice(0, 16) || 'Player';

function endGame(room, reason) {
  if (room.state !== 'play') return;
  clearTimeout(room.timer); clearTimeout(room.raceTimer);
  room.state = 'lobby';
  const players = [...room.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, found: p.found }));
  broadcast(room, { t: 'end', reason, scores: room.scores, players, claimed: room.claimed.size, total: DIFF[room.diff].chests });
  broadcast(room, lobbyMsg(room));
}

function removePlayer(ws) {
  const room = ws.room; if (!room) return;
  room.players.delete(ws.pid);
  ws.room = null;
  if (room.players.size === 0) { clearTimeout(room.timer); clearTimeout(room.raceTimer); rooms.delete(room.code); return; }
  if (room.hostId === ws.pid) room.hostId = room.players.values().next().value.id;
  broadcast(room, lobbyMsg(room));
}

wss.on('connection', ws => {
  ws.pid = nextId++;
  ws.room = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    if (raw.length > 2048) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const room = ws.room;

    switch (m.t) {
      case 'create': {
        if (room) return;
        const r = { code: makeCode(), players: new Map(), hostId: ws.pid, teams: 2, diff: 'normal', state: 'lobby',
                    claimed: new Set(), scores: [], timer: null, raceTimer: null, endAt: 0, duration: 0,
                    captains: {}, landed: new Map(), raceStart: 0 };
        rooms.set(r.code, r);
        const p = { id: ws.pid, ws, name: cleanName(m.name), team: 0, found: 0 };
        r.players.set(ws.pid, p); ws.room = r;
        send(ws, { t: 'joined', id: ws.pid, code: r.code });
        broadcast(r, lobbyMsg(r));
        break;
      }
      case 'join': {
        if (room) return;
        const r = rooms.get(String(m.code || '').toUpperCase().trim());
        if (!r) return send(ws, { t: 'error', msg: 'Room not found. Check the code.' });
        if (r.state === 'play') return send(ws, { t: 'error', msg: 'That hunt is already in progress.' });
        if (r.players.size >= MAX_PLAYERS) return send(ws, { t: 'error', msg: 'Room is full.' });
        const p = { id: ws.pid, ws, name: cleanName(m.name), team: smallestTeam(r), found: 0 };
        r.players.set(ws.pid, p); ws.room = r;
        send(ws, { t: 'joined', id: ws.pid, code: r.code });
        broadcast(r, lobbyMsg(r));
        break;
      }
      case 'team': {
        if (!room || room.state !== 'lobby') return;
        const t = m.team | 0;
        if (t < 0 || t >= room.teams) return;
        room.players.get(ws.pid).team = t;
        broadcast(room, lobbyMsg(room));
        break;
      }
      case 'captain': {
        if (!room || room.state !== 'lobby') return;
        const me = room.players.get(ws.pid), target = room.players.get(m.id | 0);
        if (!me || !target || me.team !== target.team) return;   // teammates only
        room.captains[target.team] = target.id;
        broadcast(room, lobbyMsg(room));
        break;
      }
      case 'config': {
        if (!room || room.state !== 'lobby' || room.hostId !== ws.pid) return;
        const teams = m.teams | 0;
        if (teams >= 1 && teams <= 4) room.teams = teams;
        if (DIFF[m.diff]) room.diff = m.diff;
        for (const p of room.players.values()) if (p.team >= room.teams) p.team = smallestTeam(room);
        broadcast(room, lobbyMsg(room));
        break;
      }
      case 'start': {
        if (!room || room.state !== 'lobby') return;
        if (room.hostId !== ws.pid) return send(ws, { t: 'error', msg: 'Only the host can start.' });
        const d = DIFF[room.diff];
        room.state = 'play';
        room.claimed = new Set();
        room.scores = Array.from({ length: room.teams }, (_, i) => ({ team: i, score: 0, found: 0 }));
        for (const p of room.players.values()) p.found = 0;
        room.duration = d.time;
        room.landed = new Map(); room.endAt = 0; room.raceStart = Date.now();
        const seed = Math.floor(Math.random() * 1e9);
        broadcast(room, { t: 'start', seed, diff: room.diff, duration: d.time, raceMax: RACE_MAX_MS / 1000, players: playerList(room), teams: room.teams });
        room.raceTimer = setTimeout(() => forceLand(room), RACE_MAX_MS);   // hunt clock starts at the first landing
        break;
      }
      case 'ship': {            // captain's ship position, relayed to everyone else
        if (!room || room.state !== 'play') return;
        const p = room.players.get(ws.pid);
        if (!p || room.landed.has(p.team) || captainOf(room, p.team) !== ws.pid) return;
        const x = +m.x, z = +m.z, yaw = +m.yaw;
        if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(yaw)) return;
        broadcast(room, { t: 'ship', team: p.team, x, z, yaw }, ws.pid);
        break;
      }
      case 'arrive': {          // captain reports the ship has reached the island
        if (!room || room.state !== 'play') return;
        const p = room.players.get(ws.pid);
        if (!p || captainOf(room, p.team) !== ws.pid) return;
        if (Date.now() - room.raceStart < 4000) return;
        landTeam(room, p.team, false);
        break;
      }
      case 'pos': {
        if (!room || room.state !== 'play' || !room.landed.has(room.players.get(ws.pid).team)) return;
        const x = +m.x, z = +m.z, yaw = +m.yaw;
        if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(yaw)) return;
        broadcast(room, { t: 'pos', id: ws.pid, x, z, yaw }, ws.pid);
        break;
      }
      case 'claim': {
        if (!room || room.state !== 'play' || !room.landed.has(room.players.get(ws.pid).team)) return;
        const idx = m.idx | 0, total = DIFF[room.diff].chests;
        if (idx < 0 || idx >= total || room.claimed.has(idx)) return;
        const p = room.players.get(ws.pid);
        const remaining = Math.min(1, Math.max(0, room.endAt - Date.now()) / (room.duration * 1000));
        const pts = 100 + Math.round(50 * remaining);
        room.claimed.add(idx);
        p.found++;
        const s = room.scores[p.team]; s.score += pts; s.found++;
        broadcast(room, { t: 'found', idx, team: p.team, by: p.id, pts, scores: room.scores, claimed: room.claimed.size });
        if (room.claimed.size >= total) endGame(room, 'all');
        break;
      }
      case 'hint': {
        if (!room || room.state !== 'play' || !room.landed.has(room.players.get(ws.pid).team)) return;
        const s = room.scores[room.players.get(ws.pid).team];
        s.score = Math.max(0, s.score - HINT_COST);
        broadcast(room, { t: 'scores', scores: room.scores });
        break;
      }
    }
  });

  ws.on('close', () => removePlayer(ws));
  ws.on('error', () => {});
});

// drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 20000);

// hosting platforms send SIGTERM on redeploy: close sockets cleanly instead of dropping players mid-game
process.on('SIGTERM', () => {
  for (const ws of wss.clients) try { ws.close(1001, 'server restarting'); } catch (e) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
});

server.listen(PORT, () => {
  console.log(`Treasure Isle 3D server running on port ${PORT}`);
  console.log(`  This computer:  http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list) if (i.family === 'IPv4' && !i.internal) console.log(`  Same Wi-Fi/LAN: http://${i.address}:${PORT}`);
});
