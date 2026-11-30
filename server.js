const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: false }, pingTimeout: 20000, pingInterval: 25000 });
const PORT = process.env.PORT || 3000;
const rooms = new Map();
const MAX_PLAYERS = 10;
const ROUND_LIMIT = 30;
const STARTING_CHIPS = 1000;
const ANTE = 10;
const TURN_MS = 45000;
const CHIP_VALUES = [1, 2, 5, 10, 20, 50, 100, 500];
const HAND_RANK = { 单张: 0, 对子: 1, 顺子: 2, 金花: 3, 顺金: 4, 豹子: 5 };
const RULES = {
  roundLimit: ROUND_LIMIT,
  startingChips: STARTING_CHIPS,
  chipValues: CHIP_VALUES,
  handOrder: Object.keys(HAND_RANK),
  ante: ANTE,
  seenMultiplier: 2,
  compareBase: ANTE * 2
};

const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));
app.get('/admin', (_req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
  res.sendFile(path.join(__dirname, 'admin.html'));
});
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

function newRoom(code) {
  return { code, players: [], history: [], hostToken: null, status: 'lobby', round: 0, pot: 0, currentBet: 0, turnIndex: 0, turnDeadline: null, timer: null, message: '房间已创建，邀请朋友加入。' };
}
function newPlayer(socketId, name) {
  return {
    token: crypto.randomUUID(), resumeKey: crypto.randomUUID(), socketId,
    name: String(name || '').trim().slice(0, 16) || '玩家',
    chips: STARTING_CHIPS, folded: true, seen: false, connected: true, hand: null, roundBet: 0
  };
}
function getRoom(code) { return rooms.get(String(code || '').toUpperCase()); }
function getPlayer(room, token) { return room?.players.find(p => p.token === token); }
function currentPlayer(room) {
  return room.status === 'playing' ? room.players[room.turnIndex] : null;
}
function payChips(room, player, amount) {
  player.chips -= amount;
  player.roundBet += amount;
  room.pot += amount;
}
const rankNames = { 14: 'A', 13: 'K', 12: 'Q', 11: 'J' };
function rankName(rank) { return rankNames[rank] || String(rank); }
function cardName(card) { return rankName(card.rank) + card.suit; }
function standings(room) {
  const rows = new Map(room.players.map(p => [p.token, {
    token: p.token, name: p.name, played: 0, wins: 0, ties: 0, net: 0
  }]));
  for (const record of room.history) {
    for (const score of record.scores) {
      const row = rows.get(score.token);
      row.played++;
      row.net += score.net;
    }
    for (const token of record.winners) {
      const row = rows.get(token);
      if (record.winners.length > 1) row.ties++;
      else row.wins++;
    }
  }
  return [...rows.values()].sort((a, b) => b.net - a.net);
}
function tableNeedsRefill(room) {
  return room.history.length > 0 && room.players.filter(p => p.connected && p.chips >= ANTE).length < 2;
}
function publicState(room) {
  return {
    code: room.code, status: room.status, round: room.round, pot: room.pot, currentBet: room.currentBet,
    roundLimit: ROUND_LIMIT, history: room.history, standings: standings(room),
    matchComplete: room.history.length >= ROUND_LIMIT,
    refillForNext: room.status === 'showdown' && room.round < ROUND_LIMIT && tableNeedsRefill(room),
    turnToken: currentPlayer(room)?.token || null, turnDeadline: room.turnDeadline,
    hostToken: room.hostToken, message: room.message,
    players: room.players.map((p, index) => ({ token: p.token, name: p.name, chips: p.chips, folded: p.folded, seen: p.seen,
      connected: p.connected, isDealer: index === ((room.round - 1 + room.players.length) % Math.max(1, room.players.length)),
      bet: p.roundBet, hand: room.status === 'showdown' ? p.hand?.map(cardName) : undefined,
      handLabel: room.status === 'showdown' && p.hand ? handLabel(p.hand) : undefined }))
  };
}
function broadcast(room) {
  const state = publicState(room);
  io.to(room.code).emit('state', state);
  for (const p of room.players) {
    if (!p.socketId) continue;
    const visible = p.hand && (p.seen || room.status === 'showdown');
    io.to(p.socketId).emit('private', {
      hand: visible ? p.hand.map(cardName) : [],
      label: visible ? handLabel(p.hand) : ''
    });
  }
  if (adminChannel.sockets.size) adminChannel.emit('online', onlineTables());
}
function stopTimer(room) { if (room.timer) clearTimeout(room.timer); room.timer = null; }
function finishRound(room, contenders) {
  if (room.status !== 'playing') return;
  let winners = [contenders[0]];
  for (const player of contenders.slice(1)) {
    const result = compareHands(player.hand, winners[0].hand);
    if (result > 0) winners = [player];
    else if (result === 0) winners.push(player);
  }
  const pot = room.pot;
  const share = Math.floor(pot / winners.length);
  const remainder = pot % winners.length;
  const payouts = new Map(winners.map((p, i) => [p.token, share + Number(i < remainder)]));
  const scores = room.players.filter(p => p.hand).map(player => {
    const payout = payouts.get(player.token) || 0;
    player.chips += payout;
    return { token: player.token, net: payout - player.roundBet };
  });
  room.history.push({ round: room.round, pot, winners: [...payouts.keys()], scores, refills: room.refills });
  const winner = winners[0];
  if (winners.length > 1) {
    room.message = `自动摊牌：${winners.map(p => p.name).join('、')} 同牌，平分底池 ${pot}。余数按座位顺序分配。`;
  } else if (contenders.length > 1) {
    room.message = `自动摊牌：${winner.name} 以${handLabel(winner.hand)}赢得底池 ${pot}。`;
  } else {
    room.message = `${winner.name} 获胜，收取底池 ${pot} 筹码。`;
  }
  room.pot = 0;
  room.status = 'showdown';
  room.turnDeadline = null;
}
function beginTurn(room, firstIndex) {
  stopTimer(room);
  const contenders = room.players.filter(p => !p.folded);
  if (contenders.filter(p => p.chips > 0).length < 2) {
    finishRound(room, contenders);
  } else {
    let index = firstIndex % room.players.length;
    while (room.players[index].folded || room.players[index].chips === 0) {
      index = (index + 1) % room.players.length;
    }
    room.turnIndex = index;
    room.turnDeadline = Date.now() + TURN_MS;
    room.timer = setTimeout(() => {
      const player = currentPlayer(room);
      if (!player) return;
      player.folded = true;
      room.message = `${player.name} 超时弃牌。`;
      beginTurn(room, index + 1);
    }, TURN_MS);
  }
  broadcast(room);
}
function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [deck[i], deck[j]] = [deck[j], deck[i]]; }
  return deck;
}
function startRound(room) {
  if (room.round >= ROUND_LIMIT || room.status === 'playing') return;
  const online = room.players.filter(p => p.connected);
  const refill = tableNeedsRefill(room);
  if (online.length < 2 || (!refill && online.filter(p => p.chips >= ANTE).length < 2)) {
    room.message = '等待至少两位可入局的玩家在线。';
    broadcast(room);
    return;
  }
  room.refills = [];
  if (refill) {
    for (const p of online.filter(p => p.chips < ANTE)) {
      room.refills.push({ token: p.token, amount: STARTING_CHIPS - p.chips });
      p.chips = STARTING_CHIPS;
    }
  }
  const eligible = online.filter(p => p.chips >= ANTE);
  room.round++; room.status = 'playing'; room.pot = 0; room.currentBet = CHIP_VALUES[0];
  room.players.forEach(p => { p.folded = true; p.seen = false; p.hand = null; p.roundBet = 0; });
  const deck = shuffle(Array.from({ length: 52 }, (_, i) => ({ rank: Math.floor(i / 4) + 2, suit: ['♣', '♦', '♥', '♠'][i % 4] })));
  for (const p of eligible) {
    p.folded = false;
    p.hand = deck.splice(0, 3);
    payChips(room, p, ANTE);
  }
  room.message = `第 ${room.round} 局开始，每人已下底注 ${ANTE}。`;
  if (refill) room.message += ' 底注不足的座位已补码，补码不计入战绩。';
  beginTurn(room, room.players.findIndex(p => p.token === room.hostToken));
}
function rankHand(cards) {
  const [high, mid, low] = cards.map(c => c.rank).sort((a, b) => b - a);
  const flush = cards.every(c => c.suit === cards[0].suit);
  const aceTwoThree = high === 14 && mid === 3 && low === 2;
  const straight = aceTwoThree || (high === mid + 1 && mid === low + 1);
  if (high === low) return [HAND_RANK.豹子, high];
  // Both kinds of straight use the same order: A-2-3, Q-K-A, then down to 2-3-4.
  if (straight) return [flush ? HAND_RANK.顺金 : HAND_RANK.顺子, aceTwoThree ? 15 : high];
  if (flush) return [HAND_RANK.金花, high, mid, low];
  if (high === mid) return [HAND_RANK.对子, mid, low];
  if (mid === low) return [HAND_RANK.对子, mid, high];
  return [HAND_RANK.单张, high, mid, low];
}
function compareStrength(left, right) {
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return Math.sign(left[i] - right[i]);
  }
  return Math.sign(left.length - right.length);
}
function compareHands(a, b) { return compareStrength(rankHand(a), rankHand(b)); }
function handLabel(cards) {
  return RULES.handOrder[rankHand(cards)[0]];
}
function playerFor(socket, payload) {
  const room = getRoom(payload?.code);
  const token = String(payload?.token || '');
  const player = getPlayer(room, token);
  if (!room || !player || player.socketId !== socket.id) return null;
  return { room, player };
}

function pointsForStrength([kind, first, second, third]) {
  let ranks;
  if (kind === HAND_RANK.顺子 || kind === HAND_RANK.顺金) {
    ranks = first === 15 ? [14, 2, 3] : [first - 2, first - 1, first];
  } else if (kind === HAND_RANK.豹子) {
    ranks = [first, first, first];
  } else if (kind === HAND_RANK.对子) {
    ranks = [first, first, second];
  } else {
    ranks = [first, second, third];
  }
  return ranks.map(rankName).join('-');
}
function onlineTables() {
  const tables = [];
  for (const room of rooms.values()) {
    const online = room.players.flatMap((p, i) => p.connected
      ? [{ p, seat: i + 1, strength: p.hand ? rankHand(p.hand) : [] }] : []);
    if (!online.length) continue;
    online.sort((a, b) => compareStrength(b.strength, a.strength) || a.seat - b.seat);
    let place = 0;
    const players = online.map(({ p, seat, strength }, index) => {
      if (!index || compareStrength(strength, online[index - 1].strength)) place = index + 1;
      return {
        seat,
        name: p.name,
        place: p.hand ? place : null,
        handLabel: p.hand ? RULES.handOrder[strength[0]] : null,
        points: p.hand ? pointsForStrength(strength) : null,
        status: !p.hand ? '未发牌' : room.status === 'showdown' ? '已结算' : p.folded ? '已弃牌' : '局中'
      };
    });
    tables.push({ code: room.code, round: room.round, roundLimit: ROUND_LIMIT, players });
  }
  return tables;
}
const adminChannel = io.of('/admin');
const passwordDigest = value => crypto.createHash('sha256').update(value, 'utf8').digest();
const adminDigest = process.env.ADMIN_PASSWORD ? passwordDigest(process.env.ADMIN_PASSWORD) : null;
const failedLogins = new Map();
adminChannel.use((socket, next) => {
  if (!adminDigest) return next(new Error('管理员入口尚未启用，请在服务端设置 ADMIN_PASSWORD。'));
  const address = socket.handshake.address;
  const failures = failedLogins.get(address) || 0;
  if (failures >= 8) return next(new Error('尝试次数过多，请在一分钟后重试。'));
  const { username, password } = socket.handshake.auth || {};
  if (username === 'admin' && typeof password === 'string' && password.length <= 1024 &&
      crypto.timingSafeEqual(passwordDigest(password), adminDigest)) {
    delete socket.handshake.auth.password;
    return next();
  }
  if (!failures) setTimeout(() => failedLogins.delete(address), 60000).unref();
  failedLogins.set(address, failures + 1);
  next(new Error('账号或密码错误。'));
});
adminChannel.on('connection', socket => {
  socket.emit('online', onlineTables());
  const expiry = setTimeout(() => socket.disconnect(), 2 * 60 * 60 * 1000);
  expiry.unref();
  socket.on('disconnect', () => clearTimeout(expiry));
});

function seatReply(room, player) {
  return { ok: true, code: room.code, token: player.token, resumeKey: player.resumeKey };
}
function attachSeat(socket, room, player) {
  socket.data.seat = { code: room.code, token: player.token };
  player.socketId = socket.id;
  player.connected = true;
  socket.join(room.code);
}
io.on('connection', socket => {
  socket.emit('rules', RULES);
  socket.on('createRoom', ({ name }, done = () => {}) => {
    const current = playerFor(socket, socket.data.seat);
    if (current) return done(seatReply(current.room, current.player));
    let code;
    do { code = crypto.randomBytes(2).toString('hex').toUpperCase(); } while (rooms.has(code));
    const room = newRoom(code);
    const player = newPlayer(socket.id, name);
    room.players.push(player); room.hostToken = player.token; rooms.set(code, room); attachSeat(socket, room, player);
    done(seatReply(room, player)); broadcast(room);
  });
  socket.on('joinRoom', ({ code, name, token, resumeKey }, done = () => {}) => {
    code = String(code || '').toUpperCase(); const room = getRoom(code);
    if (!room) return done({ ok: false, error: '没有找到这个房间，请检查房间码。' });
    const current = playerFor(socket, socket.data.seat);
    if (current && (current.room !== room || (token && token !== current.player.token))) {
      return done({ ok: false, error: '当前连接已经在另一个座位。' });
    }
    if (current && !token) return done(seatReply(room, current.player));
    let player = token ? getPlayer(room, token) : null;
    if (token) {
      if (!player || player.resumeKey !== resumeKey) return done({ ok: false, error: '这个座位的连接已失效。' });
      if (player.socketId && player.socketId !== socket.id) io.sockets.sockets.get(player.socketId)?.leave(code);
      attachSeat(socket, room, player);
      done({ ...seatReply(room, player), resumed: true }); broadcast(room); return;
    }
    if (room.status !== 'lobby') return done({ ok: false, error: '这局已经开始，暂时不能加入。' });
    if (room.players.length >= MAX_PLAYERS) return done({ ok: false, error: '房间人数已满（最多 10 人）。' });
    player = newPlayer(socket.id, name);
    room.players.push(player); attachSeat(socket, room, player); room.message = `${player.name} 加入了房间。`;
    done(seatReply(room, player)); broadcast(room);
  });
  socket.on('startGame', payload => {
    const found = playerFor(socket, payload); if (!found) return;
    if (found.room.hostToken !== found.player.token) return socket.emit('errorMessage', '只有房主可以开始游戏。');
    if (found.room.history.length >= ROUND_LIMIT) return socket.emit('errorMessage', `本房间 ${ROUND_LIMIT} 局已结束。`);
    if (payload.round !== undefined && payload.round !== found.room.round) return;
    if (found.room.status !== 'lobby' && found.room.status !== 'showdown') return;
    startRound(found.room);
  });
  socket.on('action', ({ code, token, action, target, amount }) => {
    const found = playerFor(socket, { code, token }); if (!found) return;
    const { room, player } = found;
    if (room.status !== 'playing' || currentPlayer(room)?.token !== player.token) return socket.emit('errorMessage', '现在还没轮到你。');
    const multiplier = player.seen ? RULES.seenMultiplier : 1;
    if (action === 'see') {
      if (player.seen) return socket.emit('errorMessage', '你已经看过牌了。');
      player.seen = true;
      room.message = `${player.name} 看了自己的牌。`;
    } else if (action === 'fold') {
      player.folded = true;
      room.message = `${player.name} 弃牌。`;
    } else if (action === 'call' || action === 'raise') {
      const base = action === 'call' && amount === undefined ? room.currentBet : amount;
      if (!CHIP_VALUES.includes(base)) return socket.emit('errorMessage', '请从桌上的八个面额中选择筹码。');
      if (action === 'call' && base !== room.currentBet) return socket.emit('errorMessage', '跟注面额已变化，请重新选择。');
      if (action === 'raise' && base <= room.currentBet) return socket.emit('errorMessage', '加注面额须高于当前档位。');
      const cost = base * multiplier;
      if (player.chips < cost) return socket.emit('errorMessage', `筹码不足，本次下注需要 ${cost}。`);
      payChips(room, player, cost);
      room.currentBet = base;
      room.message = action === 'raise'
        ? `${player.name} 加注至 ${base} 档，投入 ${cost} 筹码。`
        : `${player.name} 跟注 ${cost} 筹码。`;
    } else if (action === 'compare') {
      const opponent = room.players.find(p => p.token === target && !p.folded && p.token !== player.token);
      if (!opponent) return socket.emit('errorMessage', '请选择一位仍在牌局中的对手。');
      const compareCost = RULES.compareBase * multiplier;
      if (player.chips < compareCost) return socket.emit('errorMessage', `比牌需要至少 ${compareCost} 筹码。`);
      payChips(room, player, compareCost);
      const result = compareHands(player.hand, opponent.hand);
      if (result >= 0) { opponent.folded = true; room.message = `${player.name} 比牌胜出，${opponent.name} 已弃牌。`; }
      else { player.folded = true; room.message = `${player.name} 比牌输给 ${opponent.name}，已弃牌。`; }
    } else return;
    beginTurn(room, room.turnIndex + 1);
  });
  socket.on('disconnect', () => {
    const found = playerFor(socket, socket.data.seat);
    if (!found) return;
    found.player.connected = false;
    found.player.socketId = null;
    if (found.room.status === 'lobby') found.room.message = `${found.player.name} 暂时离线。`;
    broadcast(found.room);
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`金彩堂炸金花已启动： http://localhost:${PORT}`));
