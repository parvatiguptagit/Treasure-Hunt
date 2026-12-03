'use strict';
// Treasure Isle 3D - multiplayer server.
// Serves index.html and relays/arbitrates game state over WebSockets.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
// The game is a 3-island campaign. The host chooses how many chests are on EACH island. An island ends when every treasure on it
// has been found; the per-chest "time" is only a very generous safety net (60 s per chest) so a stuck game cannot hang forever.
const CHEST_OPTS = [10, 15, 20, 25, 30];
// the chosen total is shared out over the 3 islands (25 -> 9 + 8 + 8)
const perStage = (total, k) => Math.floor(total / 3) + (k <= total % 3 ? 1 : 0);
const SEC_PER_CHEST = { easy: 60, normal: 60, hard: 60 };
const T_SCALE = Number(process.env.TI_TIME_SCALE) || 1;   // test knob: TI_TIME_SCALE=0.05 makes every clock 20x shorter
const CROSS_MAX = { 1: 60, 2: 40 };                       // seconds the storm gives everyone to get across each crossing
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

// A team "lands" when its ship reaches island 1. The first landing starts island 1's hunt clock.
function landTeam(room, team, forced) {
  if (room.state !== 'play' || room.landed.has(team)) return;
  const place = room.landed.size + 1;
  room.landed.set(team, place);
  for (const p of room.players.values()) if (p.team === team) { p.at = 'hunt'; p.st = 1; }
  if (!room.clock[1]) startClock(room, 1);
  broadcast(room, { t: 'landed', team, place, forced: !!forced, left: clockLeft(room, 1) });
}
// each island has its own hunt clock, started by the first player to arrive there
function startClock(room, k) {
  const ms = room.duration * 1000 * T_SCALE;
  room.clock[k] = { endAt: Date.now() + ms, ended: false, timer: setTimeout(() => stageEnd(room, k, 'time'), ms + 800 * T_SCALE) };
}
const clockLeft = (room, k) => Math.max(0, room.clock[k].endAt - Date.now()) / 1000;
// the hunt on island k is over (time, or every chest taken): everyone crosses to the next island; after island 3 the game ends
function stageEnd(room, k, reason) {
  const c = room.clock[k];
  if (room.state !== 'play' || !c || c.ended) return;
  c.ended = true; clearTimeout(c.timer);
  if (k >= 3) { endGame(room, reason); return; }
  for (const p of room.players.values()) if (p.st === k && p.at === 'hunt') p.at = 'cross';
  const cm = CROSS_MAX[k] * T_SCALE;
  broadcast(room, { t: 'stageEnd', stage: k, crossMax: cm });
  clearTimeout(room.crossTimer);
  room.crossTimer = setTimeout(() => forceCross(room, k), cm * 1000);
}
// a player finished the crossing (or the storm carried them over) and starts hunting on the next island
function arrive(room, p, forced) {
  const k = p.st + 1;
  if (room.state !== 'play' || k > 3) return;
  p.st = k; p.at = 'hunt';
  const first = !room.clock[k];
  if (first) startClock(room, k);
  broadcast(room, { t: 'arrived', id: p.id, team: p.team, stage: k, first, forced: !!forced, left: clockLeft(room, k), taken: [...room.claimedS[k]] });
  // every treasure here was already taken while the last players were still crossing: move on right away
  if (room.claimedS[k].size >= perStage(room.chests, k) && [...room.players.values()].every(q => q.st === k && q.at === 'hunt')) stageEnd(room, k, 'all');
}
function forceCross(room, k) {
  if (room.state !== 'play') return;
  for (const p of [...room.players.values()]) if (p.st === k && p.at === 'cross') arrive(room, p, true);
}
function forceLand(room) {
  if (room.state !== 'play') return;
  for (let t = 0; t < room.teams; t++)
    if ([...room.players.values()].some(p => p.team === t)) landTeam(room, t, true);
}
function lobbyMsg(room) {
  return { t: 'lobby', code: room.code, hostId: room.hostId, teams: room.teams, diff: room.diff, chests: room.chests, players: playerList(room), inGame: room.state === 'play' };
}
function smallestTeam(room) {
  const counts = Array(room.teams).fill(0);
  for (const p of room.players.values()) if (p.team < room.teams) counts[p.team]++;
  return counts.indexOf(Math.min(...counts));
}
const cleanName = n => String(n || 'Player').replace(/[^\w \-.]/g, '').trim().slice(0, 16) || 'Player';

function endGame(room, reason) {
  if (room.state !== 'play') return;
  clearTimeout(room.raceTimer); clearTimeout(room.crossTimer); room.clock.forEach(c => c && clearTimeout(c.timer));
  room.state = 'lobby';
  const players = [...room.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, found: p.found }));
  const claimed = room.claimedS[1].size + room.claimedS[2].size + room.claimedS[3].size;
  broadcast(room, { t: 'end', reason, scores: room.scores, players, claimed, total: room.chests });
  broadcast(room, lobbyMsg(room));
}

function removePlayer(ws) {
  const room = ws.room; if (!room) return;
  room.players.delete(ws.pid);
  ws.room = null;
  if (room.players.size === 0) { clearTimeout(room.raceTimer); clearTimeout(room.crossTimer); room.clock.forEach(c => c && clearTimeout(c.timer)); rooms.delete(room.code); return; }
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
        const r = { code: makeCode(), players: new Map(), hostId: ws.pid, teams: 2, diff: 'normal', chests: 15, state: 'lobby',
                    claimedS: [null, new Set(), new Set(), new Set()], clock: [null, null, null, null], crossTimer: null,
                    scores: [], raceTimer: null, duration: 0,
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
        if (SEC_PER_CHEST[m.diff]) room.diff = m.diff;
        if (CHEST_OPTS.includes(m.chests | 0)) room.chests = m.chests | 0;
        for (const p of room.players.values()) if (p.team >= room.teams) p.team = smallestTeam(room);
        broadcast(room, lobbyMsg(room));
        break;
      }
      case 'start': {
        if (!room || room.state !== 'lobby') return;
        if (room.hostId !== ws.pid) return send(ws, { t: 'error', msg: 'Only the host can start.' });
        const d = { chests: room.chests, time: room.chests * SEC_PER_CHEST[room.diff] };
        room.state = 'play';
        room.claimedS = [null, new Set(), new Set(), new Set()];
        room.clock.forEach(c => c && clearTimeout(c.timer)); room.clock = [null, null, null, null]; clearTimeout(room.crossTimer);
        room.scores = Array.from({ length: room.teams }, (_, i) => ({ team: i, score: 0, found: 0 }));
        for (const p of room.players.values()) { p.found = 0; p.st = 1; p.at = 'sail'; }
        room.duration = d.time;
        room.landed = new Map(); room.raceStart = Date.now();
        const seed = Math.floor(Math.random() * 1e9);
        broadcast(room, { t: 'start', seed, diff: room.diff, duration: d.time * T_SCALE, chests: d.chests, raceMax: RACE_MAX_MS / 1000, players: playerList(room), teams: room.teams });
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
        if (!room || room.state !== 'play') return;
        const p = room.players.get(ws.pid);
        if (!p || p.at !== 'hunt') return;
        const x = +m.x, z = +m.z, yaw = +m.yaw;
        if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(yaw)) return;
        broadcast(room, { t: 'pos', id: ws.pid, x, z, yaw, st: p.st }, ws.pid);
        break;
      }
      case 'xpos': {            // where a crossing player is on the bridge / in the air; only others in the same crossing see it
        if (!room || room.state !== 'play') return;
        const p = room.players.get(ws.pid);
        if (!p || p.at !== 'cross' || !Array.isArray(m.d) || m.d.length > 8 || (m.k | 0) !== p.st) return;
        const d = m.d.map(Number); if (d.some(x => !Number.isFinite(x))) return;
        const out = JSON.stringify({ t: 'xpos', id: p.id, k: p.st, d });
        for (const q of room.players.values()) if (q.id !== p.id && q.at === 'cross' && q.st === p.st && q.ws.readyState === 1) q.ws.send(out);
        break;
      }
      case 'crossed': {         // a player reached the far side of the bridge / landed the paraglide
        if (!room || room.state !== 'play') return;
        const p = room.players.get(ws.pid);
        if (!p || p.at !== 'cross' || p.st !== (m.stage | 0) - 1) return;
        arrive(room, p, false);
        break;
      }
      case 'claim': {
        if (!room || room.state !== 'play') return;
        const p = room.players.get(ws.pid), k = m.stage | 0, c = room.clock[k], total = perStage(room.chests, k);
        if (!p || p.at !== 'hunt' || p.st !== k || !c || c.ended) return;
        const idx = m.idx | 0;
        if (idx < 0 || idx >= total || room.claimedS[k].has(idx)) return;
        const remaining = Math.min(1, Math.max(0, c.endAt - Date.now()) / (room.duration * 1000 * T_SCALE));
        const pts = 100 + Math.round(50 * remaining);
        room.claimedS[k].add(idx);
        p.found++;
        const s = room.scores[p.team]; s.score += pts; s.found++;
        broadcast(room, { t: 'found', idx, team: p.team, by: p.id, pts, stage: k, scores: room.scores, claimed: room.claimedS[k].size });
        // every chest on this island is gone and nobody is still elsewhere: move on right away
        if (room.claimedS[k].size >= total && [...room.players.values()].every(q => q.st === k && q.at === 'hunt')) stageEnd(room, k, 'all');
        break;
      }
      case 'hint': {
        if (!room || room.state !== 'play' || room.players.get(ws.pid).at !== 'hunt') return;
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
