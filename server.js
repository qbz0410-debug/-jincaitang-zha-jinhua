const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: false }, pingTimeout: 20000, pingInterval: 25000 });
const PORT = process.env.PORT || 3000;
const rooms = new Map();
const MAX_PLAYERS = 10;
const ANTE = 10;
const TURN_MS = 45000;

app.use(express.static('public'));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

function newRoom(code) {
  return { code, players: [], hostToken: null, status: 'lobby', round: 0, pot: 0, currentBet: 0, turnIndex: 0, turnDeadline: null, timer: null, message: '房间已创建，邀请朋友加入。' };
}
function getRoom(code) { return rooms.get(String(code || '').toUpperCase()); }
function getPlayer(room, token) { return room?.players.find(p => p.token === token); }
function activePlayers(room) { return room.players.filter(p => !p.folded && p.chips >= 0); }
function currentPlayer(room) {
  if (!room.players.length) return null;
  for (let n = 0; n < room.players.length; n++) {
    const i = (room.turnIndex + n) % room.players.length;
    const p = room.players[i];
    if (p && !p.folded && p.chips > 0) { room.turnIndex = i; return p; }
  }
  return null;
}
function cardName(card) {
  const ranks = { 14: 'A', 13: 'K', 12: 'Q', 11: 'J' };
  return `${ranks[card.rank] || card.rank}${card.suit}`;
}
function publicState(room) {
  return {
    code: room.code, status: room.status, round: room.round, pot: room.pot, currentBet: room.currentBet,
    turnToken: currentPlayer(room)?.token || null, turnDeadline: room.turnDeadline,
    hostToken: room.hostToken, message: room.message,
    players: room.players.map((p, index) => ({ token: p.token, name: p.name, chips: p.chips, folded: p.folded, seen: p.seen,
      connected: p.connected, isDealer: index === ((room.round - 1 + room.players.length) % Math.max(1, room.players.length)),
      bet: p.roundBet, hand: room.status === 'showdown' ? p.hand?.map(cardName) : undefined }))
  };
}
function broadcast(room) {
  const state = publicState(room);
  io.to(room.code).emit('state', state);
  for (const p of room.players) {
    if (p.socketId) io.to(p.socketId).emit('private', { hand: (p.seen || room.status === 'showdown') ? (p.hand?.map(cardName) || []) : [] });
  }
}
function stopTimer(room) { if (room.timer) clearTimeout(room.timer); room.timer = null; }
function rotateTurn(room) {
  if (room.status !== 'playing') return;
  room.turnIndex = (room.turnIndex + 1) % room.players.length;
  const next = currentPlayer(room);
  if (!next) return finishByFold(room);
  room.turnDeadline = Date.now() + TURN_MS;
  stopTimer(room);
  room.timer = setTimeout(() => {
    const p = currentPlayer(room);
    if (room.status === 'playing' && p) {
      p.folded = true;
      room.message = `${p.name} 超时弃牌。`;
      settleIfDone(room);
    }
  }, TURN_MS);
}
function finishByFold(room) {
  stopTimer(room);
  room.status = 'showdown'; room.turnDeadline = null;
  const winner = activePlayers(room)[0];
  if (winner) { winner.chips += room.pot; room.message = `${winner.name} 获胜，收取底池 ${room.pot} 筹码。`; }
  else room.message = '本局结束。';
  room.pot = 0;
  broadcast(room);
}
function settleIfDone(room) {
  const active = activePlayers(room);
  if (active.length <= 1) return finishByFold(room);
  if (room.players.filter(p => !p.folded && p.chips > 0).length <= 1) {
    const winner = active.find(p => p.chips > 0) || active[0];
    stopTimer(room); room.status = 'showdown'; room.turnDeadline = null;
    if (winner) { winner.chips += room.pot; room.message = `${winner.name} 获胜，收取底池 ${room.pot} 筹码。`; }
    room.pot = 0; broadcast(room); return;
  }
  rotateTurn(room); broadcast(room);
}
function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [deck[i], deck[j]] = [deck[j], deck[i]]; }
  return deck;
}
function startRound(room) {
  const eligible = room.players.filter(p => p.connected && p.chips >= ANTE);
  if (eligible.length < 2) { room.message = '至少需要两位有筹码的在线玩家才能开局。'; broadcast(room); return; }
  stopTimer(room); room.round++; room.status = 'playing'; room.pot = 0; room.currentBet = 0;
  room.players.forEach(p => { p.folded = true; p.seen = false; p.hand = null; p.roundBet = 0; });
  const deck = shuffle(Array.from({ length: 52 }, (_, i) => ({ rank: Math.floor(i / 4) + 2, suit: ['♣', '♦', '♥', '♠'][i % 4] })));
  for (const p of eligible) { p.folded = false; p.hand = deck.splice(0, 3); p.chips -= ANTE; p.roundBet = ANTE; room.pot += ANTE; }
  room.turnIndex = room.players.findIndex(p => p.token === room.hostToken);
  currentPlayer(room); room.message = `第 ${room.round} 局开始，每人已下底注 ${ANTE}。`;
  room.turnDeadline = Date.now() + TURN_MS;
  room.timer = setTimeout(() => { const p = currentPlayer(room); if (room.status === 'playing' && p) { p.folded = true; room.message = `${p.name} 超时弃牌。`; settleIfDone(room); } }, TURN_MS);
  broadcast(room);
}
function rankHand(cards) {
  const vals = cards.map(c => c.rank).sort((a,b)=>a-b);
  const sameSuit = cards.every(c => c.suit === cards[0].suit);
  const counts = new Map(); vals.forEach(v => counts.set(v, (counts.get(v) || 0) + 1));
  let straightHigh = vals[2];
  if (vals[0] === 2 && vals[1] === 3 && vals[2] === 14) straightHigh = 3;
  const straight = vals[1] === vals[0] + 1 && vals[2] === vals[1] + 1 || vals.join(',') === '2,3,14';
  let category, tie;
  if (sameSuit && straight) { category = 5; tie = [straightHigh]; }
  else if (counts.size === 1) { category = 4; tie = [vals[0]]; }
  else if (straight) { category = 3; tie = [straightHigh]; }
  else if (sameSuit) { category = 2; tie = vals.slice().reverse(); }
  else if (counts.size === 2) { const pair = [...counts].find(([,n])=>n===2)[0]; category = 1; tie = [pair, vals.find(v=>v!==pair)]; }
  else { category = 0; tie = vals.slice().reverse(); }
  return [category, ...tie];
}
function compareHands(a, b) {
  const aa = rankHand(a), bb = rankHand(b);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) if ((aa[i] || 0) !== (bb[i] || 0)) return aa[i] > bb[i] ? 1 : -1;
  return 0;
}
function handLabel(cards) {
  const r = rankHand(cards)[0]; return ['单张', '对子', '金花', '顺子', '豹子', '顺金'][r] || '牌型';
}
function playerFor(socket, payload) {
  const room = getRoom(payload?.code);
  const token = String(payload?.token || '');
  const player = getPlayer(room, token);
  if (!room || !player || player.socketId !== socket.id) return null;
  return { room, player };
}

io.on('connection', socket => {
  socket.on('createRoom', ({ name }, done = () => {}) => {
    const token = crypto.randomUUID();
    let code;
    do { code = crypto.randomBytes(2).toString('hex').toUpperCase(); } while (rooms.has(code));
    const room = newRoom(code);
    const player = { token, socketId: socket.id, name: String(name || '玩家').trim().slice(0, 16) || '玩家', chips: 1000, folded: true, seen: false, connected: true, hand: null, roundBet: 0 };
    room.players.push(player); room.hostToken = token; rooms.set(code, room); socket.join(code);
    done({ ok: true, code, token }); broadcast(room);
  });
  socket.on('joinRoom', ({ code, name, token }, done = () => {}) => {
    code = String(code || '').toUpperCase(); const room = getRoom(code);
    if (!room) return done({ ok: false, error: '没有找到这个房间，请检查房间码。' });
    let player = token ? getPlayer(room, token) : null;
    if (player) {
      if (player.socketId) io.sockets.sockets.get(player.socketId)?.leave(code);
      player.socketId = socket.id; player.connected = true;
      socket.join(code); done({ ok: true, code, token: player.token, resumed: true }); broadcast(room); return;
    }
    if (room.status !== 'lobby') return done({ ok: false, error: '这局已经开始，暂时不能加入。' });
    if (room.players.length >= MAX_PLAYERS) return done({ ok: false, error: '房间人数已满（最多 10 人）。' });
    const newToken = crypto.randomUUID();
    player = { token: newToken, socketId: socket.id, name: String(name || '玩家').trim().slice(0, 16) || '玩家', chips: 1000, folded: true, seen: false, connected: true, hand: null, roundBet: 0 };
    room.players.push(player); socket.join(code); room.message = `${player.name} 加入了房间。`;
    done({ ok: true, code, token: newToken }); broadcast(room);
  });
  socket.on('startGame', payload => {
    const found = playerFor(socket, payload); if (!found) return;
    if (found.room.hostToken !== found.player.token) return socket.emit('errorMessage', '只有房主可以开始游戏。');
    if (found.room.status !== 'lobby' && found.room.status !== 'showdown') return;
    startRound(found.room);
  });
  socket.on('action', ({ code, token, action, target }) => {
    const found = playerFor(socket, { code, token }); if (!found) return;
    const { room, player } = found;
    if (room.status !== 'playing' || currentPlayer(room)?.token !== player.token) return socket.emit('errorMessage', '现在还没轮到你。');
    const unit = player.seen ? 20 : 10;
    if (action === 'see') {
      player.seen = true; room.message = `${player.name} 看了自己的牌。`; rotateTurn(room); broadcast(room); return;
    }
    if (action === 'fold') {
      player.folded = true; room.message = `${player.name} 弃牌。`; settleIfDone(room); return;
    }
    if (action === 'call' || action === 'raise') {
      const nextBet = action === 'raise' ? Math.max(room.currentBet + unit, unit) : Math.max(room.currentBet, unit);
      const pay = nextBet - player.roundBet;
      if (pay <= 0) { room.message = `${player.name} 跟注。`; rotateTurn(room); broadcast(room); return; }
      if (player.chips < pay) return socket.emit('errorMessage', `筹码不足，需要 ${pay}。`);
      player.chips -= pay; player.roundBet += pay; room.pot += pay;
      if (action === 'raise') room.currentBet = nextBet;
      room.message = action === 'raise' ? `${player.name} 加注至 ${nextBet}。` : `${player.name} 跟注 ${pay}。`;
      settleIfDone(room); return;
    }
    if (action === 'compare') {
      const opponent = room.players.find(p => p.token === target && !p.folded && p.token !== player.token);
      if (!opponent) return socket.emit('errorMessage', '请选择一位仍在牌局中的对手。');
      const compareCost = unit * 2;
      if (player.chips < compareCost) return socket.emit('errorMessage', `比牌需要至少 ${compareCost} 筹码。`);
      player.chips -= compareCost; room.pot += compareCost;
      const result = compareHands(player.hand, opponent.hand);
      if (result >= 0) { opponent.folded = true; room.message = `${player.name} 用${handLabel(player.hand)}赢了 ${opponent.name} 的比牌。`; }
      else { player.folded = true; room.message = `${player.name} 比牌输给 ${opponent.name}，已弃牌。`; }
      settleIfDone(room); return;
    }
  });
  socket.on('disconnect', () => {
    for (const room of rooms.values()) {
      const p = room.players.find(x => x.socketId === socket.id);
      if (p) { p.connected = false; p.socketId = null; if (room.status === 'lobby') room.message = `${p.name} 暂时离线。`; broadcast(room); }
    }
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`金彩堂炸金花已启动： http://localhost:${PORT}`));
