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
app.use('/vendor/lucide', express.static(path.join(__dirname, 'node_modules/lucide/dist/umd')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

const NEON_COLORS = ['#ff2d95', '#00f0ff', '#39ff14', '#ffe900', '#ff6a00', '#b026ff', '#00ff9f', '#ff3131'];

let nextId = 1;
const players = new Map(); // id -> { id, name, color, pos, ry, ws }
const paintDir = process.env.PAINT_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(paintDir, { recursive: true });
const paintFile = path.join(paintDir, 'paint.jsonl');
const strokes = [];
if (fs.existsSync(paintFile)) {
  for (const line of fs.readFileSync(paintFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { strokes.push(...JSON.parse(line)); }
    catch { throw new Error('Paint history is damaged; restore paint.jsonl from backup before starting.'); }
  }
}
const paintFd = fs.openSync(paintFile, 'a');



const NINE_BALL_CONFIG = [
  { num: 1, color: '#ffe900' },
  { num: 2, color: '#0066ff' },
  { num: 3, color: '#ff3131' },
  { num: 4, color: '#9933ff' },
  { num: 5, color: '#ff6600' },
  { num: 6, color: '#00cc44' },
  { num: 7, color: '#880000' },
  { num: 8, color: '#171717' },
  { num: 9, color: '#ffe900', stripe: true },
];

let balls = [];

function reset9BallRack() {
  const D = BALL_RADIUS * 2.05;
  const R = BALL_RADIUS * 1.05;
  const Z0 = -2.0;

  const cluster = [
    { x: 0, z: Z0 },                 // Row 1 (1-ball)
    { x: -R, z: Z0 + D },            // Row 2
    { x: R, z: Z0 + D },             // Row 2
    { x: -R * 2, z: Z0 + D * 2 },    // Row 3
    { x: 0, z: Z0 + D * 2 },         // Row 3 Center (9-ball!)
    { x: R * 2, z: Z0 + D * 2 },     // Row 3
    { x: -R, z: Z0 + D * 3 },        // Row 4
    { x: R, z: Z0 + D * 3 },         // Row 4
    { x: 0, z: Z0 + D * 4 }          // Row 5
  ];

  const nums = [1, 2, 3, 4, 9, 5, 6, 7, 8];
  balls = nums.map((num, i) => {
    const cfg = NINE_BALL_CONFIG.find(c => c.num === num);
    return {
      i,
      num: cfg.num,
      color: cfg.color,
      stripe: !!cfg.stripe,
      pos: { x: cluster[i].x, y: BALL_RADIUS, z: cluster[i].z },
      vel: { x: 0, y: 0, z: 0 },
      awake: false,
      removed: false
    };
  });
}
reset9BallRack();

const ANNEX = { minX: -ROOM.halfW - 3.4, minZ: ROOM.halfD - 3.4, maxZ: ROOM.halfD };

let musicUrl = null;
try {
  const files = fs.readdirSync(path.join(__dirname, 'public', 'music'))
    .filter(f => f.toLowerCase().endsWith('.mp3')).sort();
  if (files.length) musicUrl = '/music/' + encodeURIComponent(files[0]);
} catch {}
const musicStart = Date.now();

let kuubBlocks = [];
let kuubSticks = [];
let nextStickId = 1;

function broadcastPlayerCount() {
  const msg = { t: 'playerCount', count: players.size };
  const data = JSON.stringify(msg);
  for (const p of players.values()) {
    if (p.ws.readyState === 1) p.ws.send(data);
  }
}

let slotOwners = [null, null, null, null, null, null];
let turnQueue = [0, 3, 1, 4, 2, 5]; // Red 1, Yellow 1, Red 2, Yellow 2, Red 3, Yellow 3
let currentTurnIdx = 0;
let activeThrowerId = null;
let activeThrowerTeam = 0;
let contestState = 'selecting'; // 'selecting', 'active', 'over'
let contestWinner = null;

function resetKuubs() {
  kuubBlocks = [];
  slotOwners = [null, null, null, null, null, null];
  contestState = 'selecting';
  contestWinner = null;
  activeThrowerId = null;
  activeThrowerTeam = 0;

  // 3 Large Red Player Select mushrooms for Team 1 (z = -5.9)
  for (let i = 0; i < 3; i++) {
    kuubBlocks.push({ id: 100 + i, type: 'select', team: 1, x: (i - 1) * 3.0, y: 1.0, z: -5.9, removed: false });
  }
  // 3 Large Yellow Player Select mushrooms for Team 2 (z = 5.9)
  for (let i = 0; i < 3; i++) {
    kuubBlocks.push({ id: 103 + i, type: 'select', team: 2, x: (i - 1) * 3.0, y: 1.0, z: 5.9, removed: false });
  }

  kuubSticks = [];
  for (const p of players.values()) {
    p.sticksLeft = 0;
    p.level = 0;
  }
}
resetKuubs();

function startActiveMatch() {
  contestState = 'active';
  kuubBlocks = [];
  // Team 1 baseline (Red, team 1, z = -5.9)
  for (let i = 0; i < 5; i++) {
    kuubBlocks.push({ id: i, type: 'mushroom', team: 1, x: (i - 2) * 3.0, y: 0.455, z: -5.9, fallen: false, isFieldKubb: false, removed: false, heldBy: null, inAir: false, vx: 0, vy: 0, vz: 0 });
  }
  // Team 2 baseline (Yellow, team 2, z = 5.9)
  for (let i = 0; i < 5; i++) {
    kuubBlocks.push({ id: i + 5, type: 'mushroom', team: 2, x: (i - 2) * 3.0, y: 0.455, z: 5.9, fallen: false, isFieldKubb: false, removed: false, heldBy: null, inAir: false, vx: 0, vy: 0, vz: 0 });
  }
  // King (z = 0)
  kuubBlocks.push({ id: 10, type: 'king', team: 0, x: 0, y: 0.5, z: 0, fallen: false, isFieldKubb: false, removed: false, heldBy: null, inAir: false, vx: 0, vy: 0, vz: 0 });

  currentTurnIdx = 0;
  setupNextTurn();
  broadcastKuubState();
  broadcastContestStatus();
}

function setupNextTurn() {
  let attempts = 0;
  while (attempts < 6) {
    const slotId = turnQueue[currentTurnIdx];
    activeThrowerId = slotOwners[slotId];
    activeThrowerTeam = slotId < 3 ? 1 : 2;
    const p = players.get(activeThrowerId);
    if (p) {
      p.sticksLeft = 6;
      send(p.ws, { t: 'sticksLeft', count: 6 });
      const targetColorText = activeThrowerTeam === 1 ? 'YELLOW' : 'RED';
      const throwerMsg = { t: 'activeThrower', id: activeThrowerId, pos: p.pos, name: p.name, team: activeThrowerTeam, targetColor: targetColorText };
      for (const player of players.values()) {
        if (player.ws.readyState === 1) {
          player.ws.send(JSON.stringify(throwerMsg));
          if (player.id === activeThrowerId) {
            send(player.ws, { t: 'toast', message: `🎯 YOUR TURN (Team ${activeThrowerTeam})! Aim for ${targetColorText} mushrooms!` });
          } else {
            send(player.ws, { t: 'toast', message: `🎯 Team ${activeThrowerTeam}'s Turn (${p.name})` });
          }
        }
      }
      return;
    }
    currentTurnIdx = (currentTurnIdx + 1) % 6;
    attempts++;
  }
}

function advanceTurn() {
  currentTurnIdx = (currentTurnIdx + 1) % 6;
  setupNextTurn();
}
resetKuubs();

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(msg, exceptId = null, roomName = null) {
  const data = JSON.stringify(msg);
  for (const p of players.values()) {
    if (p.id !== exceptId && (!roomName || p.room === roomName) && p.ws.readyState === 1) {
      p.ws.send(data);
    }
  }
}

function broadcastKuubState() {
  const hasDownedShroom = kuubBlocks.some(b => b.fallen && !b.heldBy && !b.inAir && !b.removed && b.type !== 'king');
  const msg = { t: 'kuubState', blocks: kuubBlocks, shroomDown: hasDownedShroom };
  for (const p of players.values()) {
    if (p.room === 'kuub' && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg));
  }
}

function broadcastKuubSticks() {
  const msg = { t: 'kuubSticks', sticks: kuubSticks };
  for (const p of players.values()) {
    if (p.room === 'kuub' && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg));
  }
}

function broadcastContestStatus() {
  const msg = { t: 'contestStatus', state: contestState, winner: contestWinner };
  for (const p of players.values()) {
    if (p.room === 'kuub' && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg));
  }
}

const GRAVITY = -22;
const BOUNCE = 0.90;
const AIR_FRICTION = 0.998;
const GROUND_FRICTION = 0.995;
const DT = 1 / 30;

function stepBall(b, events) {
  if (b.removed) return;

  b.pos.x += b.vel.x * DT;
  b.pos.z += b.vel.z * DT;
  b.pos.y = BALL_RADIUS; // Grounded on felt pool table floor
  b.vel.y = 0;

  // Realistic felt friction drag
  b.vel.x *= GROUND_FRICTION;
  b.vel.z *= GROUND_FRICTION;

  // Pocket check & gravitational suction towards pocket center
  const pockets = [
    { x: -ROOM.halfW + 0.6, z: -ROOM.halfD + 0.6 },
    { x: ROOM.halfW - 0.6, z: -ROOM.halfD + 0.6 },
    { x: -ROOM.halfW + 0.6, z: ROOM.halfD - 0.6 },
    { x: ROOM.halfW - 0.6, z: ROOM.halfD - 0.6 },
    { x: -ROOM.halfW + 0.6, z: 0 },
    { x: ROOM.halfW - 0.6, z: 0 }
  ];

  for (const p of pockets) {
    const dx = p.x - b.pos.x;
    const dz = p.z - b.pos.z;
    const d2 = dx * dx + dz * dz;

    // Gentle suction pull near pockets
    if (d2 < 1.4 * 1.4 && d2 > 0.01) {
      const d = Math.sqrt(d2);
      b.vel.x += (dx / d) * 4.0 * DT;
      b.vel.z += (dz / d) * 4.0 * DT;
    }

    if (d2 < 0.95 * 0.95 && !b.removed) {
      b.removed = true;
      b.awake = false;
      b.vel.x = b.vel.y = b.vel.z = 0;
      b.pos.y = -10; // sink it
      events.push({ i: b.i, x: b.pos.x, y: 0.1, z: b.pos.z, s: 5, pocket: true, num: b.num });

      if (b.num === 9) {
        broadcast({ t: 'toast', message: '🎉 THE 9-BALL WAS SUNK! RACK COMPLETE!' }, null, 'ball');
        setTimeout(() => {
          reset9BallRack();
          broadcast({ t: 'balls', b: balls.map(b => ({ i: b.i, pos: b.pos, vel: b.vel, removed: b.removed })) }, null, 'ball');
        }, 4000);
      } else {
        broadcast({ t: 'toast', message: `🎱 ${b.num}-ball pocketed!` }, null, 'ball');
      }
      return;
    }
  }

  // Cushion bounces
  const limX = ROOM.halfW - BALL_RADIUS - 0.3;
  const limZ = ROOM.halfD - BALL_RADIUS - 0.3;
  let impact = 0;

  if (b.pos.x > limX) { b.pos.x = limX; impact = Math.max(impact, Math.abs(b.vel.x)); b.vel.x = -Math.abs(b.vel.x) * BOUNCE; }
  if (b.pos.x < -limX) { b.pos.x = -limX; impact = Math.max(impact, Math.abs(b.vel.x)); b.vel.x = Math.abs(b.vel.x) * BOUNCE; }
  if (b.pos.z > limZ) { b.pos.z = limZ; impact = Math.max(impact, Math.abs(b.vel.z)); b.vel.z = -Math.abs(b.vel.z) * BOUNCE; }
  if (b.pos.z < -limZ) { b.pos.z = -limZ; impact = Math.max(impact, Math.abs(b.vel.z)); b.vel.z = Math.abs(b.vel.z) * BOUNCE; }

  if (impact > 2.0) events.push({ i: b.i, x: b.pos.x, y: b.pos.y, z: b.pos.z, s: impact });

  const speed2 = b.vel.x ** 2 + b.vel.z ** 2;
  if (speed2 < 0.001) {
    b.vel.x = b.vel.y = b.vel.z = 0;
    b.awake = false;
  }
}

function collideBalls(a, b, events) {
  if (a.removed || b.removed) return false;
  const dx = b.pos.x - a.pos.x;
  const dz = b.pos.z - a.pos.z;
  const d2 = dx * dx + dz * dz;
  const minD = BALL_RADIUS * 2.0; // 0.90m
  if (d2 >= minD * minD || d2 === 0) return false;

  const d = Math.sqrt(d2);
  const nx = dx / d, nz = dz / d;

  // 1. Position separation (prevent interpenetration)
  const overlap = (minD - d) * 0.505;
  a.pos.x -= nx * overlap;
  a.pos.z -= nz * overlap;
  b.pos.x += nx * overlap;
  b.pos.z += nz * overlap;

  // 2. Exact 2D Phenolic Elastic Impulse (Equal Mass billiard physics: e = 0.98)
  const relVel = (a.vel.x - b.vel.x) * nx + (a.vel.z - b.vel.z) * nz;
  if (relVel > 0) {
    const e = 0.98;
    const J = relVel * (1 + e) * 0.5;

    a.vel.x -= J * nx;
    a.vel.z -= J * nz;
    b.vel.x += J * nx;
    b.vel.z += J * nz;

    if (J > 1.2 && events.length < 8) {
      events.push({ i: a.i !== undefined ? a.i : b.i, x: (a.pos.x + b.pos.x) / 2, y: BALL_RADIUS, z: (a.pos.z + b.pos.z) / 2, s: J });
    }
  }

  a.awake = true;
  b.awake = true;
  return true;
}

// --- Funny player-vs-player bump events ---
const BUMP_LINES = [
  '💥 {a} and {b} bonked heads!',
  '🏈 {a} body-slammed {b}!',
  '🕺 {a} and {b} did the bump!',
  '🚀 {b} got yeeted by {a}!',
  '🏒 {a} hip-checked {b} into next week!',
  '🐥 {a} and {b} bounced off each other like rubber ducks!',
  '⚡ Static shock! {a} zapped {b}!',
  '🤖 {a} and {b} collided. Insurance info exchanged.',
];
const bumpCooldown = new Map();

let frog = { x: 0, y: 0.3, z: 0, vx: 0, vy: 0, vz: 0, wearer: null };
function resetFrog() {
  frog.x = (Math.random() - 0.5) * (ROOM.halfW - 3) * 2;
  frog.y = 0.3;
  frog.z = (Math.random() - 0.5) * (ROOM.halfD - 3) * 2;
  frog.vx = 0; frog.vy = 0; frog.vz = 0;
  frog.wearer = null;
}
resetFrog();

setInterval(() => {
  const events = [];
  const moved = new Set();
  const SUB_STEPS = 12;
  const subDT = DT / SUB_STEPS;

  for (let step = 0; step < SUB_STEPS; step++) {
    // 1. Move awake balls
    for (const b of balls) {
      if (!b.awake || b.removed) continue;
      b.pos.x += b.vel.x * subDT;
      b.pos.z += b.vel.z * subDT;
      b.pos.y = BALL_RADIUS;
      b.vel.y = 0;

      const stepFriction = Math.pow(GROUND_FRICTION, subDT / DT);
      b.vel.x *= stepFriction;
      b.vel.z *= stepFriction;

      // Pocket check & gravitational suction
      const pockets = [
        { x: -ROOM.halfW + 0.6, z: -ROOM.halfD + 0.6 },
        { x: ROOM.halfW - 0.6, z: -ROOM.halfD + 0.6 },
        { x: -ROOM.halfW + 0.6, z: ROOM.halfD - 0.6 },
        { x: ROOM.halfW - 0.6, z: ROOM.halfD - 0.6 },
        { x: -ROOM.halfW + 0.6, z: 0 },
        { x: ROOM.halfW - 0.6, z: 0 }
      ];

      for (const p of pockets) {
        const dx = p.x - b.pos.x;
        const dz = p.z - b.pos.z;
        const d2 = dx * dx + dz * dz;

        if (d2 < 1.4 * 1.4 && d2 > 0.01) {
          const d = Math.sqrt(d2);
          b.vel.x += (dx / d) * 4.0 * subDT;
          b.vel.z += (dz / d) * 4.0 * subDT;
        }

        if (d2 < 0.95 * 0.95 && !b.removed) {
          b.removed = true;
          b.awake = false;
          b.vel.x = b.vel.y = b.vel.z = 0;
          b.pos.y = -10;
          events.push({ i: b.i, x: b.pos.x, y: 0.1, z: b.pos.z, s: 5, pocket: true, num: b.num });

          if (b.num === 9) {
            broadcast({ t: 'toast', message: '🎉 THE 9-BALL WAS SUNK! RACK COMPLETE!' }, null, 'ball');
            setTimeout(() => {
              reset9BallRack();
              broadcast({ t: 'balls', b: balls.map(b => ({ i: b.i, pos: b.pos, vel: b.vel, removed: b.removed })) }, null, 'ball');
            }, 4000);
          } else {
            broadcast({ t: 'toast', message: `🎱 ${b.num}-ball pocketed!` }, null, 'ball');
          }
          break;
        }
      }

      // Cushion bounces
      const limX = ROOM.halfW - BALL_RADIUS - 0.3;
      const limZ = ROOM.halfD - BALL_RADIUS - 0.3;
      let impact = 0;

      if (b.pos.x > limX) { b.pos.x = limX; impact = Math.max(impact, Math.abs(b.vel.x)); b.vel.x = -Math.abs(b.vel.x) * BOUNCE; }
      if (b.pos.x < -limX) { b.pos.x = -limX; impact = Math.max(impact, Math.abs(b.vel.x)); b.vel.x = Math.abs(b.vel.x) * BOUNCE; }
      if (b.pos.z > limZ) { b.pos.z = limZ; impact = Math.max(impact, Math.abs(b.vel.z)); b.vel.z = -Math.abs(b.vel.z) * BOUNCE; }
      if (b.pos.z < -limZ) { b.pos.z = -limZ; impact = Math.max(impact, Math.abs(b.vel.z)); b.vel.z = Math.abs(b.vel.z) * BOUNCE; }

      if (impact > 2.0 && events.length < 8) events.push({ i: b.i, x: b.pos.x, y: b.pos.y, z: b.pos.z, s: impact });

      const speed2 = b.vel.x ** 2 + b.vel.z ** 2;
      if (speed2 < 0.001) {
        b.vel.x = b.vel.y = b.vel.z = 0;
        b.awake = false;
      }
      moved.add(b);
    }

    // 2. Ball-to-Ball specular phenolic collisions (98% restitution)
    for (let i = 0; i < balls.length; i++) {
      for (let j = i + 1; j < balls.length; j++) {
        const a = balls[i];
        const b = balls[j];
        if ((!a.awake && !b.awake) || a.removed || b.removed) continue;

        const dx = b.pos.x - a.pos.x;
        const dz = b.pos.z - a.pos.z;
        const d2 = dx * dx + dz * dz;
        const minD = BALL_RADIUS * 2; // 0.90m
        if (d2 >= minD * minD || d2 === 0) continue;

        const d = Math.sqrt(d2);
        const nx = dx / d, nz = dz / d;

        // Anti-overlap push
        const push = (minD - d) * 0.501;
        a.pos.x -= nx * push; a.pos.z -= nz * push;
        b.pos.x += nx * push; b.pos.z += nz * push;

        // 98% phenolic resin specular momentum transfer
        const rel = (a.vel.x - b.vel.x) * nx + (a.vel.z - b.vel.z) * nz;
        if (rel > 0) {
          const jImp = rel * 0.98;
          a.vel.x -= jImp * nx; a.vel.z -= jImp * nz;
          b.vel.x += jImp * nx; b.vel.z += jImp * nz;
          if (jImp > 1.2 && events.length < 8) events.push({ i: a.i, x: a.pos.x, y: a.pos.y, z: a.pos.z, s: jImp });
        }
        a.awake = b.awake = true;
        moved.add(a);
        moved.add(b);
      }
    }
  }

  for (const p of players.values()) {
    if (p.room === 'ball') {
      for (const b of balls) {
        if (b.removed) continue;
        const dx = b.pos.x - p.pos.x;
        const dz = b.pos.z - p.pos.z;
        const d2 = dx * dx + dz * dz;
        const minD = 0.85;
        if (d2 >= minD * minD) continue;

        const d = Math.sqrt(d2) || 0.001;
        const nx = dx / d, nz = dz / d;

        b.pos.x = p.pos.x + nx * minD;
        b.pos.z = p.pos.z + nz * minD;
        b.pos.y = BALL_RADIUS;
        b.vel.y = 0;

        const isDashing = Date.now() - (p.lastDash || 0) < (p.dashDuration || 500);
        if (isDashing) {
          const hitSpeed = (p.cuePower || 16.0) * 1.20;
          b.vel.x = nx * hitSpeed;
          b.vel.z = nz * hitSpeed;
          b.awake = true;
          moved.add(b);
          events.push({ i: b.i, x: b.pos.x, y: b.pos.y, z: b.pos.z, s: Math.min(12, hitSpeed * 0.35) });
        } else {
          const push = 3.5;
          b.vel.x = nx * push;
          b.vel.z = nz * push;
          b.awake = true;
          moved.add(b);
        }
      }
    }

    // player grabs the frog hat by walking over it
    if (!frog.wearer && frog.y < 1.6) {
      const fdx = p.pos.x - frog.x;
      const fdz = p.pos.z - frog.z;
      if (fdx * fdx + fdz * fdz < 1.8 * 1.8) {
        frog.wearer = p.id;
        frog.vx = frog.vy = frog.vz = 0;
        broadcast({ t: 'frog', wearer: frog.wearer });
      }
    }
  }

  if (!frog.wearer) {
    frog.vy += -22 * (1 / 30);
    frog.x += frog.vx * (1 / 30);
    frog.y += frog.vy * (1 / 30);
    frog.z += frog.vz * (1 / 30);
    frog.vx *= 0.98; frog.vz *= 0.98;

    if (frog.y < 0.2) {
      frog.y = 0.2;
      frog.vy = 0;
      frog.vx *= 0.8;
      frog.vz *= 0.8;
    }

    const limX = ROOM.halfW - 0.5;
    const limZ = ROOM.halfD - 0.5;
    if (frog.x > limX) { frog.x = limX; frog.vx *= -0.5; }
    if (frog.x < -limX) { frog.x = -limX; frog.vx *= -0.5; }
    if (frog.z > limZ) { frog.z = limZ; frog.vz *= -0.5; }
    if (frog.z < -limZ) { frog.z = -limZ; frog.vz *= -0.5; }

    broadcast({ t: 'frogPos', x: frog.x, y: frog.y, z: frog.z });
  }

  if (moved.size) {
    broadcast({ t: 'balls', b: [...moved].map(b => ({ i: b.i, pos: b.pos, vel: b.vel })) }, null, 'ball');
  }
  if (events.length) broadcast({ t: 'bounce', e: events.slice(0, 10) });

  // Kuub room sticks physics & block collisions
  for (const s of kuubSticks) {
    if (!s.active) continue;
    const oldX = s.x;
    const oldY = s.y;
    const oldZ = s.z;

    s.vy += -22 * (1 / 30);
    s.x += s.vx * (1 / 30);
    s.y += s.vy * (1 / 30);
    s.z += s.vz * (1 / 30);
    s.rx += 0.25;

    if (s.y <= 0.15) {
      s.y = 0.15;
      s.vy = 0;
      s.vx *= 0.5;
      s.vz *= 0.5;
      if (Math.abs(s.vx) < 0.2 && Math.abs(s.vz) < 0.2) {
        s.active = false;
      }
    }

    if (contestState === 'active') {
      const thrower = players.get(s.throwerId);
      const throwerTeam = thrower ? (thrower.pos.z < 0 ? 1 : 2) : (s.z < 0 ? 1 : 2);

      for (const block of kuubBlocks) {
        if (block.removed || block.heldBy || block.inAir) continue;
        if (block.fallen && !block.isFieldKubb && block.type !== 'king') continue;
        if (block.type === 'mushroom' && block.team === throwerTeam && !block.isFieldKubb) continue;

        const segDX = s.x - oldX;
        const segDZ = s.z - oldZ;
        const segLen2 = segDX * segDX + segDZ * segDZ;
        let t = 0;
        if (segLen2 > 0) {
          t = Math.max(0, Math.min(1, ((block.x - oldX) * segDX + (block.z - oldZ) * segDZ) / segLen2));
        }
        const closestX = oldX + t * segDX;
        const closestZ = oldZ + t * segDZ;
        const dx = closestX - block.x;
        const dz = closestZ - block.z;
        const dist2d = dx * dx + dz * dz;

        const closestY = oldY + t * (s.y - oldY);
        const maxStemHeight = block.type === 'king' ? 0.45 : 0.35;
        const strictRadius = block.type === 'king' ? 0.55 : 0.45;

        if (closestY <= maxStemHeight && dist2d < strictRadius * strictRadius) {
          if (block.type === 'king') {
            const targetTeamMushroomsEliminated = throwerTeam === 1
              ? kuubBlocks.slice(5, 10).every(b => b.removed)
              : kuubBlocks.slice(0, 5).every(b => b.removed);

            block.fallen = true;
            contestState = 'over';
            contestWinner = targetTeamMushroomsEliminated ? throwerTeam : (throwerTeam === 1 ? 2 : 1);
            broadcastKuubState();
            broadcastContestStatus();

            setTimeout(() => {
              if (contestState === 'over') {
                resetKuubs();
                broadcastKuubState();
                broadcastContestStatus();
              }
            }, 7000);
          } else {
            const isOpponentMushroom = (throwerTeam === 1 && block.team === 2) || (throwerTeam === 2 && block.team === 1);
            if (isOpponentMushroom || block.isFieldKubb) {
              if (block.isFieldKubb) {
                block.removed = true;
                block.fallen = true;
              } else {
                block.fallen = true;
              }
              if (thrower) {
                thrower.level = (thrower.level || 0) + 1;
                send(thrower.ws, { t: 'levelUp', level: thrower.level });
              }
            }
          }
          s.active = false;
          broadcastKuubState();
          broadcastContestStatus();
        }
      }
    }
  }
  if (kuubSticks.length > 15) kuubSticks.shift();
  broadcastKuubSticks();

  // Airborne thrown Kuub blocks physics (field throwback)
  for (const block of kuubBlocks) {
    if (block.inAir) {
      block.vy += -22 * (1 / 30);
      block.x += block.vx * (1 / 30);
      block.y += block.vy * (1 / 30);
      block.z += block.vz * (1 / 30);
      if (block.y <= 0.35) {
        block.y = 0.35;
        block.vy = 0; block.vx = 0; block.vz = 0;
        block.inAir = false;
        block.fallen = false;
        block.isFieldKubb = true; // ENTERS LAST CHANCE MODE!
        broadcastKuubState();
      }
    }
  }

  // Kuub room selection & active thrower tracking
  const kuubPlayers = [...players.values()].filter(p => p.room === 'kuub');
  if (contestState === 'selecting') {
    for (const p of kuubPlayers) {
      for (const b of kuubBlocks) {
        if (b.type === 'select' && !b.removed) {
          const dx = p.pos.x - b.x;
          const dz = p.pos.z - b.z;
          if (dx * dx + dz * dz < 1.8 * 1.8) {
            b.removed = true;
            slotOwners[b.id - 100] = p.id;
            broadcastKuubState();
            send(p.ws, { t: 'toast', message: `🍄 You claimed Team ${b.team} slot ${(b.id - 100) % 3 + 1}!` });

            if (!slotOwners.includes(null)) {
              startActiveMatch();
            }
          }
        }
      }
    }
  } else if (contestState === 'active') {
    for (const p of kuubPlayers) {
      for (const block of kuubBlocks) {
        if (block.fallen && !block.heldBy && !block.inAir && block.type !== 'king') {
          const bdx = p.pos.x - block.x;
          const bdz = p.pos.z - block.z;
          if (bdx * bdx + bdz * bdz < 1.6 * 1.6) {
            block.heldBy = p.id;
            broadcastKuubState();
            send(p.ws, { t: 'toast', message: '🍄 You picked up a downed soldier! Toss it into the field!' });
          }
        }
      }
    }

    const activeThrower = players.get(activeThrowerId);
    if (!activeThrower || activeThrower.sticksLeft <= 0) {
      advanceTurn();
    }
  } else {
    activeThrowerId = null;
    const throwerMsg = { t: 'activeThrower', id: null, pos: null };
    for (const p of kuubPlayers) {
      if (p.ws.readyState === 1) p.ws.send(JSON.stringify(throwerMsg));
    }
  }

  // player bumps
  const ps = [...players.values()];
  const now = Date.now();
  for (let i = 0; i < ps.length; i++) {
    for (let j = i + 1; j < ps.length; j++) {
      const a = ps[i], c = ps[j];
      const dx = a.pos.x - c.pos.x;
      const dz = a.pos.z - c.pos.z;
      if (dx * dx + dz * dz > 0.9 * 0.9) continue;
      const key = `${a.id}:${c.id}`;
      if (now - (bumpCooldown.get(key) || 0) < 3000) continue;
      bumpCooldown.set(key, now);
      const mega = Math.random() < 0.25;
      let msg = BUMP_LINES[(Math.random() * BUMP_LINES.length) | 0]
        .replace('{a}', a.name).replace('{b}', c.name);
      if (mega) msg = '💢 MEGA BONK! ' + msg;
      const len = Math.hypot(dx, dz) || 1;
      broadcast({
        t: 'bump', aId: a.id, bId: c.id, msg, mega,
        x: (a.pos.x + c.pos.x) / 2, z: (a.pos.z + c.pos.z) / 2,
        nx: dx / len, nz: dz / len,
      });
    }
  }
}, DT * 1000);

function sanitizeAvatarImg(img) {
  return typeof img === 'string' && img.length <= 50000 &&
    /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(img) ? img : null;
}

wss.on('connection', (ws) => {
  const id = nextId++;
  let joined = false;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'join' && !joined) {
      joined = true;
      const name = String(msg.name || 'Guest').slice(0, 20) || 'Guest';

      if (name !== 'Guest') {
        for (const [existingId, p] of players.entries()) {
          if (p.name === name) {
            try { p.ws.close(); } catch {}
            players.delete(existingId);
            broadcast({ t: 'playerLeft', id: existingId });

            // Clean up selections if they held any
            for (let i = 0; i < 6; i++) {
              if (slotOwners[i] === existingId) {
                slotOwners[i] = null;
              }
            }
          }
        }
      }

      const color = NEON_COLORS[id % NEON_COLORS.length];
      const angle = Math.random() * Math.PI * 2;
      const roomName = msg.room === 'kuub' ? 'kuub' : 'ball';
      const player = {
        id, name, color, ws,
        room: roomName,
        team: 0,
        sticksLeft: 6,
        level: 0,
        pos: { x: Math.cos(angle) * 4, y: 0, z: Math.sin(angle) * 4 },
        ry: 0,
        velX: 0,
        velZ: 0,
        lastDash: 0,
        avatar: sanitizeAvatarImg(msg.avatar),
      };
      players.set(id, player);
      send(ws, {
        t: 'init',
        id, color,
        pos: player.pos,
        roomName: roomName,
        players: [...players.values()]
          .filter(p => p.id !== id && p.room === roomName)
          .map(p => ({ id: p.id, name: p.name, color: p.color, pos: p.pos, ry: p.ry, avatar: p.avatar })),
        strokes,
        music: musicUrl ? { url: musicUrl, elapsed: (Date.now() - musicStart) / 1000 } : null,
        room: ROOM,
        frog: frog,
        kuubBlocks: roomName === 'kuub' ? kuubBlocks : undefined,
      });
      broadcast({ t: 'playerJoined', id, name, color, pos: player.pos, ry: player.ry, avatar: player.avatar, room: roomName }, id, roomName);
      return;
    }

    const p = players.get(id);
    if (!p) return;

    switch (msg.t) {
      case 'move': {
        if (msg.pos && typeof msg.pos.x === 'number') {
          const z = Math.max(-ROOM.halfD, Math.min(ROOM.halfD, msg.pos.z));
          const minX = z >= ANNEX.minZ && z <= ANNEX.maxZ ? ANNEX.minX : -ROOM.halfW;

          if (Date.now() - (p.lastDash || 0) < (p.dashDuration || 500)) {
            // Apply cue ball dash velocity
            p.pos.x += p.velX * DT;
            p.pos.z += p.velZ * DT;
            p.pos.x = Math.max(minX, Math.min(ROOM.halfW, p.pos.x));
            p.pos.z = Math.max(-ROOM.halfD, Math.min(ROOM.halfD, p.pos.z));
          } else {
            p.velX = 0; p.velZ = 0;
            p.pos = {
              x: Math.max(minX, Math.min(ROOM.halfW, msg.pos.x)),
              y: Math.max(0, Math.min(ROOM.height, msg.pos.y)),
              z,
            };
          }
          p.ry = Number(msg.ry) || 0;
          broadcast({ t: 'playerMoved', id, pos: p.pos, ry: p.ry }, id, p.room);
        }
        break;
      }
      case 'draw': {
        if (Array.isArray(msg.segs)) {
          const segs = msg.segs.slice(0, 50).filter(s => s &&
            [s.x0, s.y0, s.x1, s.y1].every(value => Number.isFinite(value) && value >= 0 && value <= 1) &&
            s.surface === 'board' && /^#[\da-f]{6}$/i.test(s.color) &&
            Number.isFinite(s.size) && Number.isFinite(s.opacity) &&
            ['round', 'square', 'marker', 'eraser'].includes(s.tool)
          ).map(s => ({
            surface: s.surface, x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1,
            color: s.color, size: Math.max(1, Math.min(80, s.size)),
            opacity: Math.max(0.05, Math.min(1, s.opacity)), tool: s.tool,
          }));
          if (segs.length) {
            try {
              fs.writeSync(paintFd, JSON.stringify(segs) + '\n');
              fs.fsyncSync(paintFd);
            } catch (error) {
              console.error('Could not save paint:', error.message);
              send(ws, { t: 'paintError', message: 'Paint could not be saved. Please try again later.' });
              break;
            }
            strokes.push(...segs);
            broadcast({ t: 'draw', segs });
          }
        }
        break;
      }
      case 'switchRoom': {
        const targetRoom = msg.room === 'kuub' ? 'kuub' : 'ball';
        if (p.room === targetRoom) break;
        const oldRoom = p.room;
        broadcast({ t: 'playerLeft', id }, id, oldRoom);
        p.room = targetRoom;
        p.pos = { x: 2, y: 0, z: 0 };

        send(ws, {
          t: 'init',
          id, color: p.color,
          pos: p.pos,
          roomName: targetRoom,
          players: [...players.values()]
            .filter(player => player.id !== id && player.room === targetRoom)
            .map(player => ({ id: player.id, name: player.name, color: player.color, pos: player.pos, ry: player.ry, avatar: player.avatar })),
          strokes,
          music: musicUrl ? { url: musicUrl, elapsed: (Date.now() - musicStart) / 1000 } : null,
          room: ROOM,
          frog: frog,
          kuubBlocks: targetRoom === 'kuub' ? kuubBlocks : undefined,
        });
        broadcast({ t: 'playerJoined', id, name: p.name, color: p.color, pos: p.pos, ry: p.ry, avatar: p.avatar, room: targetRoom }, id, targetRoom);
        break;
      }
      case 'avatar': {
        p.avatar = sanitizeAvatarImg(msg.img);
        broadcast({ t: 'avatarUpdated', id, img: p.avatar }, id, p.room);
        break;
      }
      case 'startContest': {
        if (p.room !== 'kuub') break;
        contestState = 'active';
        contestWinner = null;
        resetKuubs();
        broadcastKuubState();
        broadcastKuubSticks();
        broadcastContestStatus();
        broadcast({ t: 'resetContestClient' }, null, 'kuub');
        break;
      }
      case 'resetField': {
        if (p.room !== 'kuub') break;
        resetKuubs();
        broadcastKuubState();
        broadcastKuubSticks();
        broadcastContestStatus();
        broadcast({ t: 'resetContestClient' }, null, 'kuub');
        break;
      }
      case 'resetRack': {
        if (p.room !== 'ball') break;
        reset9BallRack();
        broadcast({ t: 'balls', b: balls.map(b => ({ i: b.i, pos: b.pos, vel: b.vel, removed: b.removed })) }, null, 'ball');
        broadcast({ t: 'toast', message: '🎱 9-Ball Rack Reset!' }, null, 'ball');
        break;
      }
      case 'toss': {
        if (frog.wearer === id) {
          frog.wearer = null;
          frog.x = p.pos.x - Math.sin(p.ry) * 0.9;
          frog.y = p.pos.y + 1.6;
          frog.z = p.pos.z - Math.cos(p.ry) * 0.9;
          const dir = msg.dir || { x: 0, y: 0, z: 0 };
          const len = Math.hypot(+dir.x || 0, +dir.y || 0, +dir.z || 0) || 1;
          frog.vx = ((+dir.x || 0) / len) * 16;
          frog.vy = Math.max(3, ((+dir.y || 0) / len) * 16 + 4);
          frog.vz = ((+dir.z || 0) / len) * 16;
          broadcast({ t: 'frog', wearer: null, x: frog.x, y: frog.y, z: frog.z });
        }
        break;
      }
      case 'throwStick': {
        if (p.room !== 'kuub' || contestState !== 'active') {
          send(ws, { t: 'toast', message: '⚠️ Contest has not started yet!' });
          break;
        }
        if (activeThrowerId !== null && p.id !== activeThrowerId) {
          send(ws, { t: 'toast', message: '⚠️ It is not your turn to throw!' });
          break;
        }
        if (typeof p.sticksLeft !== 'number') p.sticksLeft = 6;
        if (typeof p.level !== 'number') p.level = 0;
        if (p.sticksLeft <= 0) {
          send(ws, { t: 'toast', message: '⚠️ Out of batons for this turn (6/6 used)!' });
          break;
        }
        p.sticksLeft--;
        send(ws, { t: 'sticksLeft', count: p.sticksLeft });

        const precisionRadius = 2.2 * Math.pow(0.98, p.level || 0);
        const r = (Math.random() + Math.random()) * 0.5 * precisionRadius;
        const angle = Math.random() * Math.PI * 2;
        const targetX = (msg.target?.x || p.pos.x) + Math.cos(angle) * r;
        const targetZ = (msg.target?.z || p.pos.z - 5) + Math.sin(angle) * r;

        const startX = p.pos.x - Math.sin(p.ry) * 0.9;
        const startY = p.pos.y + 1.2;
        const startZ = p.pos.z - Math.cos(p.ry) * 0.9;

        const dx = targetX - startX;
        const dz = targetZ - startZ;
        const dist2d = Math.hypot(dx, dz);

        const vy = Math.max(5, dist2d * 0.35 + 2);
        const g = Math.abs(GRAVITY);
        const endY = 0.15;

        // 0 = (startY - endY) + vy*t - 0.5*g*t^2
        const a = 0.5 * g;
        const b = -vy;
        const c = -(startY - endY);
        const t = (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);

        const vx = dx / t;
        const vz = dz / t;

        const stick = {
          id: nextStickId++,
          throwerId: id,
          x: startX,
          y: startY,
          z: startZ,
          vx: vx,
          vy: vy,
          vz: vz,
          rx: Math.random() * Math.PI,
          ry: p.ry,
          rz: 0,
          active: true
        };
        kuubSticks.push(stick);
        broadcastKuubSticks();
        break;
      }
      case 'tossKuub': {
        if (p.room !== 'kuub') break;
        const block = kuubBlocks.find(b => b.id === msg.blockId && b.heldBy === p.id);
        if (!block) break;
        block.heldBy = null;

        const precisionRadius = 2.2 * Math.pow(0.98, p.level || 0);
        const r = (Math.random() + Math.random()) * 0.5 * precisionRadius;
        const angle = Math.random() * Math.PI * 2;
        const targetX = (msg.target?.x || p.pos.x) + Math.cos(angle) * r;
        const targetZ = (msg.target?.z || p.pos.z - 4) + Math.sin(angle) * r;

        const startX = p.pos.x - Math.sin(p.ry) * 0.9;
        const startY = p.pos.y + 1.2;
        const startZ = p.pos.z - Math.cos(p.ry) * 0.9;

        const dx = targetX - startX;
        const dz = targetZ - startZ;
        const dist2d = Math.hypot(dx, dz);

        const vy = Math.max(5, dist2d * 0.35 + 2);
        const g = Math.abs(GRAVITY);
        const endY = 0.35;

        const a = 0.5 * g;
        const b = -vy;
        const c = -(startY - endY);
        const t = (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);

        block.x = startX; block.y = startY; block.z = startZ;
        block.vx = dx / t; block.vy = vy; block.vz = dz / t;
        block.inAir = true;
        broadcastKuubState();
        break;
      }

      case 'kickCue': {
        if (p.room !== 'ball') break;
        const ballNum = Number(msg.targetBallNum);
        const targetBall = balls.find(b => b.num === ballNum && !b.removed);
        if (targetBall) {
          const nx = Number(msg.nx) || 0;
          const nz = Number(msg.nz) || -1;
          const speed = Math.max(16, Math.min(50, Number(msg.speed) || 36.0));

          targetBall.vel.x = nx * speed;
          targetBall.vel.z = nz * speed;
          targetBall.awake = true;

          broadcast({ t: 'balls', b: [{ i: targetBall.i, pos: targetBall.pos, vel: targetBall.vel }] }, null, 'ball');
        }
        break;
      }

      case 'cueHitBall': {
        if (p.room !== 'ball') break;
        const targetBall = balls.find(b => b.num === msg.ballNum && !b.removed);
        if (targetBall) {
          const speed = Math.max(16, Math.min(60, Number(msg.speed) || 25.0));
          const hx = Number(msg.hx) || 0;
          const hz = Number(msg.hz) || -1;
          targetBall.vel.x = hx * speed;
          targetBall.vel.z = hz * speed;
          targetBall.awake = true;

          broadcast({ t: 'balls', b: [{ i: targetBall.i, pos: targetBall.pos, vel: targetBall.vel }] }, null, 'ball');
        }
        p.lastDash = 0;
        break;
      }

      case 'kick': {
        if (p.room === 'kuub') break; // No balls in Kuub Room
        const b = balls[msg.i | 0];
        if (!b) break;
        // Only allow kicks when the player is actually near that ball.
        const dx = b.pos.x - p.pos.x;
        const dz = b.pos.z - p.pos.z;
        if (dx * dx + dz * dz > 3.6 * 3.6) break;
        const dir = msg.dir || {};
        const len = Math.hypot(+dir.x || 0, +dir.y || 0, +dir.z || 0) || 1;
        // Randomized strength: ~35% of kicks are rockets that send the ball flying.
        const rocket = Math.random() < 0.35;
        const power = rocket ? 24 + Math.random() * 10 : 13 + Math.random() * 8;
        const up = rocket
          ? 0.65 + Math.random() * 0.35
          : Math.max(0.22, (+dir.y || 0) / len);
        b.vel.x = b.vel.x * 0.2 + ((+dir.x || 0) / len) * power;
        b.vel.z = b.vel.z * 0.2 + ((+dir.z || 0) / len) * power;
        b.vel.y = Math.max(b.vel.y, 0) + up * power * 0.75;
        b.awake = true;
        broadcast({ t: 'kicked', i: b.i, x: b.pos.x, y: b.pos.y, z: b.pos.z, p: power }, null, 'ball');
        break;
      }
      case 'signal': {
        const targetPlayer = players.get(msg.target);
        if (targetPlayer && targetPlayer.ws) {
          send(targetPlayer.ws, { t: 'signal', from: id, signal: msg.signal });
        }
        break;
      }
      case 'speaking': {
        broadcast({ t: 'speaking', id, speaking: !!msg.speaking }, id);
        break;
      }
    }
  });

  ws.on('close', () => {
    if (frog.wearer === id) {
      resetFrog();
      broadcast({ t: 'frog', wearer: null, x: frog.x, z: frog.z });
    }
    if (players.delete(id)) broadcast({ t: 'playerLeft', id });
  });
});

server.listen(PORT, () => {
  console.log(`Neon room running at http://localhost:${server.address().port}`);
});
