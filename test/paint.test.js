const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const WebSocket = require('ws');

function message(socket, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off('message', receive); reject(new Error(`Timed out waiting for ${type}`)); }, 10000);
    function receive(raw) {
      const data = JSON.parse(raw);
      if (data.t !== type) return;
      clearTimeout(timer); socket.off('message', receive); resolve(data);
    }
    socket.on('message', receive);
  });
}

async function start(dataDir) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: '0', PAINT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const url = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited: ${code}`)));
    child.stdout.on('data', data => {
      const match = String(data).match(/http:\/\/localhost:(\d+)/);
      if (match) resolve(`ws://127.0.0.1:${match[1]}`);
    });
  });
  return { child, url };
}

async function join(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const initial = message(socket, 'init');
  socket.send(JSON.stringify({ t: 'join', name: 'Artist' }));
  return { socket, initial: await initial };
}

async function stop(child) {
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}

test('paint is shared, validated, durable, never globally cleared or truncated', { timeout: 60000 }, async context => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainie-paint-'));
  let server = await start(dataDir);
  const sockets = [];
  context.after(async () => {
    sockets.forEach(socket => socket.terminate());
    if (server.child.exitCode === null && server.child.signalCode === null) await stop(server.child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const first = await join(server.url), second = await join(server.url);
  sockets.push(first.socket, second.socket);
  assert.deepEqual(first.initial.strokes, []);
  const segment = { surface: 'board', x0: 0.1, y0: 0.2, x1: 0.3, y1: 0.4,
    color: '#ff2d95', size: 12, opacity: 0.6, tool: 'round' };
  const segments = ['round', 'square', 'marker', 'eraser'].map(tool => ({ ...segment, tool }));
  const senderEcho = message(first.socket, 'draw'), remoteEcho = message(second.socket, 'draw');
  first.socket.send(JSON.stringify({ t: 'draw', segs: segments }));
  assert.deepEqual((await senderEcho).segs, segments);
  assert.deepEqual((await remoteEcho).segs, segments);
  first.socket.send('null');
  first.socket.send(JSON.stringify({ t: 'clearBoard' }));
  first.socket.send(JSON.stringify({ t: 'draw', segs: [null, { ...segment, x1: 2 },
    { ...segment, surface: 'surface-0' }, { ...segment, surface: 'unknown' },
    { ...segment, color: 'url(bad)' }, { ...segment, opacity: null }] }));
  const barrier = message(second.socket, 'playerMoved');
  first.socket.send(JSON.stringify({ t: 'move', pos: { x: 0, y: 0, z: 0 }, ry: 0 }));
  await barrier;
  const later = await join(server.url); sockets.push(later.socket);
  assert.deepEqual(later.initial.strokes, segments);
  later.socket.terminate(); second.socket.terminate();
  for (let batch = 0; batch < 401; batch++) {
    const saved = message(first.socket, 'draw');
    first.socket.send(JSON.stringify({ t: 'draw', segs: Array.from({ length: 50 }, () => segment) }));
    await saved;
  }
  const expected = [...segments, ...Array.from({ length: 20050 }, () => segment)];
  first.socket.terminate();
  await stop(server.child);
  server = await start(dataDir);
  const restored = await join(server.url); sockets.push(restored.socket);
  assert.deepEqual(restored.initial.strokes, expected);
  const journal = fs.readFileSync(path.join(dataDir, 'paint.jsonl'), 'utf8').trim().split('\n').flatMap(line => JSON.parse(line));
  assert.deepEqual(journal, expected);
});
test('avatar body paint is validated, shared on join, and relayed on update', { timeout: 30000 }, async context => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainie-avatar-'));
  const server = await start(dataDir);
  const sockets = [];
  context.after(async () => {
    sockets.forEach(socket => socket.terminate());
    if (server.child.exitCode === null && server.child.signalCode === null) await stop(server.child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

  const first = new WebSocket(server.url);
  await once(first, 'open');
  sockets.push(first);
  const firstInit = message(first, 'init');
  first.send(JSON.stringify({ t: 'join', name: 'Painter', avatar: png }));
  await firstInit;

  // join avatar is visible to later joiners; invalid join avatars are nulled
  const second = new WebSocket(server.url);
  await once(second, 'open');
  sockets.push(second);
  const secondInit = message(second, 'init');
  const joinedBroadcast = message(first, 'playerJoined');
  second.send(JSON.stringify({ t: 'join', name: 'Blank', avatar: 'javascript:alert(1)' }));
  assert.equal((await secondInit).players.find(p => p.name === 'Painter').avatar, png);
  assert.equal((await joinedBroadcast).avatar, null);

  // live updates are broadcast to other players, oversized ones are nulled
  const png2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAA==';
  const updated = message(second, 'avatarUpdated');
  first.send(JSON.stringify({ t: 'avatar', img: png2 }));
  assert.equal((await updated).img, png2);
  const cleared = message(second, 'avatarUpdated');
  first.send(JSON.stringify({ t: 'avatar', img: 'data:image/png;base64,' + 'A'.repeat(60000) }));
  assert.equal((await cleared).img, null);
});
