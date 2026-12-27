const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

// Room bounds (must match client): 20% reduced length (halfD = 16)
const ROOM = { halfW: 10, halfD: 16, height: 6 };
const BALL_RADIUS = 0.45;
const CUSHION = {
  innerHalfW: 9.075,
  innerHalfD: 15.075,
  pocketOpeningRadius: 1.2,
  cornerPocketOpeningRadius: 1.5,
  outerHalfW: ROOM.halfW + BALL_RADIUS + 0.5,
  outerHalfD: ROOM.halfD + BALL_RADIUS + 0.5
};
const POCKETS = [
  { x: -9.5, z: -15.5, corner: true },
  { x: 9.5, z: -15.5, corner: true },
  { x: -9.5, z: 15.5, corner: true },
  { x: 9.5, z: 15.5, corner: true },
  { x: -9.85, z: 0 },
  { x: 9.85, z: 0 }
];

const app = express();

// Force no-cache on all files to prevent Chrome caching issues
app.use((req, res, next) => {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0',
    'Surrogate-Control': 'no-store'
  });
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules/three')));
app.use('/vendor/lucide', express.static(path.join(__dirname, 'node_modules/lucide/dist/umd')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 512 * 1024 });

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



const BALL_CONFIG = [
  // CUE BALL
  { num: 0, color: '#ffffff', type: 'cue' },
  
  // 9-BALL (1-7 solids, 9 is yellow)
  { num: 1, color: '#ffe900', type: 'solid' },
  { num: 2, color: '#0066ff', type: 'solid' },
  { num: 3, color: '#ff3131', type: 'solid' },
  { num: 4, color: '#9933ff', type: 'solid' },
  { num: 5, color: '#ff6600', type: 'solid' },
  { num: 6, color: '#00cc44', type: 'solid' },
  { num: 7, color: '#880000', type: 'solid' },
  
  // 8-BALL
  { num: 8, color: '#171717', type: 'eightball' },
  
  // 8-BALL STRIPES (9-15, with same colors as 1-7)
  { num: 9, color: '#ffe900', type: 'stripe' },
  { num: 10, color: '#0066ff', type: 'stripe' },
  { num: 11, color: '#ff3131', type: 'stripe' },
  { num: 12, color: '#9933ff', type: 'stripe' },
  { num: 13, color: '#ff6600', type: 'stripe' },
  { num: 14, color: '#00cc44', type: 'stripe' },
  { num: 15, color: '#880000', type: 'stripe' },
];

// Quick lookup: ball number to config
const BALL_BY_NUM = Object.fromEntries(BALL_CONFIG.map(b => [b.num, b]));

// Debug logging utility
const DEBUG_ENABLED = process.env.DEBUG_GAME === 'true';
function logDebug(category, message, data = null) {
  if (!DEBUG_ENABLED) return;
  const timestamp = new Date().toISOString().split('T')[1].split('.')[0];
  const prefix = `[${timestamp}] [${category}]`;
  if (data) console.log(prefix, message, data);
  else console.log(prefix, message);
}

let balls = [];
let currentGameMode = '9ball';
let cuePlacementOwner = null;
let shotShooterId = null;
let shotShooterName = null;
let shotFirstContact = null;
let shotEvaluated = true;
let shotBallsSunkStart = 0; // Balls sunk before this shot started
let shotPhaseStart = null; // Game phase when shot started

// ===== GAME RULES STATE =====
let gameState = {
  mode: '9ball', // '9ball' or '8ball'
  phase: 'waiting', // 'waiting', 'break', 'playing', 'won'
  currentPlayer: null, // Player ID whose turn it is
  players: [], // [{ id, name }, ...]
  
  // 9-ball specific
  nextRequired: 1, // Next ball to hit (1-9)
  ballsSunk: [], // Array of ball numbers sunk
  ballInHandPlayer: null, // Player ID who has ball in hand, null if none
  
  // 8-ball specific
  playerOwnership: {}, // { playerId: 'solid' | 'stripe' }
  solidsSunk: [],
  stripesSunk: [],
  
  lastShotPocketed: false, // Did last shot pocket a ball?
};

function resetGameState(mode = '9ball', playerIds = []) {
  gameState = {
    mode: mode,
    phase: playerIds.length > 0 ? 'break' : 'waiting',
    currentPlayer: playerIds.length > 0 ? playerIds[0] : null,
    players: playerIds.map(id => {
      const p = players.get(id);
      return { id, name: p ? p.name : 'Player' };
    }),
    nextRequired: 1,
    ballsSunk: [],
    ballInHandPlayer: null, // Ball-in-hand only after fouls (9-ball) or scratches (8-ball), not on break
    playerOwnership: {},
    solidsSunk: [],
    stripesSunk: [],
    lastShotPocketed: false,
    
    // 9-ball specific tracking (official WPA rules)
    breakLegal: false, // Track if break was legal (for push-out rule)
    shotAfterBreak: false, // Track if this is the first shot after break (for push-out)
    pushOutAvailable: false, // Available after legal break, only on first shot after break
    consecutiveFouls: {}, // Player ID -> consecutive foul count in current rack
    
    // 8-ball specific tracking (official WPA rules)
    tableOpen: mode === '8ball', // Table is open after break until group established
    calledBall: null, // Player's intended ball for this shot
    calledPocket: null, // Player's intended pocket for this shot
    safetyDeclared: false, // Whether player announced "safety" before shot
  };
  console.log('[GameRules] Reset game state:', gameState);
}

function isBallSolidOrStripe(ballNum) {
  const ballCfg = BALL_BY_NUM[ballNum];
  if (!ballCfg) return null;
  if (ballCfg.type === 'solid') return 'solid';
  if (ballCfg.type === 'stripe') return 'stripe';
  return null; // cue, eightball, or unknown
}

function isSolidBall(ballNum) {
  return BALL_BY_NUM[ballNum]?.type === 'solid';
}

function isStripeBall(ballNum) {
  return BALL_BY_NUM[ballNum]?.type === 'stripe';
}

function isEightBall(ballNum) {
  return ballNum === 8;
}

function isCueBall(ballNum) {
  return ballNum === 0;
}

function assignPlayerOwnership8Ball(ballNum, playerId) {
  if (gameState.phase !== 'break' || gameState.playerOwnership[playerId]) {
    return; // Already assigned or not on break
  }
  const ownership = isBallSolidOrStripe(ballNum);
  if (!ownership) return;
  gameState.playerOwnership[playerId] = ownership;
  console.log(`[GameRules] Player ${playerId} assigned: ${ownership}`);
}

function trackBallSunk(ballNum) {
  if (!gameState.ballsSunk.includes(ballNum)) {
    gameState.ballsSunk.push(ballNum);
    gameState.lastShotPocketed = true;
    logDebug('BALLS', `Ball ${ballNum} tracked`, { sunk: gameState.ballsSunk });
  }
}

function handleNineBallSunk(ballNum, playerId) {
  logDebug('9BALL', `Ball ${ballNum} sunk by ${playerId}`);
  
  // 9-ball specific logic
  if (ballNum >= 1 && ballNum <= 9) {
    if (ballNum === gameState.nextRequired) {
      gameState.nextRequired = Math.min(10, gameState.nextRequired + 1);
      logDebug('9BALL', `Valid pocket - nextRequired now ${gameState.nextRequired}`);
    }
    
    // Win/Loss condition for 9-ball
    if (ballNum === 9) {
      if (gameState.nextRequired === 10) {
        logDebug('9BALL', `Win condition met - sank 9 when required`);
        endGameWonServer(playerId); // Won - sank 9 when it was required
      } else {
        logDebug('9BALL', `Loss condition met - sank 9 out of order (nextRequired was ${gameState.nextRequired})`);
        endGameLostServer(playerId); // Lost - sank 9 out of order
      }
    }
  }
}

function handleEightBallSunk(ballNum, playerId) {
  logDebug('8BALL', `Ball ${ballNum} sunk by ${playerId}`, { solid: gameState.solidsSunk.length, stripe: gameState.stripesSunk.length });
  
  // Check 8-ball win conditions (official rules)
  if (isEightBall(ballNum)) {
    const gameEnded = validate8BallWinCondition(ballNum, playerId);
    return; // Game already ended by validate8BallWinCondition
  }
  
  // Establish groups on first legal pocket (table open)
  if (gameState.tableOpen) {
    establishGroup8Ball(ballNum, playerId);
  }
  
  // Track sunk solids and stripes
  if (isSolidBall(ballNum) && !gameState.solidsSunk.includes(ballNum)) {
    gameState.solidsSunk.push(ballNum);
  } else if (isStripeBall(ballNum) && !gameState.stripesSunk.includes(ballNum)) {
    gameState.stripesSunk.push(ballNum);
  }
  
  console.log(`[8ball] Solids: ${gameState.solidsSunk.length}/7, Stripes: ${gameState.stripesSunk.length}/7`);
}

function handleBallSunkServer(ballNum, playerId) {
  if (!gameState || !ballNum && ballNum !== 0) return; // Allow ball 0 (cue ball)
  
  console.log(`[GameRules] Ball ${ballNum} sunk by ${playerId}, phase=${gameState.phase}, player=${gameState.currentPlayer}`);
  
  // Handle cue ball scratch
  if (ballNum === 0) {
    console.log(`[GameRules] SCRATCH! Cue ball sunk by ${playerId}`);
    recordFoul(gameState.currentPlayer);
    
    if (gameState.mode === '9ball') {
      // 9-ball scratch: 1-ball is spotted, opponent gets ball-in-hand
      if (!gameState.ballsSunk.includes(1)) {
        gameState.ballsSunk.push(1);
      }
      const currentIdx = gameState.players.findIndex(p => p.id === gameState.currentPlayer);
      const opponent = gameState.players[(currentIdx + 1) % gameState.players.length];
      switchTurnServer();
      gameState.ballInHandPlayer = gameState.currentPlayer;
      gameState.nextRequired = 2;
      broadcast({ t: 'cuePlacementMode', enabled: true, ownerId: gameState.ballInHandPlayer }, null, 'ball');
      broadcast({ t: 'toast', message: `💥 Scratch! ${opponent.name} has ball in hand.` }, null, 'ball');
    } else if (gameState.mode === '8ball') {
      // 8-ball scratch: opponent gets ball-in-hand anywhere
      const currentIdx = gameState.players.findIndex(p => p.id === gameState.currentPlayer);
      const opponent = gameState.players[(currentIdx + 1) % gameState.players.length];
      switchTurnServer();
      gameState.ballInHandPlayer = gameState.currentPlayer;
      broadcast({ t: 'cuePlacementMode', enabled: true, ownerId: gameState.ballInHandPlayer }, null, 'ball');
      broadcast({ t: 'toast', message: `💥 Scratch! ${opponent.name} has ball in hand.` }, null, 'ball');
    }
    return;
  }
  
  trackBallSunk(ballNum);
  
  // Only apply game rules during playing phase
  if (gameState.phase !== 'playing') {
    console.log(`[Debug] Ball ${ballNum} tracked but rules only apply in playing phase`);
    return;
  }
  
  // Apply game-mode-specific rules
  if (gameState.mode === '9ball') {
    handleNineBallSunk(ballNum, playerId);
  } else if (gameState.mode === '8ball') {
    handleEightBallSunk(ballNum, playerId);
  }
}

function endGameWonServer(winnerId) {
  gameState.phase = 'won';
  const winner = players.get(winnerId)?.name || 'Player';
  broadcast({ t: 'gameWon', winnerId, winnerName: winner }, null, 'ball');
  console.log(`[GameRules] Game won by ${winnerId}`);
}

function endGameLostServer(loserId) {
  gameState.phase = 'won';
  const loser = players.get(loserId)?.name || 'Player';
  broadcast({ t: 'gameLost', loserId, loserName: loser }, null, 'ball');
  console.log(`[GameRules] Game lost by ${loserId}`);
}

// ===== OFFICIAL 9-BALL RULES ENFORCEMENT =====

function recordFoul(playerId) {
  // Initialize consecutive foul counter if needed
  if (!gameState.consecutiveFouls[playerId]) {
    gameState.consecutiveFouls[playerId] = 0;
  }
  
  gameState.consecutiveFouls[playerId]++;
  const foulCount = gameState.consecutiveFouls[playerId];
  const playerName = players.get(playerId)?.name || 'Player';
  
  console.log(`[GameRules] Foul #${foulCount} for ${playerName}`);
  
  // Check for three-foul rule
  if (foulCount === 2) {
    // Warn after 2nd foul
    const msg = `⚠️ WARNING: ${playerName} is on two fouls!`;
    broadcast({ t: 'toast', message: msg }, null, 'ball');
    console.log(`[GameRules] ${msg}`);
  } else if (foulCount >= 3) {
    // Three-foul rule: Player loses rack
    const msg = `💥 THREE FOULS! ${playerName} loses the rack!`;
    broadcast({ t: 'toast', message: msg }, null, 'ball');
    console.log(`[GameRules] ${msg}`);
    // The opponent wins the rack
    const currentIdx = gameState.players.findIndex(p => p.id === playerId);
    const opponent = gameState.players[(currentIdx + 1) % gameState.players.length];
    endGameWonServer(opponent.id);
    return true; // Indicate loss occurred
  }
  return false;
}

function resetConsecutiveFouls(playerId) {
  // Reset consecutive foul count when player makes a legal shot
  if (gameState.consecutiveFouls[playerId]) {
    console.log(`[GameRules] Consecutive fouls reset for ${playerId}`);
    gameState.consecutiveFouls[playerId] = 0;
  }
}

function isPushOutAvailable() {
  // Push-out is available ONLY after a legal break, on the first shot
  return gameState.mode === '9ball' && 
         gameState.breakLegal && 
         !gameState.shotAfterBreak && 
         gameState.pushOutAvailable;
}

function declareNextPlayerFoulWarning(playerId) {
  const foulCount = gameState.consecutiveFouls[playerId] || 0;
  if (foulCount === 1) {
    const playerName = players.get(playerId)?.name || 'Player';
    const msg = `ℹ️ ${playerName} has one foul.`;
    broadcast({ t: 'toast', message: msg }, null, 'ball');
  }
}

// ===== OFFICIAL 8-BALL RULES ENFORCEMENT =====

function isPlayersBall8Ball(ballNum, playerId) {
  // If table is open, any ball (except 8) is acceptable
  if (gameState.tableOpen && ballNum !== 8) return true;
  
  // If group assigned, check ownership
  const playerOwn = gameState.playerOwnership[playerId];
  if (!playerOwn) return false;
  
  if (playerOwn === 'solid') return isSolidBall(ballNum);
  if (playerOwn === 'stripe') return isStripeBall(ballNum);
  return false;
}

function validateEightBallShot() {
  // Check if first contact was player's ball (or any ball if table open)
  if (shotFirstContact !== null) {
    const isCorrectBall = isPlayersBall8Ball(shotFirstContact, gameState.currentPlayer);
    
    if (!isCorrectBall) {
      // Wrong ball first - foul
      const opponent = gameState.players.find(p => p.id !== gameState.currentPlayer);
      const toastMsg = `⚠️ Foul! Hit ${shotFirstContact}-ball instead of your group.`;
      broadcast({ t: 'toast', message: toastMsg }, null, 'ball');
      console.log(`[GameRules] 8-Ball Foul: Wrong ball first. ${opponent.name} has ball in hand.`);
      
      switchTurnServer();
      gameState.ballInHandPlayer = gameState.currentPlayer;
      broadcast({ t: 'cuePlacementMode', enabled: true, ownerId: gameState.ballInHandPlayer }, null, 'ball');
      return false; // Foul occurred
    }
  }
  
  return true; // Legal shot
}

function establishGroup8Ball(ballNum, playerId) {
  // On first legal pocket after break, establish groups
  if (!gameState.tableOpen) return; // Already established
  
  const ownership = isBallSolidOrStripe(ballNum);
  if (!ownership) return;
  
  gameState.playerOwnership[playerId] = ownership;
  const opponent = gameState.players.find(p => p.id !== playerId);
  gameState.playerOwnership[opponent.id] = ownership === 'solid' ? 'stripe' : 'solid';
  gameState.tableOpen = false;
  
  const playerName = players.get(playerId)?.name || 'Player';
  const opponentName = players.get(opponent.id)?.name || 'Player';
  const msg = `✅ ${playerName}: ${ownership.toUpperCase()} | ${opponentName}: ${ownership === 'solid' ? 'STRIPE' : 'SOLID'}`;
  broadcast({ t: 'toast', message: msg }, null, 'ball');
  console.log(`[GameRules] 8-Ball Groups Established: ${playerName}=${ownership}, ${opponentName}=${ownership === 'solid' ? 'stripe' : 'solid'}`);
}

function validate8BallWinCondition(ballNum, playerId) {
  // Check immediate loss conditions
  if (ballNum === 8) {
    const playerOwn = gameState.playerOwnership[playerId];
    
    // Loss: 8-ball before all group balls cleared
    if (playerOwn === 'solid' && gameState.solidsSunk.length < 7) {
      const msg = `💔 Loss! Shot 8-ball before clearing all solids (${7 - gameState.solidsSunk.length} remain).`;
      broadcast({ t: 'toast', message: msg }, null, 'ball');
      console.log(`[GameRules] 8-Ball Loss: 8-ball pocketed too early by ${playerId}`);
      endGameLostServer(playerId);
      return true; // Game ended
    }
    
    if (playerOwn === 'stripe' && gameState.stripesSunk.length < 7) {
      const msg = `💔 Loss! Shot 8-ball before clearing all stripes (${7 - gameState.stripesSunk.length} remain).`;
      broadcast({ t: 'toast', message: msg }, null, 'ball');
      console.log(`[GameRules] 8-Ball Loss: 8-ball pocketed too early by ${playerId}`);
      endGameLostServer(playerId);
      return true; // Game ended
    }
    
    // Legal win: all group balls cleared and 8-ball pocketed
    const msg = `🎉 Win! ${players.get(playerId)?.name || 'Player'} cleared their group and pocketed the 8-ball!`;
    broadcast({ t: 'toast', message: msg }, null, 'ball');
    console.log(`[GameRules] 8-Ball Win: Legal 8-ball pocket by ${playerId}`);
    endGameWonServer(playerId);
    return true; // Game ended
  }
  
  return false; // Game didn't end
}

function switchTurnServer() {
  if (gameState.players.length < 2) return;
  const currentIdx = gameState.players.findIndex(p => p.id === gameState.currentPlayer);
  const nextIdx = (currentIdx + 1) % gameState.players.length;
  gameState.currentPlayer = gameState.players[nextIdx].id;
  gameState.lastShotPocketed = false;
  
  // Clear shooter info from all balls so next player gets proper credit
  for (const b of balls) {
    b.lastShooterName = null;
    b.lastShooterId = null;
  }
  
  console.log(`[GameRules] Turn switched to ${gameState.currentPlayer}`);
}

function evaluateBreakShot() {
  const ballsPocketedDuringBreak = gameState.ballsSunk.length > 0;
  
  if (gameState.mode === '9ball') {
    // Official WPA 9-ball break legality check:
    // Legal break requires EITHER:
    // 1. At least one object ball is pocketed, OR
    // 2. At least four object balls are driven to a cushion
    // For now, we use simplified logic: at least 1 pocketed counts as legal
    // TODO: Track balls driven to cushions for complete legality check
    
    gameState.breakLegal = ballsPocketedDuringBreak;
    
    // Update nextRequired to first ball not pocketed
    for (let i = 1; i <= 9; i++) {
      if (!gameState.ballsSunk.includes(i)) {
        gameState.nextRequired = i;
        break;
      }
    }
    console.log(`[GameRules] 9-ball break ended. Legal: ${gameState.breakLegal}. Sunk: ${gameState.ballsSunk}. Next: ${gameState.nextRequired}`);
    
    // After legal break, push-out is available on the first shot after break
    gameState.pushOutAvailable = gameState.breakLegal;
    gameState.shotAfterBreak = false;
    
  } else if (gameState.mode === '8ball') {
    // 8-ball: balls pocketed on break remain pocketed
    // Special case: 8-ball pocketed on break can be spotted or re-rack
    if (gameState.ballsSunk.includes(8)) {
      const msg = `🎱 8-Ball pocketed on break! Breaker may spot it and continue, or request re-rack.`;
      broadcast({ t: 'toast', message: msg }, null, 'ball');
      console.log(`[GameRules] 8-ball break outcome: 8-ball pocketed`);
      // For now, we spot it and breaker continues (standard rule)
      gameState.ballsSunk = gameState.ballsSunk.filter(b => b !== 8);
    }
    
    console.log(`[GameRules] 8-ball break ended. Sunk: ${gameState.ballsSunk}. Table open.`);
  }
  
  // Determine who shoots next
  if (!ballsPocketedDuringBreak) {
    console.log(`[GameRules] No balls pocketed on break - switching turns`);
    switchTurnServer();
  } else {
    const breaker = gameState.players.find(p => p.id === gameState.currentPlayer)?.name || 'Player';
    console.log(`[GameRules] Balls pocketed on break - ${breaker} continues`);
  }
  
  // Clear ball-in-hand after break evaluation
  gameState.ballInHandPlayer = null;
}

function evaluateNineBallShot() {
  const ballsPocketedThisShot = gameState.ballsSunk.length > shotBallsSunkStart;
  const isFirstShotAfterBreak = !gameState.shotAfterBreak && gameState.phase === 'playing';
  
  // Track that a shot was taken after the break
  if (isFirstShotAfterBreak) {
    gameState.shotAfterBreak = true;
    gameState.pushOutAvailable = false; // Push-out window closes after first shot
  }
  
  // Check if first contact was the correct ball
  if (shotFirstContact !== null && shotFirstContact !== gameState.nextRequired) {
    // FOUL! Opponent gets ball in hand
    console.log(`[GameRules] FOUL DETECTED: Hit ball ${shotFirstContact}, required ${gameState.nextRequired}`);
    const currentIdx = gameState.players.findIndex(p => p.id === gameState.currentPlayer);
    const opponent = gameState.players[(currentIdx + 1) % gameState.players.length];
    
    // Record the foul
    const lostRack = recordFoul(gameState.currentPlayer);
    if (lostRack) return; // Three-foul rule ended the game
    
    const toastMsg = `⚠️ Foul! Hit ${shotFirstContact}-ball instead of ${gameState.nextRequired}-ball. ${opponent.name} has ball in hand!`;
    broadcast({ t: 'toast', message: toastMsg }, null, 'ball');
    console.log(`[GameRules] Foul in 9-ball: ${shotShooterName} didn't hit ${gameState.nextRequired}-ball first. ${opponent.name} has ball in hand.`);
    
    switchTurnServer();
    gameState.ballInHandPlayer = gameState.currentPlayer;
    declareNextPlayerFoulWarning(gameState.currentPlayer);
    cuePlacementOwner = gameState.ballInHandPlayer;
    broadcast({ t: 'cuePlacementMode', enabled: true, ownerId: cuePlacementOwner }, null, 'ball');
    return;
  }
  
  // Legal shot was made - reset consecutive foul counter
  resetConsecutiveFouls(gameState.currentPlayer);
  
  // Clear ball in hand if used
  if (gameState.ballInHandPlayer === gameState.currentPlayer && ballsPocketedThisShot) {
    gameState.ballInHandPlayer = null;
  }
  
  // If no ball pocketed, switch turns
  if (!ballsPocketedThisShot) {
    if (gameState.ballInHandPlayer === gameState.currentPlayer) {
      gameState.ballInHandPlayer = null;
    }
    switchTurnServer();
  } else {
    console.log(`[GameRules] 9-ball: Valid shot with pockets - player continues turn`);
  }
}

function evaluateEightBallShot() {
  const ballsPocketedThisShot = gameState.ballsSunk.length > shotBallsSunkStart;
  
  // Validate shot legality (official 8-ball rules)
  const isLegal = validateEightBallShot();
  if (!isLegal) {
    return; // Foul was handled in validateEightBallShot
  }
  
  // Legal shot was made - reset consecutive foul counter (for 3-foul rule)
  if (ballsPocketedThisShot) {
    resetConsecutiveFouls(gameState.currentPlayer);
  }
  
  if (!ballsPocketedThisShot) {
    // No ball pocketed - switch turns
    // In 8-ball, no ball-in-hand on a miss (unlike 9-ball)
    // Ball-in-hand only happens after a scratch
    switchTurnServer();
  } else {
    // Ball pocketed - player continues (turn not switched yet)
    // Ball-in-hand is not used in standard 8-ball during normal play
  }
}

function broadcastShotResults() {
  shotShooterId = null;
  shotShooterName = null;
  
  // Update cue placement mode
  if (gameState.ballInHandPlayer !== null) {
    cuePlacementOwner = gameState.ballInHandPlayer;
    broadcast({ t: 'cuePlacementMode', enabled: true, ownerId: cuePlacementOwner }, null, 'ball');
  } else {
    cuePlacementOwner = null;
    broadcast({ t: 'cuePlacementMode', enabled: false }, null, 'ball');
  }
  
  // Announce whose turn it is
  const currentPlayerName = gameState.players.find(p => p.id === gameState.currentPlayer)?.name || 'Unknown';
  const ballInHandPlayerName = gameState.ballInHandPlayer 
    ? gameState.players.find(p => p.id === gameState.ballInHandPlayer)?.name || 'Unknown'
    : null;
  
  let turnMessage = `🎯 ${currentPlayerName}'s turn`;
  if (ballInHandPlayerName) {
    turnMessage += ` (ball in hand)`;
  }
  broadcast({ t: 'toast', message: turnMessage }, null, 'ball');
  
  // Broadcast shot results
  broadcast({ 
    t: 'shotEvaluated', 
    currentPlayer: gameState.currentPlayer,
    currentPlayerName,
    ballInHandPlayer: gameState.ballInHandPlayer,
    ballInHandPlayerName,
    nextRequired: gameState.nextRequired
  }, null, 'ball');
}

function getGameStateDisplay() {
  if (!gameState || gameState.phase === 'waiting') return 'Waiting for players...';
  
  const currentPlayerInfo = gameState.currentPlayer && gameState.players.find(p => p.id === gameState.currentPlayer)?.name || 'Unknown';
  let info = `${gameState.mode.toUpperCase()}\n${currentPlayerInfo}'s turn\n`;
  
  if (gameState.mode === '9ball') {
    info += `Next: ${gameState.nextRequired}\n`;
    info += `Sunk: ${gameState.ballsSunk.length}`;
  } else if (gameState.mode === '8ball') {
    const ownership = gameState.playerOwnership[gameState.currentPlayer];
    info += `${ownership === 'solid' ? '●' : '◯'} ${ownership || '?'}\n`;
    info += `●: ${gameState.solidsSunk.length}/7\n`;
    info += `◯: ${gameState.stripesSunk.length}/7`;
  }
  
  return info;
}

function resetBallRack() {
  eightBallAssignments = {};
  shotShooterId = null;
  shotShooterName = null;
  shotFirstContact = null;
  shotEvaluated = true;

  if (currentGameMode === '8ball') {
    reset8BallRack();
  } else {
    reset9BallRack();
  }
  cuePlacementOwner = null;
}

function createServerBall(num, i, x, z) {
  const cfg = BALL_CONFIG.find(c => c.num === num);
  return {
    i,
    num: cfg.num,
    color: cfg.color,
    stripe: !!cfg.stripe,
    cue: !!cfg.cue,
    pos: { x, y: BALL_RADIUS, z },
    vel: { x: 0, y: 0, z: 0 },
    awake: false,
    removed: false
  };
}

function reset9BallRack() {
  const D = BALL_RADIUS * Math.sqrt(3) * 1.002; // Tighter, mathematically precise interlocking row spacing
  const R = BALL_RADIUS * 1.002;                // Minimal horizontal clearance for skin-tight racking
  const Z0 = 6.48;

  // Diamond-shaped 9-Ball rack setup
  const cluster = [
    { x: 0, z: -12.4 },               // [0] Cue Ball
    { x: 0, z: Z0 },                  // [1] Row 1 Apex (1-ball)
    { x: -R, z: Z0 + D },             // [2] Row 2 left
    { x: R, z: Z0 + D },              // [3] Row 2 right
    { x: -R * 2, z: Z0 + D * 2 },     // [4] Row 3 left
    { x: 0, z: Z0 + D * 2 },          // [5] Row 3 Center (9-ball!)
    { x: R * 2, z: Z0 + D * 2 },      // [6] Row 3 right
    { x: -R, z: Z0 + D * 3 },         // [7] Row 4 left
    { x: R, z: Z0 + D * 3 },          // [8] Row 4 right
    { x: 0, z: Z0 + D * 4 }           // [9] Row 5 bottom tail
  ];

  // Number map maps array index -> physical ball number
  // Index 5 is Row 3 Center. That must be the 9-ball.
  const nums = [0, 1, 2, 3, 4, 9, 5, 6, 7, 8];
  balls = nums.map((num, i) => createServerBall(num, i, cluster[i].x, cluster[i].z));
}

function reset8BallRack() {
  const spacingX = BALL_RADIUS * 2.004;
  const spacingZ = BALL_RADIUS * Math.sqrt(3) * 1.002;
  const apexZ = 6.48;
  const rows = [];

  for (let row = 0; row < 5; row++) {
    for (let col = 0; col <= row; col++) {
      rows.push({
        x: (col - row / 2) * spacingX,
        z: apexZ + row * spacingZ
      });
    }
  }

  const rackNumbers = [1, 9, 2, 10, 8, 3, 11, 4, 12, 5, 13, 6, 14, 7, 15];
  balls = [
    createServerBall(0, 0, 0, -12.4),
    ...rows.map((position, i) => createServerBall(rackNumbers[i], i + 1, position.x, position.z))
  ];
}
resetBallRack();

function serializeBalls() {
  return balls.map(b => ({
    i: b.i,
    pos: b.pos,
    vel: b.vel,
    removed: b.removed
  }));
}

const ANNEX = { minX: -ROOM.halfW - 3.4, minZ: ROOM.halfD - 3.4, maxZ: ROOM.halfD };

let musicUrl = null;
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

  // 3 Large Red Player Select mushrooms for Team 1 (z = -11.0)
  for (let i = 0; i < 3; i++) {
    kuubBlocks.push({ id: 100 + i, type: 'select', team: 1, x: (i - 1) * 3.0, y: 1.0, z: -11.0, removed: false });
  }
  // 3 Large Yellow Player Select mushrooms for Team 2 (z = 11.0)
  for (let i = 0; i < 3; i++) {
    kuubBlocks.push({ id: 103 + i, type: 'select', team: 2, x: (i - 1) * 3.0, y: 1.0, z: 11.0, removed: false });
  }

  kuubSticks = [];
  for (const p of players.values()) {
    p.sticksLeft = 0;
    p.level = 0;
  }
}
resetKuubs();

let activeMatchQueue = [];

function startActiveMatch() {
  contestState = 'active';
  contestWinner = null;
  kuubBlocks = [];
  // Team 1 baseline (Red, team 1, z = -11.0)
  for (let i = 0; i < 5; i++) {
    kuubBlocks.push({ id: i, type: 'mushroom', team: 1, x: (i - 2) * 3.0, y: 0.455, z: -11.0, fallen: false, isFieldKubb: false, removed: false, heldBy: null, inAir: false, vx: 0, vy: 0, vz: 0 });
  }
  // Team 2 baseline (Yellow, team 2, z = 11.0)
  for (let i = 0; i < 5; i++) {
    kuubBlocks.push({ id: i + 5, type: 'mushroom', team: 2, x: (i - 2) * 3.0, y: 0.455, z: 11.0, fallen: false, isFieldKubb: false, removed: false, heldBy: null, inAir: false, vx: 0, vy: 0, vz: 0 });
  }
  // King (z = 0)
  kuubBlocks.push({ id: 10, type: 'king', team: 0, x: 0, y: 0.5, z: 0, fallen: false, isFieldKubb: false, removed: false, heldBy: null, inAir: false, vx: 0, vy: 0, vz: 0 });

  // Include ALL players currently in the Kuub room!
  const kuubPlayers = [...players.values()].filter(p => p.room === 'kuub');

  // Fill any empty slotOwners with players in the room who haven't claimed one yet
  const unassigned = kuubPlayers.filter(p => !slotOwners.includes(p.id));
  for (let i = 0; i < 6; i++) {
    if (slotOwners[i] === null && unassigned.length > 0) {
      slotOwners[i] = unassigned.shift().id;
    }
  }

  const team1 = [];
  const team2 = [];

  kuubPlayers.forEach((p) => {
    const sIdx = slotOwners.indexOf(p.id);
    if (sIdx >= 0 && sIdx < 3) team1.push(p.id);
    else if (sIdx >= 3) team2.push(p.id);
    else {
      if (team1.length <= team2.length) team1.push(p.id);
      else team2.push(p.id);
    }
  });

  if (team1.length === 0 && team2.length > 0) team1.push(team2[0]);
  if (team2.length === 0 && team1.length > 0) team2.push(team1[0]);

  activeMatchQueue = [];
  const maxLen = Math.max(team1.length, team2.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < team1.length) activeMatchQueue.push({ id: team1[i], team: 1 });
    if (i < team2.length) activeMatchQueue.push({ id: team2[i], team: 2 });
  }

  currentTurnIdx = 0;
  setupNextTurn();
  broadcastKuubState();
  broadcastContestStatus();
}

function setupNextTurn() {
  const kuubPlayers = [...players.values()].filter(p => p.room === 'kuub');
  if (kuubPlayers.length === 0 || activeMatchQueue.length === 0) {
    activeThrowerId = null;
    return;
  }

  let attempts = 0;
  while (attempts < activeMatchQueue.length) {
    const entry = activeMatchQueue[currentTurnIdx % activeMatchQueue.length];
    const p = players.get(entry.id);
    if (p && p.room === 'kuub') {
      activeThrowerId = p.id;
      activeThrowerTeam = entry.team;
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
    currentTurnIdx = (currentTurnIdx + 1) % activeMatchQueue.length;
    attempts++;
  }
}

function advanceTurn() {
  if (activeMatchQueue.length > 0) {
    currentTurnIdx = (currentTurnIdx + 1) % activeMatchQueue.length;
  }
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
const CUSHION_RESTITUTION = 0.84;
const CUSHION_TANGENTIAL_RETENTION = 0.965;
const AIR_FRICTION = 0.998;
const ROLLING_DECELERATION = 1.2;
const PHYSICS_SUBSTEPS = 3;
const DT = 1 / 30 / PHYSICS_SUBSTEPS;

function isInPocketOpening(b, axis) {
  return POCKETS.some(p => {
    const radius = p.corner ? CUSHION.cornerPocketOpeningRadius : CUSHION.pocketOpeningRadius;
    if (axis === 'x') {
      if (!p.corner && p.x === 0) return false;
      return Math.abs(b.pos.z - p.z) < radius;
    }
    return p.corner && Math.abs(b.pos.x - p.x) < radius;
  });
}

function resolveCushionCollision(b, events) {
  const limX = CUSHION.innerHalfW - BALL_RADIUS;
  const limZ = CUSHION.innerHalfD - BALL_RADIUS;
  let impact = 0;

  if (!isInPocketOpening(b, 'x')) {
    if (b.pos.x > limX) {
      b.pos.x = limX;
      impact = Math.max(impact, Math.abs(b.vel.x));
      b.vel.x = -Math.abs(b.vel.x) * CUSHION_RESTITUTION;
      b.vel.z *= CUSHION_TANGENTIAL_RETENTION;
    } else if (b.pos.x < -limX) {
      b.pos.x = -limX;
      impact = Math.max(impact, Math.abs(b.vel.x));
      b.vel.x = Math.abs(b.vel.x) * CUSHION_RESTITUTION;
      b.vel.z *= CUSHION_TANGENTIAL_RETENTION;
    }
  } else if (b.pos.x > CUSHION.outerHalfW) {
    b.pos.x = CUSHION.outerHalfW;
    impact = Math.max(impact, Math.abs(b.vel.x));
    b.vel.x = -Math.abs(b.vel.x) * CUSHION_RESTITUTION;
  } else if (b.pos.x < -CUSHION.outerHalfW) {
    b.pos.x = -CUSHION.outerHalfW;
    impact = Math.max(impact, Math.abs(b.vel.x));
    b.vel.x = Math.abs(b.vel.x) * CUSHION_RESTITUTION;
  }

  if (!isInPocketOpening(b, 'z')) {
    if (b.pos.z > limZ) {
      b.pos.z = limZ;
      impact = Math.max(impact, Math.abs(b.vel.z));
      b.vel.z = -Math.abs(b.vel.z) * CUSHION_RESTITUTION;
      b.vel.x *= CUSHION_TANGENTIAL_RETENTION;
    } else if (b.pos.z < -limZ) {
      b.pos.z = -limZ;
      impact = Math.max(impact, Math.abs(b.vel.z));
      b.vel.z = Math.abs(b.vel.z) * CUSHION_RESTITUTION;
      b.vel.x *= CUSHION_TANGENTIAL_RETENTION;
    }
  } else if (b.pos.z > CUSHION.outerHalfD) {
    b.pos.z = CUSHION.outerHalfD;
    impact = Math.max(impact, Math.abs(b.vel.z));
    b.vel.z = -Math.abs(b.vel.z) * CUSHION_RESTITUTION;
  } else if (b.pos.z < -CUSHION.outerHalfD) {
    b.pos.z = -CUSHION.outerHalfD;
    impact = Math.max(impact, Math.abs(b.vel.z));
    b.vel.z = Math.abs(b.vel.z) * CUSHION_RESTITUTION;
  }

  if (impact > 2.0) {
    events.push({ i: b.i, x: b.pos.x, y: b.pos.y, z: b.pos.z, s: impact });
  }
}

function stepBall(b, events) {
  if (b.removed) return;

  b.pos.x += b.vel.x * DT;
  b.pos.z += b.vel.z * DT;
  b.pos.y = BALL_RADIUS; // Grounded on felt pool table floor
  b.vel.y = 0;

  const speed = Math.hypot(b.vel.x, b.vel.z);
  if (speed > 0) {
    const reducedSpeed = Math.max(0, speed - ROLLING_DECELERATION * DT);
    const speedScale = reducedSpeed / speed;
    b.vel.x *= speedScale;
    b.vel.z *= speedScale;
  }

  if (b.spinY && Math.abs(b.spinY) > 0.05) {
    const speed = Math.hypot(b.vel.x, b.vel.z);
    if (speed > 0.5) {
      const perpX = -b.vel.z / speed;
      const perpZ = b.vel.x / speed;
      b.vel.x += perpX * b.spinY * DT * 1.8;
      b.vel.z += perpZ * b.spinY * DT * 1.8;
      b.spinY *= 0.96;
    }
  }

  // Pocket check & gravitational suction towards pocket center
  for (const p of POCKETS) {
    const dx = p.x - b.pos.x;
    const dz = p.z - b.pos.z;
    const d2 = dx * dx + dz * dz;
    const suctionRadius = p.corner ? 1.65 : 1.35;
    const captureRadius = p.corner ? 1.15 : 0.95;

    // Gentle suction pull near pockets
    if (d2 < suctionRadius * suctionRadius && d2 > 0.01) {
      const d = Math.sqrt(d2);
      const suction = Math.min(6.5, 2.5 + (suctionRadius - d) * 4);
      b.vel.x += (dx / d) * suction * DT;
      b.vel.z += (dz / d) * suction * DT;
    }

    if (d2 < captureRadius * captureRadius && !b.removed) {
      b.removed = true;
      b.awake = false;
      b.vel.x = b.vel.y = b.vel.z = 0;
      b.pos.y = -10; // sink it
      events.push({ i: b.i, x: b.pos.x, y: 0.1, z: b.pos.z, s: 5, pocket: true, num: b.num });

      const shooter = shotShooterName || b.lastShooterName || 'A player';

      if (b.num === 0) {
        broadcast({ t: 'toast', message: `⚠️ ${shooter} Scratched! Cue Ball pocketed!` }, null, 'ball');
        
        // Scratch is a foul - give opponent ball-in-hand
        const currentIdx = gameState.players.findIndex(p => p.id === gameState.currentPlayer);
        const opponentIdx = (currentIdx + 1) % gameState.players.length;
        const opponent = gameState.players[opponentIdx];
        
        setTimeout(() => {
          if (!balls.includes(b) || b.num !== 0) return;
          b.pos.x = 0;
          b.pos.z = -12.4;
          b.pos.y = BALL_RADIUS;
          b.vel.x = b.vel.y = b.vel.z = 0;
          b.removed = false;
          b.awake = false;
          
          // Clear shooter info from all balls
          for (const ball of balls) {
            ball.lastShooterName = null;
            ball.lastShooterId = null;
          }
          
          // Switch turn to opponent with ball-in-hand
          switchTurnServer();
          
          // Now give them ball-in-hand AFTER turn switch so they're the current player
          gameState.ballInHandPlayer = gameState.currentPlayer;
          cuePlacementOwner = gameState.ballInHandPlayer;
          broadcast({ t: 'cuePlacementMode', enabled: true, ownerId: cuePlacementOwner }, null, 'ball');
          broadcast({ t: 'balls', b: [{ i: b.i, pos: b.pos, vel: b.vel, removed: b.removed }] }, null, 'ball');
        }, 1500);
      } else {
        // Track ball sinking for game rules
        // Use shotShooterId to determine who sunk this ball (don't rely on b.lastShooterId which may have been cleared)
        if (shotShooterId) {
          console.log(`[Debug POCKET] Ball ${b.num} sunk by shooter=${shotShooterId}, current=${gameState.currentPlayer}`);
          handleBallSunkServer(b.num, shotShooterId);
        } else {
          console.log(`[Debug POCKET] Ball ${b.num} sunk but shotShooterId is null!`);
        }
        broadcast({ t: 'toast', message: `🎱 ${shooter} pocketed the ${b.num}-ball!` }, null, 'ball');
      }
      return;
    }
  }

  resolveCushionCollision(b, events);

  const speed2 = b.vel.x ** 2 + b.vel.z ** 2;
  if (speed2 < 0.0004) {
    b.vel.x = b.vel.y = b.vel.z = 0;
    b.awake = false;
  }
}

function collideBalls(a, b, events) {
  if (a.removed || b.removed) return false;

  const R2 = BALL_RADIUS * 2.0;
  const rx = b.pos.x - a.pos.x;
  const rz = b.pos.z - a.pos.z;
  const dist2 = rx * rx + rz * rz;

  const touchThreshold = R2 + 0.001;
  if (dist2 >= touchThreshold * touchThreshold) return false;

  const d = Math.sqrt(dist2);
  const nx = d > 0.00001 ? rx / d : 1;
  const nz = d > 0.00001 ? rz / d : 0;
  const tx = -nz, tz = nx;

  const separation = d < R2;
  if (separation) {
    const overlap = (R2 - d) * 0.5 + 0.0001;
    a.pos.x -= nx * overlap; a.pos.z -= nz * overlap;
    b.pos.x += nx * overlap; b.pos.z += nz * overlap;
  }

  // Relative velocity components along normal & tangent
  const relVx = a.vel.x - b.vel.x;
  const relVz = a.vel.z - b.vel.z;
  const vn = relVx * nx + relVz * nz;
  const vt = relVx * tx + relVz * tz;

  if (vn > 0.002) {
    if (a.num === 0 && shotFirstContact === null && !b.removed) shotFirstContact = b.num;
    if (b.num === 0 && shotFirstContact === null && !a.removed) shotFirstContact = a.num;

    if (a.lastShooterName && !b.lastShooterName) b.lastShooterName = a.lastShooterName;
    if (b.lastShooterName && !a.lastShooterName) a.lastShooterName = b.lastShooterName;
    if (a.lastShooterId != null && b.lastShooterId == null) b.lastShooterId = a.lastShooterId;
    if (b.lastShooterId != null && a.lastShooterId == null) a.lastShooterId = b.lastShooterId;

    const e = 0.965;
    const Jn = vn * (1 + e) * 0.5;

    // Phenolic surface friction (cut-shot throw across entire hemisphere width!)
    const mu = 0.08;
    const Jt = Math.max(-mu * Jn, Math.min(mu * Jn, vt * 0.25));

    // Instant angled trajectory velocity reconstruction
    a.vel.x -= (Jn * nx + Jt * tx);
    a.vel.z -= (Jn * nz + Jt * tz);
    b.vel.x += (Jn * nx + Jt * tx);
    b.vel.z += (Jn * nz + Jt * tz);

    if (Jn > 0.4 && events.length < 8) {
      events.push({ i: a.i !== undefined ? a.i : b.i, x: (a.pos.x + b.pos.x) / 2, y: BALL_RADIUS, z: (a.pos.z + b.pos.z) / 2, s: Jn });
    }
  }

  if (vn > 0.002 || separation) {
    a.awake = true;
    b.awake = true;
  }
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

  for (let substep = 0; substep < PHYSICS_SUBSTEPS; substep++) {
    for (const b of balls) {
      if (!b.awake) continue;
      stepBall(b, events);
      moved.add(b);
    }
    for (let i = 0; i < balls.length; i++) {
      for (let j = i + 1; j < balls.length; j++) {
        if (!balls[i].awake && !balls[j].awake) continue;
        if (collideBalls(balls[i], balls[j], events)) {
          moved.add(balls[i]);
          moved.add(balls[j]);
        }
      }
    }
    for (const b of moved) {
      if (b.awake && !b.removed) resolveCushionCollision(b, events);
    }
  }

  for (const p of players.values()) {

    // player grabs the frog hat by walking over it (ground level only!)
    if (!frog.wearer && frog.y < 1.6 && (!p.pos.y || p.pos.y <= 0.8)) {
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
    broadcast({ t: 'balls', b: [...moved].map(b => ({ i: b.i, pos: b.pos, vel: b.vel, removed: b.removed })) }, null, 'ball');
  }
  if (events.length) broadcast({ t: 'bounce', e: events.slice(0, 10) });

  // Evaluate 9-Ball & 8-Ball Shot Rules on Ball Stop
  const allStopped = balls.every(b => (b.vel.x ** 2 + b.vel.z ** 2) < 0.0004);
  if (allStopped && !shotEvaluated && shotShooterId !== null) {
    shotEvaluated = true;
    console.log(`[Debug] SHOT EVALUATION STARTED: phase=${shotPhaseStart}, mode=${gameState.mode}`);
    
    // Evaluate shot based on game mode and phase
    if (shotPhaseStart === 'playing') {
      if (gameState.mode === '9ball') {
        evaluateNineBallShot();
      } else if (gameState.mode === '8ball') {
        evaluateEightBallShot();
      }
    }
    
    // Broadcast shot results to all players
    broadcastShotResults();
  }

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

  // player bumps (ground level only, skip hovering players!)
  const ps = [...players.values()];
  const now = Date.now();
  for (let i = 0; i < ps.length; i++) {
    for (let j = i + 1; j < ps.length; j++) {
      const a = ps[i], c = ps[j];
      if ((a.pos.y && a.pos.y > 0.8) || (c.pos.y && c.pos.y > 0.8)) continue; // No floor collisions while hovering!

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
}, 1000 / 30);

function sanitizeAvatarImg(img) {
  return typeof img === 'string' && img.length <= 250000 &&
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(img) ? img : null;
}

const pingInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

wss.on('close', () => {
  clearInterval(pingInterval);
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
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
      if (players.size === 0 && ['9ball', '8ball'].includes(msg.gameMode) && currentGameMode !== msg.gameMode) {
        currentGameMode = msg.gameMode;
        resetBallRack();
      }
      const player = {
        id, name, color, ws,
        room: roomName,
        team: 0,
        sticksLeft: 6,
        level: 0,
        hat: msg.hat || null,
        pos: { x: Math.cos(angle) * 4, y: 0, z: Math.sin(angle) * 4 },
        ry: 0,
        velX: 0,
        velZ: 0,
        lastDash: 0,
        avatar: sanitizeAvatarImg(msg.avatar),
      };
      players.set(id, player);
      
      // Initialize game state for ball room (only if game hasn't started)
      if (roomName === 'ball' && gameState.phase === 'waiting') {
        const ballRoomPlayers = [...players.values()].filter(p => p.room === 'ball').map(p => p.id);
        resetGameState(currentGameMode, ballRoomPlayers);
      }
      
      send(ws, {
        t: 'init',
        id, color,
        pos: player.pos,
        roomName: roomName,
        players: [...players.values()]
          .filter(p => p.id !== id && p.room === roomName)
          .map(p => ({ id: p.id, name: p.name, color: p.color, hat: p.hat, pos: p.pos, ry: p.ry, avatar: p.avatar })),
        strokes,
        music: musicUrl ? { url: musicUrl, elapsed: (Date.now() - musicStart) / 1000 } : null,
        room: ROOM,
        frog: frog,
        gameMode: currentGameMode,
        balls: roomName === 'ball' ? serializeBalls() : undefined,
        cuePlacementMode: cuePlacementOwner !== null,
        cuePlacementOwner,
        kuubBlocks: roomName === 'kuub' ? kuubBlocks : undefined,
      });
      broadcast({ t: 'playerJoined', id, name, color, hat: player.hat, pos: player.pos, ry: player.ry, avatar: player.avatar, room: roomName }, id, roomName);
      
      // Announce player joined to all players in the room
      if (roomName === 'ball' && gameState.phase !== 'waiting') {
        // Game is in progress, announce new player
        broadcast({ t: 'toast', message: `👋 ${name} joined the game!` }, null, roomName);
      } else if (roomName === 'ball') {
        // Game hasn't started, just announce they joined
        broadcast({ t: 'toast', message: `👋 ${name} joined!` }, null, roomName);
      }
      return;
    }

    const p = players.get(id);
    if (!p) return;

    switch (msg.t) {
      case 'move': {
        if (msg.pos && typeof msg.pos.x === 'number') {
          const z = Math.max(-ROOM.halfD, Math.min(ROOM.halfD, msg.pos.z));
          const minX = z >= ANNEX.minZ && z <= ANNEX.maxZ ? ANNEX.minX : -ROOM.halfW;

          p.pos = {
            x: Math.max(minX, Math.min(ROOM.halfW, msg.pos.x)),
            y: Math.max(0, Math.min(ROOM.height, msg.pos.y)),
            z,
          };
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
      case 'clearBoard': {
        strokes.length = 0;
        try {
          fs.ftruncateSync(paintFd, 0);
        } catch (error) {
          console.error('Could not truncate paint file:', error.message);
        }
        broadcast({ t: 'clearBoard' }, null, p.room);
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
          gameMode: currentGameMode,
          balls: targetRoom === 'ball' ? serializeBalls() : undefined,
          cuePlacementMode: cuePlacementOwner !== null,
          cuePlacementOwner,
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
        startActiveMatch();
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
        resetBallRack();
        broadcast({ t: 'gameMode', mode: currentGameMode, balls: serializeBalls() }, null, 'ball');
        broadcast({ t: 'toast', message: `🎱 ${currentGameMode === '8ball' ? '8-Ball' : '9-Ball'} Rack Reset!` }, null, 'ball');
        break;
      }
      case 'setGameMode': {
        if (p.room !== 'ball' || !['9ball', '8ball'].includes(msg.mode)) break;
        currentGameMode = msg.mode;
        resetBallRack();
        broadcast({ t: 'gameMode', mode: currentGameMode, balls: serializeBalls() }, null, 'ball');
        broadcast({ t: 'toast', message: `🎱 ${currentGameMode === '8ball' ? '8-Ball' : '9-Ball'} selected` }, null, 'ball');
        break;
      }
      case 'placeCue':
      case 'repositionCue': {
        if (p.room !== 'ball') break;
        const cueBall = balls.find(b => b.num === 0 && !b.removed);
        if (!cueBall) break;
        const x = Number(msg.pos?.x ?? msg.x);
        const z = Number(msg.pos?.z ?? msg.z);
        if (!Number.isFinite(x) || !Number.isFinite(z)) break;
        const previousX = cueBall.pos.x;
        const previousZ = cueBall.pos.z;
        cueBall.pos.x = Math.max(-8.625, Math.min(8.625, x));
        cueBall.pos.z = Math.max(-14.625, Math.min(14.625, z));
        const overlapsBall = balls.some(other => {
          if (other === cueBall || other.removed) return false;
          const dx = other.pos.x - cueBall.pos.x;
          const dz = other.pos.z - cueBall.pos.z;
          return dx * dx + dz * dz < (BALL_RADIUS * 2.05) ** 2;
        });
        const overlapsPocket = POCKETS.some(pocket => {
          const dx = pocket.x - cueBall.pos.x;
          const dz = pocket.z - cueBall.pos.z;
          const clearanceRadius = pocket.corner ? 1.35 : 1.1;
          return dx * dx + dz * dz < clearanceRadius ** 2;
        });
        if (overlapsBall || overlapsPocket) {
          cueBall.pos.x = previousX;
          cueBall.pos.z = previousZ;
          send(ws, { t: 'toast', message: '⚠️ Choose an open spot on the table' });
          send(ws, { t: 'balls', b: [{ i: cueBall.i, pos: cueBall.pos, vel: cueBall.vel, removed: false }] });
          break;
        }
        cueBall.pos.y = BALL_RADIUS;
        cueBall.vel.x = cueBall.vel.y = cueBall.vel.z = 0;
        cueBall.awake = false;
        if (msg.t === 'placeCue') {
          cuePlacementOwner = null;
          broadcast({ t: 'cuePlacementMode', enabled: false }, null, 'ball');
        }
        broadcast({ t: 'balls', b: [{ i: cueBall.i, pos: cueBall.pos, vel: cueBall.vel, removed: false }] }, null, 'ball');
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
        const cueBall = balls.find(b => b.num === 0 && !b.removed);
        if (cueBall) {
          const parsedTargetX = Number(msg.target?.x);
          const parsedTargetZ = Number(msg.target?.z);
          const targetX = Number.isFinite(parsedTargetX) ? parsedTargetX : 0;
          const targetZ = Number.isFinite(parsedTargetZ) ? parsedTargetZ : -2.0;
          const dx = targetX - cueBall.pos.x;
          const dz = targetZ - cueBall.pos.z;
          const dist = Math.hypot(dx, dz) || 1;
          const requestedSpeed = Number(msg.speed);
          const speed = Number.isFinite(requestedSpeed)
            ? Math.max(10, Math.min(50, requestedSpeed))
            : 35;

          if (Math.hypot(cueBall.vel.x, cueBall.vel.z) > 0.15) {
            send(ws, { t: 'toast', message: '⚠️ Wait for the cue ball to stop' });
            break;
          }

          cuePlacementOwner = null;
          broadcast({ t: 'cuePlacementMode', enabled: false }, null, 'ball');
          cueBall.vel.x = (dx / dist) * speed;
          cueBall.vel.z = (dz / dist) * speed;
          cueBall.lastShooterName = p.name; // Track shooter name!
          cueBall.lastShooterId = p.id;
          cuePlacementOwner = null;
          cueBall.awake = true;

          shotShooterId = p.id;
          shotShooterName = p.name;
          shotFirstContact = null;
          shotEvaluated = false;
          shotBallsSunkStart = gameState.ballsSunk.length;
          shotPhaseStart = gameState.phase;
          
          // Transition from break to playing phase
          if (gameState.phase === 'break') {
            evaluateBreakShot();
            gameState.phase = 'playing';
            shotEvaluated = true;
          }

          broadcast({ t: 'balls', b: [{ i: cueBall.i, pos: cueBall.pos, vel: cueBall.vel }] }, null, 'ball');
        }
        break;
      }

      case 'cueHitBall': {
        if (p.room !== 'ball') break;
        
        // Validate ball number
        const ballNum = Number(msg.ballNum) | 0;
        if (ballNum < 0 || ballNum > 15 || !BALL_BY_NUM[ballNum]) {
          console.warn(`[Security] Player ${p.id} sent invalid ballNum: ${msg.ballNum}`);
          break;
        }
        
        const targetBall = balls.find(b => b.num === ballNum && !b.removed);
        if (targetBall) {
          const speed = Math.max(14, Math.min(50, Number(msg.speed) || 20.0)) * 1.15;
          const hx = Number(msg.hx) || 0;
          const hz = Number(msg.hz) || -1;
          targetBall.vel.x = hx * speed;
          targetBall.vel.z = hz * speed;
          targetBall.awake = true;

          // Advance position immediately so network broadcast doesn't snap client back to static spot!
          targetBall.pos.x += targetBall.vel.x * (1 / 30) * 2;
          targetBall.pos.z += targetBall.vel.z * (1 / 30) * 2;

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
      case 'equipHat': {
        p.hat = msg.hat || null;
        broadcast({ t: 'hatEquipped', id: p.id, hat: p.hat }, null, p.room);
        break;
      }
      case 'chat': {
        // Broadcast incoming chat message to everyone in the room (or privately)
        const chatMsg = String(msg.message || '').slice(0, 100);
        if (chatMsg) {
          const payload = { t: 'chat', id, name: p.name, message: chatMsg };
          if (msg.targetId) {
            // Private message
            const targetPlayer = players.get(msg.targetId);
            if (targetPlayer && targetPlayer.ws) {
              payload.private = true;
              send(targetPlayer.ws, payload);
              send(ws, payload); // send back to self to see it
            }
          } else {
            // Public message to the whole room
            broadcast(payload, null, p.room);
          }
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    if (frog.wearer === id) {
      resetFrog();
      broadcast({ t: 'frog', wearer: null, x: frog.x, z: frog.z });
    }
    
    // Check if player was in ball room before deleting
    const player = players.get(id);
    const wasInBallRoom = player && player.room === 'ball';
    
    if (players.delete(id)) {
      broadcast({ t: 'playerLeft', id });
      
      // If player was in ball room, reset game state
      if (wasInBallRoom) {
        const ballRoomPlayers = [...players.values()].filter(p => p.room === 'ball').map(p => p.id);
        console.log(`[GameRules] Player left ball room. Remaining players: ${ballRoomPlayers.length}`);
        resetGameState(currentGameMode, ballRoomPlayers);
        
        // Broadcast reset to all players in ball room
        if (ballRoomPlayers.length > 0) {
          broadcast({ t: 'gameReset', phase: 'waiting', players: ballRoomPlayers }, null, 'ball');
        }
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`Neon room running at http://localhost:${server.address().port}`);
});
