const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

// Room bounds (must match client)
const ROOM = { halfW: 10, halfD: 10, height: 6 };
const BALL_RADIUS = 0.45;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules/three')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const NEON_COLORS = ['#ff2d95', '#00f0ff', '#39ff14', '#ffe900', '#ff6a00', '#b026ff', '#00ff9f', '#ff3131'];

let nextId = 1;
const players = new Map(); // id -> { id, name, color, pos, ry, ws }
const strokes = [];        // whiteboard history: { x0,y0,x1,y1,color,size }
const MAX_STROKES = 20000;

const ball = {
  pos: { x: 0, y: BALL_RADIUS, z: 0 },
  vel: { x: 0, y: 0, z: 0 },
};

// --- Music (first .mp3 in public/music, playback position shared via start time) ---
let musicUrl = null;
try {
  const files = fs.readdirSync(path.join(__dirname, 'public', 'music'))
    .filter(f => f.toLowerCase().endsWith('.mp3')).sort();
  if (files.length) musicUrl = '/music/' + encodeURIComponent(files[0]);
} catch {}
const musicStart = Date.now();

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(msg, exceptId = null) {
  const data = JSON.stringify(msg);
  for (const p of players.values()) {
    if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(data);
  }
}

// --- Ball physics (server-authoritative) ---
const GRAVITY = -18;
const BOUNCE = 0.72;
const AIR_FRICTION = 0.995;
const GROUND_FRICTION = 0.985;
const DT = 1 / 30;
let ballAwake = false;

setInterval(() => {
  if (!ballAwake) return;
  const b = ball;
  b.vel.y += GRAVITY * DT;
  b.pos.x += b.vel.x * DT;
  b.pos.y += b.vel.y * DT;
  b.pos.z += b.vel.z * DT;

  // floor
  if (b.pos.y < BALL_RADIUS) {
    b.pos.y = BALL_RADIUS;
    b.vel.y = Math.abs(b.vel.y) > 0.8 ? -b.vel.y * BOUNCE : 0;
    b.vel.x *= GROUND_FRICTION;
    b.vel.z *= GROUND_FRICTION;
  }
  // ceiling
  if (b.pos.y > ROOM.height - BALL_RADIUS) {
    b.pos.y = ROOM.height - BALL_RADIUS;
    b.vel.y = -Math.abs(b.vel.y) * BOUNCE;
  }
  // walls
  const limX = ROOM.halfW - BALL_RADIUS;
  const limZ = ROOM.halfD - BALL_RADIUS;
  if (b.pos.x > limX) { b.pos.x = limX; b.vel.x = -Math.abs(b.vel.x) * BOUNCE; }
  if (b.pos.x < -limX) { b.pos.x = -limX; b.vel.x = Math.abs(b.vel.x) * BOUNCE; }
  if (b.pos.z > limZ) { b.pos.z = limZ; b.vel.z = -Math.abs(b.vel.z) * BOUNCE; }
  if (b.pos.z < -limZ) { b.pos.z = -limZ; b.vel.z = Math.abs(b.vel.z) * BOUNCE; }

  b.vel.x *= AIR_FRICTION;
  b.vel.z *= AIR_FRICTION;

  const speed2 = b.vel.x ** 2 + b.vel.y ** 2 + b.vel.z ** 2;
  if (speed2 < 0.0004 && b.pos.y <= BALL_RADIUS + 0.001) {
    b.vel.x = b.vel.y = b.vel.z = 0;
    ballAwake = false;
  }
  broadcast({ t: 'ball', pos: b.pos, vel: b.vel });
}, DT * 1000);

wss.on('connection', (ws) => {
  const id = nextId++;
  let joined = false;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.t === 'join' && !joined) {
      joined = true;
      const name = String(msg.name || 'Guest').slice(0, 20) || 'Guest';
      const color = NEON_COLORS[id % NEON_COLORS.length];
      const angle = Math.random() * Math.PI * 2;
      const player = {
        id, name, color, ws,
        pos: { x: Math.cos(angle) * 4, y: 0, z: Math.sin(angle) * 4 },
        ry: 0,
      };
      players.set(id, player);
      send(ws, {
        t: 'init',
        id, color,
        pos: player.pos,
        players: [...players.values()]
          .filter(p => p.id !== id)
          .map(p => ({ id: p.id, name: p.name, color: p.color, pos: p.pos, ry: p.ry })),
        strokes,
        ball: { pos: ball.pos, vel: ball.vel },
        music: musicUrl ? { url: musicUrl, elapsed: (Date.now() - musicStart) / 1000 } : null,
        room: ROOM,
      });
      broadcast({ t: 'playerJoined', id, name, color, pos: player.pos, ry: player.ry }, id);
      return;
    }

    const p = players.get(id);
    if (!p) return;

    switch (msg.t) {
      case 'move': {
        if (msg.pos && typeof msg.pos.x === 'number') {
          p.pos = {
            x: Math.max(-ROOM.halfW, Math.min(ROOM.halfW, msg.pos.x)),
            y: Math.max(0, Math.min(ROOM.height, msg.pos.y)),
            z: Math.max(-ROOM.halfD, Math.min(ROOM.halfD, msg.pos.z)),
          };
          p.ry = Number(msg.ry) || 0;
          broadcast({ t: 'playerMoved', id, pos: p.pos, ry: p.ry }, id);
        }
        break;
      }
      case 'draw': {
        if (Array.isArray(msg.segs)) {
          const segs = msg.segs.slice(0, 50).map(s => ({
            x0: +s.x0, y0: +s.y0, x1: +s.x1, y1: +s.y1,
            color: String(s.color || '#fff').slice(0, 9),
            size: Math.max(1, Math.min(30, +s.size || 4)),
          })).filter(s => [s.x0, s.y0, s.x1, s.y1].every(Number.isFinite));
          if (segs.length) {
            strokes.push(...segs);
            if (strokes.length > MAX_STROKES) strokes.splice(0, strokes.length - MAX_STROKES);
            broadcast({ t: 'draw', segs }, id);
          }
        }
        break;
      }
      case 'clearBoard': {
        strokes.length = 0;
        broadcast({ t: 'clearBoard' });
        break;
      }
      case 'kick': {
        // Only allow kicks when the player is actually near the ball.
        const dx = ball.pos.x - p.pos.x;
        const dz = ball.pos.z - p.pos.z;
        if (dx * dx + dz * dz > 3.2 * 3.2) break;
        const dir = msg.dir || {};
        const len = Math.hypot(+dir.x || 0, +dir.y || 0, +dir.z || 0) || 1;
        const power = Math.max(1, Math.min(14, +msg.power || 8));
        ball.vel.x += ((+dir.x || 0) / len) * power;
        ball.vel.y += Math.max(0.15, (+dir.y || 0) / len) * power * 0.6;
        ball.vel.z += ((+dir.z || 0) / len) * power;
        ballAwake = true;
        break;
      }
    }
  });

  ws.on('close', () => {
    if (players.delete(id)) broadcast({ t: 'playerLeft', id });
  });
});

server.listen(PORT, () => {
  console.log(`Neon room running at http://localhost:${PORT}`);
});
