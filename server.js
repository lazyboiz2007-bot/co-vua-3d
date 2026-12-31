// Máy chủ cờ vua online: phát trang và làm trọng tài qua WebSocket trên cùng một địa chỉ.
// Máy chủ giữ thế cờ, kiểm tra từng nước, giữ đồng hồ, kết quả và tỷ số. Client chỉ gửi yêu cầu.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomInt, randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Rules, COLOR_NAME, other } from './public/rules.js';

const PORT = Number(process.env.PORT ?? 3000);
// Các mốc thời gian; biến môi trường chỉ để kiểm thử cho nhanh.
const MINUTE = Number(process.env.MINUTE_MS) || 60_000;
const AWAY_LIMIT = Number(process.env.AWAY_LIMIT) || 60_000;      // vắng quá lâu trong ván: xử thua
const DONE_CAP = Number(process.env.DONE_CAP) || 8_000;           // chờ tối đa client diễn hoạt ảnh
const EMPTY_LIMIT = Number(process.env.EMPTY_LIMIT) || 600_000;   // phòng không còn ai: xóa
const MAX_COMP = 150;                                             // bù trễ tối đa cho đồng hồ (ms)
const HEARTBEAT = 5_000;

// Chống lạm dụng.
const MAX_PACKET = 2048;              // byte mỗi tin
const BURST = 60, PER_SECOND = 20;    // tần suất tin mỗi kết nối (client thật chỉ cần khoảng 1 tin mỗi giây)
const MAX_BAD = 10;                   // số tin sai định dạng trước khi bị ngắt
const MAX_PER_IP = 20;                // kết nối cùng lúc từ một địa chỉ
const MAX_ROOMS = 500;
const WINDOW = 10 * 60_000;           // cửa sổ tính cho hai giới hạn dưới
const MAX_JOIN_FAILS = 10;            // lần thử mã phòng sai
const MAX_CREATES = 30;               // lần tạo phòng

const THEMES = ['storm', 'fire', 'water', 'hell', 'alien'];
const MINUTES = [1, 5, 10, 30];
const COLORS = ['w', 'b', 'random'];
const SEAT_TITLE = ['Chủ phòng', 'Khách'];

/* ---------- Phát trang ---------- */
const file = (name, type) => ({ type, body: readFileSync(new URL(`./public/${name}`, import.meta.url)) });
const page = file('index.html', 'text/html; charset=utf-8');
const FILES = new Map([
  ['/', page], ['/index.html', page], ['/rules.js', file('rules.js', 'text/javascript; charset=utf-8')],
  ['/health', { type: 'text/plain; charset=utf-8', body: 'ok' }],
]);

const server = createServer((req, res) => {
  const found = FILES.get(req.url.split('?')[0]);
  if (!found || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404).end('Không tìm thấy'); return; }
  res.writeHead(200, { 'content-type': found.type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' }).end(found.body);
});

/* ---------- Phòng ---------- */
const rooms = new Map();                 // mã 6 chữ số -> phòng
const now = () => performance.now();

const send = (ws, message) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(message)); };
const broadcast = (room, message) => { for (const seat of room.seats) send(seat?.ws, message); };
const cleanName = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 20) : '';
const cleanTheme = value => THEMES.includes(value) ? value : 'storm';

const newSeat = (ws, message) => ({
  token: randomUUID(), name: cleanName(message.name), theme: cleanTheme(message.theme),
  ready: false, rematch: false, score: 0, ws, awayTimer: null,
});

function newCode() {
  let code;
  do code = String(randomInt(1_000_000)).padStart(6, '0'); while (rooms.has(code));
  return code;
}

function pushRoom(room) {
  const seats = room.seats.map(s => s && {
    name: s.name, theme: s.theme, ready: s.ready, rematch: s.rematch, score: s.score, on: !!s.ws,
    away: s.ws || !s.awaySince ? 0 : Math.max(0, Math.round(AWAY_LIMIT - (now() - s.awaySince))),
  });
  room.seats.forEach((seat, you) => {
    send(seat?.ws, { t: 'room', code: room.code, you, color: room.color, minutes: room.minutes, seats,
      started: !!room.game });
  });
}

function sit(ws, room, index) {
  ws.room = room;
  ws.index = index;
  const seat = room.seats[index];
  seat.ws = ws;
  seat.awaySince = 0;
  clearTimeout(seat.awayTimer);
  clearTimeout(room.emptyTimer);
  send(ws, { t: 'seat', code: room.code, token: seat.token });
}

function destroy(room, notice) {
  const game = room.game;
  if (game) { clearTimeout(game.capTimer); clearTimeout(game.flagTimer); }
  clearTimeout(room.emptyTimer);
  for (const seat of room.seats) {
    if (!seat) continue;
    clearTimeout(seat.awayTimer);
    if (!seat.ws) continue;
    if (notice) send(seat.ws, { t: 'gone', msg: notice });
    seat.ws.room = null;
  }
  rooms.delete(room.code);
}

/* ---------- Đồng hồ ---------- */
const clockState = g => [Math.round(g.left.w), Math.round(g.left.b), g.running || 0, g.since];
const lagOf = (room, color) => {
  const ws = room.seats[room.game.colors.indexOf(color)]?.ws;
  return Math.min(MAX_COMP, (ws?.rtt || 0) / 2);
};

// Dừng cả hai đồng hồ; `comp` là phần trễ đường truyền không tính cho người chơi.
function stopClock(game, comp = 0) {
  clearTimeout(game.flagTimer);
  clearTimeout(game.capTimer);
  game.waiting = null;
  if (!game.running) return;
  const used = Math.max(0, now() - game.since - comp);
  game.left[game.running] = Math.max(0, game.left[game.running] - used);
  game.running = null;
}

// Chờ client của bên đến lượt báo đã diễn xong (hoặc hết trần chờ) rồi mới chạy giờ.
function waitFor(room, color) {
  const game = room.game;
  game.waiting = color;
  game.capTimer = setTimeout(() => runClock(room, color), DONE_CAP);
}

function runClock(room, color) {
  const game = room.game;
  if (!game || game.result || game.waiting !== color) return;
  clearTimeout(game.capTimer);
  game.waiting = null;
  game.running = color;
  game.since = now();
  armFlag(room);
  broadcast(room, { t: 'clock', g: game.id, c: clockState(game) });
}

const overdue = room => {
  const g = room.game;
  return !!g.running && now() - g.since - lagOf(room, g.running) >= g.left[g.running];
};

function armFlag(room) {
  const game = room.game;
  clearTimeout(game.flagTimer);
  const wait = game.left[game.running] - (now() - game.since) + lagOf(room, game.running);
  game.flagTimer = setTimeout(() => {
    if (game !== room.game || !game.running) return;
    if (overdue(room)) timeUp(room);
    else armFlag(room);
  }, Math.max(1, Math.ceil(wait)));
}

function timeUp(room) {
  const game = room.game, loser = game.running;
  game.left[loser] = 0;
  finish(room, game.rules.timeoutOutcome(loser));
}

/* ---------- Ván cờ ---------- */
function startGame(room) {
  const previous = room.game;
  // Ván đầu theo lựa chọn của chủ phòng; tái đấu thì đổi màu.
  const host = previous ? other(previous.colors[0])
    : room.color === 'random' ? (randomInt(2) ? 'w' : 'b') : room.color;
  const colors = [host, other(host)];
  const ms = room.minutes * MINUTE;
  room.game = {
    id: (previous?.id || 0) + 1, rules: new Rules(), moves: [], colors, minutes: room.minutes,
    themes: { [colors[0]]: room.seats[0].theme, [colors[1]]: room.seats[1].theme },
    left: { w: ms, b: ms }, running: null, since: 0, waiting: null, result: null,
  };
  for (const seat of room.seats) { seat.ready = false; seat.rematch = false; }
  waitFor(room, 'w');
  pushRoom(room);
  room.seats.forEach((seat, i) => sendGame(room, i));
}

function sendGame(room, index, extra) {
  const g = room.game;
  send(room.seats[index]?.ws, {
    t: 'game', g: g.id, colors: g.colors, minutes: g.minutes, themes: g.themes, moves: g.moves,
    c: clockState(g), over: g.result, ...extra,
  });
}

function finish(room, result) {
  const game = room.game;
  if (!game || game.result) return;
  stopClock(game);
  game.result = result;
  if (result.winner) {
    const seat = room.seats[game.colors.indexOf(result.winner)];
    if (seat) seat.score += 1;
  } else for (const seat of room.seats) if (seat) seat.score += 0.5;
  pushRoom(room);                        // tỷ số mới đến trước, rồi mới đến kết quả
  broadcast(room, { t: 'over', g: game.id, w: result.winner, r: result.reason, c: clockState(game) });
}

const UCI = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/;

function onMove(ws, room, message) {
  const started = now();
  const game = room.game, color = game.colors[ws.index];
  const reject = why => sendGame(room, ws.index, { rejected: why });
  if (game.result) return reject('Ván đã kết thúc');
  if (game.rules.turn !== color) return reject('Chưa đến lượt');
  if (message.n !== game.moves.length) return reject('Sai thứ tự nước đi');
  const parts = typeof message.m === 'string' && UCI.exec(message.m);
  if (!parts) return reject('Nước đi không hợp lệ');
  // Nước đến sát giờ được xử theo giờ máy chủ, đã bù trễ.
  if (game.running === color && overdue(room)) { timeUp(room); return reject('Hết giờ'); }
  if (!game.rules.apply({ from: parts[1], to: parts[2], promotion: parts[3] })) return reject('Sai luật');

  stopClock(game, lagOf(room, color));
  const n = game.moves.push(message.m) - 1;
  const outcome = game.rules.outcome();
  if (!outcome) waitFor(room, other(color));
  const c = clockState(game);
  send(room.seats[1 - ws.index]?.ws, { t: 'move', g: game.id, n, m: message.m, c });   // chuyển tiếp ngay
  send(ws, { t: 'ack', g: game.id, n, c, p: Math.round((now() - started) * 100) / 100 });
  if (outcome) finish(room, outcome);
}

/* ---------- Tin nhắn ---------- */
const HANDLERS = {
  create(ws, message) {
    if (rooms.size >= MAX_ROOMS) return send(ws, { t: 'err', on: 'create', msg: 'Máy chủ đang đầy phòng. Hãy thử lại sau.' });
    if (blocked(ws.ip, 'creates', MAX_CREATES)) {
      return send(ws, { t: 'err', on: 'create', msg: 'Bạn tạo phòng quá nhiều lần. Hãy đợi vài phút.' });
    }
    count(ws.ip, 'creates');
    leave(ws);
    const room = { code: newCode(), seats: [newSeat(ws, message), null], color: 'w', minutes: 10, game: null, emptyTimer: null };
    rooms.set(room.code, room);
    sit(ws, room, 0);
    pushRoom(room);
  },

  join(ws, message) {
    if (typeof message.code !== 'string' || !/^\d{6}$/.test(message.code)) {
      return send(ws, { t: 'err', on: 'join', msg: 'Mã phòng gồm đúng 6 chữ số.' });
    }
    // Chặn dò mã: quá nhiều lần thử hỏng thì khóa cả lần đúng cho đến hết cửa sổ.
    if (blocked(ws.ip, 'fails', MAX_JOIN_FAILS)) {
      return send(ws, { t: 'err', on: 'join', msg: 'Bạn thử sai mã quá nhiều lần. Hãy đợi 10 phút rồi thử lại.' });
    }
    const room = rooms.get(message.code);
    const refuse = msg => { count(ws.ip, 'fails'); send(ws, { t: 'err', on: 'join', msg }); };
    if (!room) return refuse('Phòng không tồn tại (sai mã hoặc phòng đã đóng).');
    if (room.seats[1]) return refuse('Phòng đã đầy.');
    leave(ws);
    room.seats[1] = newSeat(ws, message);
    sit(ws, room, 1);
    pushRoom(room);
  },

  // Vào lại đúng ghế bằng token sau khi tải lại trang hoặc rớt mạng.
  resume(ws, message) {
    const room = rooms.get(message.code);
    const index = room ? room.seats.findIndex(s => s && s.token === message.token) : -1;
    if (index < 0) {
      return send(ws, { t: 'err', on: 'resume', msg: 'Phòng không còn (đã đóng hoặc máy chủ đã khởi động lại).' });
    }
    const old = room.seats[index].ws;
    if (old && old !== ws) {
      send(old, { t: 'gone', msg: 'Ghế này vừa được mở ở một cửa sổ khác.', keep: true });
      old.room = null;
      old.close();
    }
    sit(ws, room, index);
    pushRoom(room);
    if (room.game) sendGame(room, index);
  },

  set(ws, message, room) {
    const seat = room.seats[ws.index];
    if ('name' in message) seat.name = cleanName(message.name);
    const playing = room.game && !room.game.result;
    if (!playing && 'theme' in message) seat.theme = cleanTheme(message.theme);
    // Chủ phòng chọn màu và thời gian trước ván đầu; đổi thì cả hai bỏ sẵn sàng.
    if (ws.index === 0 && !room.game) {
      let changed = false;
      if (COLORS.includes(message.color) && message.color !== room.color) { room.color = message.color; changed = true; }
      if (MINUTES.includes(message.minutes) && message.minutes !== room.minutes) { room.minutes = message.minutes; changed = true; }
      if (changed) for (const s of room.seats) if (s) s.ready = false;
    }
    pushRoom(room);
  },

  ready(ws, message, room) {
    if (room.game) return;
    room.seats[ws.index].ready = !!message.v;
    if (room.seats.every(s => s && s.ready && s.ws)) startGame(room);
    else pushRoom(room);
  },

  rematch(ws, message, room) {
    if (!room.game?.result) return;
    room.seats[ws.index].rematch = true;
    if (room.seats.every(s => s && s.rematch && s.ws)) startGame(room);
    else pushRoom(room);
  },

  move(ws, message, room) {
    if (room.game && message.g === room.game.id) onMove(ws, room, message);
  },

  done(ws, message, room) {
    const game = room.game;
    if (game && message.g === game.id && message.n === game.moves.length) runClock(room, game.colors[ws.index]);
  },

  resign(ws, message, room) {
    const game = room.game;
    if (!game || game.result || message.g !== game.id) return;
    const color = game.colors[ws.index];
    finish(room, { winner: other(color), reason: `${COLOR_NAME[color]} đầu hàng` });
  },

  claim(ws, message, room) {
    const game = room.game;
    if (!game || game.result || message.g !== game.id || game.rules.turn !== game.colors[ws.index]) return;
    const reason = game.rules.claimableDraw();
    if (reason) finish(room, { winner: null, reason });
  },

  // Đồng bộ lại toàn bộ khi client thấy lệch.
  sync(ws, message, room) {
    if (room.game) sendGame(room, ws.index);
  },

  leave(ws) { leave(ws); },

  ping(ws, message) {
    // Client gửi lại mốc giờ của pong trước (e) và thời gian nó giữ mốc đó (h): ra độ trễ khứ hồi.
    if (typeof message.e === 'number' && typeof message.h === 'number') {
      const rtt = now() - message.e - message.h;
      if (rtt >= 0 && rtt < 10_000) ws.rtt = rtt;
    }
    send(ws, { t: 'pong', c: message.c, s: now() });
  },
};

// Rời phòng có chủ ý.
function leave(ws) {
  const room = ws.room;
  if (!room) return;
  const index = ws.index, seat = room.seats[index];
  ws.room = null;
  if (room.game && !room.game.result) {
    finish(room, { winner: other(room.game.colors[index]), reason: `${SEAT_TITLE[index]} đã rời phòng` });
  }
  clearTimeout(seat.awayTimer);
  seat.ws = null;                        // người chủ động rời không cần nhận thông báo đóng phòng
  if (index === 0) { destroy(room, 'Chủ phòng đã rời, phòng đã đóng.'); return; }
  room.seats[1] = null;
  room.game = null;
  room.seats[0].ready = false;
  room.seats[0].rematch = false;
  pushRoom(room);
}

// Mất kết nối ngoài ý muốn: giữ ghế, đồng hồ vẫn chạy theo luật.
function disconnected(ws) {
  const room = ws.room;
  if (!room) return;
  const index = ws.index, seat = room.seats[index];
  if (!seat || seat.ws !== ws) return;
  seat.ws = null;
  seat.ready = false;
  seat.rematch = false;
  seat.awaySince = now();
  clearTimeout(seat.awayTimer);
  seat.awayTimer = setTimeout(() => {
    if (seat.ws || room.seats[index] !== seat) return;
    seat.awaySince = 0;
    if (room.game && !room.game.result) {
      finish(room, { winner: other(room.game.colors[index]),
        reason: `${SEAT_TITLE[index]} mất kết nối quá ${Math.round(AWAY_LIMIT / 1000)} giây` });
    } else if (index === 1 && !room.game) {       // khách rời phòng chờ quá lâu: nhường ghế
      room.seats[1] = null;
      room.seats[0].ready = false;
      pushRoom(room);
    }
  }, AWAY_LIMIT);
  pushRoom(room);
  if (room.seats.every(s => !s?.ws)) {
    clearTimeout(room.emptyTimer);
    room.emptyTimer = setTimeout(() => destroy(room), EMPTY_LIMIT);
  }
}

/* ---------- Kiểm tra đầu vào ---------- */
const text = max => v => typeof v === 'string' && v.length <= max;
const num = v => Number.isFinite(v);
const int = v => Number.isInteger(v) && v >= 0 && v < 1_000_000;
const bool = v => typeof v === 'boolean';
const optional = check => v => v === undefined || check(v);
const who = { name: optional(text(100)), theme: optional(text(20)) };

// Mỗi loại tin chỉ được có đúng các trường này, đúng kiểu này.
const SCHEMA = {
  create: who,
  join: { code: text(20), ...who },
  resume: { code: text(6), token: text(40) },
  set: { ...who, color: optional(text(10)), minutes: optional(int) },
  ready: { v: bool },
  rematch: {}, sync: {}, leave: {},
  move: { g: int, n: int, m: text(5) },
  done: { g: int, n: int },
  resign: { g: int }, claim: { g: int },
  ping: { c: num, e: optional(num), h: optional(num) },
};

function parse(data, binary) {
  if (binary) return null;
  let message;
  try { message = JSON.parse(data); } catch { return null; }
  if (!message || typeof message !== 'object' || typeof message.t !== 'string' || !Object.hasOwn(SCHEMA, message.t)) return null;
  const fields = SCHEMA[message.t];
  if (Object.keys(message).some(key => key !== 't' && !Object.hasOwn(fields, key))) return null;
  return Object.entries(fields).every(([key, check]) => check(message[key])) ? message : null;
}

/* ---------- Giới hạn theo địa chỉ ---------- */
const visitors = new Map();           // ip -> { sockets, fails: {n, until}, creates: {n, until} }
const visitor = ip => visitors.get(ip) || visitors.set(ip, { sockets: 0, fails: null, creates: null }).get(ip);
const blocked = (ip, key, max) => { const c = visitor(ip)[key]; return !!c && c.until > now() && c.n >= max; };
function count(ip, key) {
  const entry = visitor(ip);
  if (!entry[key] || entry[key].until <= now()) entry[key] = { n: 0, until: now() + WINDOW };
  entry[key].n++;
}
setInterval(() => {
  for (const [ip, v] of visitors) {
    if (!v.sockets && !(v.fails?.until > now()) && !(v.creates?.until > now())) visitors.delete(ip);
  }
}, 60_000).unref();

// Sau proxy của Render, mọi kết nối đều đến từ proxy: lấy địa chỉ thật từ header do Cloudflare ghi đè.
// Ngoài Render không tin header nào, vì client tự đặt được.
// Thiếu cả hai thì tạm dùng X-Forwarded-For, để không gộp mọi người chơi vào chung một hạn mức của proxy.
const addressOf = request => (process.env.RENDER && (request.headers['cf-connecting-ip'] || request.headers['true-client-ip']
  || request.headers['x-forwarded-for']?.split(',')[0].trim())) || request.socket.remoteAddress || '?';

/* ---------- WebSocket ---------- */
const sockets = new WebSocketServer({ server, maxPayload: MAX_PACKET, perMessageDeflate: false });

sockets.on('connection', (ws, request) => {
  ws.on('error', () => {});           // gói quá cỡ, khung hỏng…: ws tự đóng kết nối
  ws.ip = addressOf(request);
  const entry = visitor(ws.ip);
  if (entry.sockets >= MAX_PER_IP) { ws.close(1008, 'Quá nhiều kết nối'); return; }
  entry.sockets++;
  ws.alive = true;
  ws.rtt = 0;
  let tokens = BURST, filled = now(), bad = 0;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('close', () => { entry.sockets--; disconnected(ws); });
  ws.on('message', (data, binary) => {
    if (ws.readyState !== 1) return;
    const t = now();
    tokens = Math.min(BURST, tokens + (t - filled) / 1000 * PER_SECOND);
    filled = t;
    if (--tokens < 0) { ws.close(1008, 'Gửi quá nhanh'); return; }
    const message = parse(data, binary);
    if (!message) {
      if (++bad > MAX_BAD) ws.close(1008, 'Dữ liệu không hợp lệ');
      return;
    }
    // Các lệnh còn lại chỉ có nghĩa khi đang ngồi trong một phòng.
    const needsRoom = !['create', 'join', 'resume', 'ping', 'leave'].includes(message.t);
    if (needsRoom && !ws.room) return;
    try { HANDLERS[message.t](ws, message, ws.room); } catch (error) { console.error('Lỗi xử lý tin', message.t, error); }
  });
});

// Phát hiện kết nối chết: trình duyệt tự trả lời ping của giao thức, kể cả khi tab bị ẩn.
setInterval(() => {
  for (const ws of sockets.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, HEARTBEAT).unref();

server.listen(PORT, '0.0.0.0', () => console.log(`Cờ Vua 3D đang chạy tại http://localhost:${server.address().port}`));
