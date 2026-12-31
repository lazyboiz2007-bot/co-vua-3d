// Kiểm thử máy chủ bằng hai client WebSocket thật. Chạy: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Mỗi bài dùng một máy chủ riêng ở cổng ngẫu nhiên; các mốc thời gian rút ngắn bằng biến môi trường.
async function startServer(t, env = {}) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, RENDER: '', ...env, PORT: '0' } });
  let errors = '';
  child.stderr.on('data', d => { errors += d; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { const m = /localhost:(\d+)/.exec(d); if (m) resolve(Number(m[1])); });
    child.on('exit', () => reject(new Error('Máy chủ không chạy: ' + errors)));
  });
  const clients = [];
  t.after(() => {
    for (const c of clients) c.ws.terminate();
    child.kill();
    assert.equal(errors, '', 'máy chủ không được báo lỗi');
  });
  return {
    port,
    async client(options) {
      const c = await connect(port, options);
      clients.push(c);
      return c;
    },
  };
}

function connect(port, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}`, options);
    const inbox = [], waiting = [];
    const client = {
      ws,
      closed: new Promise(done => ws.on('close', code => done(code))),
      send: message => ws.send(typeof message === 'string' ? message : JSON.stringify(message)),
      // Lấy tin kế tiếp thuộc loại `type` (và thỏa `match`), bỏ qua các tin khác loại.
      next(type, match = () => true) {
        const i = inbox.findIndex(m => m.t === type && match(m));
        if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
        return new Promise((done, fail) => {
          const timer = setTimeout(() => fail(new Error(`Quá hạn chờ tin "${type}"`)), 5000);
          waiting.push({ type, match, done: m => { clearTimeout(timer); done(m); } });
        });
      },
      clear: () => { inbox.length = 0; },
    };
    ws.on('message', data => {
      const m = JSON.parse(data);
      const i = waiting.findIndex(w => w.type === m.t && w.match(m));
      if (i >= 0) waiting.splice(i, 1)[0].done(m);
      else inbox.push(m);
    });
    ws.on('open', () => resolve(client));
    ws.on('error', reject);
  });
}

// Tạo phòng có đủ chủ phòng và khách.
async function makeRoom(server, host = {}, guest = {}) {
  const A = await server.client(), B = await server.client();
  A.send({ t: 'create', name: 'An', theme: 'fire', ...host });
  const seatA = await A.next('seat');
  B.send({ t: 'join', code: seatA.code, name: 'Bình', theme: 'water', ...guest });
  const seatB = await B.next('seat');
  await A.next('room', m => !!m.seats[1]);
  await B.next('room');
  return { A, B, seatA, seatB, code: seatA.code };
}

async function startGame(room, kind = 'ready') {
  const { A, B } = room;
  A.clear(); B.clear();
  const message = kind === 'ready' ? { t: 'ready', v: true } : { t: 'rematch' };
  A.send(message); B.send(message);
  const game = await A.next('game');
  await B.next('game');
  // White = client cầm Trắng trong ván này
  Object.assign(room, { game, White: game.colors[0] === 'w' ? A : B, Black: game.colors[0] === 'w' ? B : A, n: 0 });
  return game;
}

async function play(room, ...moves) {
  for (const m of moves) {
    const [me, you] = room.n % 2 ? [room.Black, room.White] : [room.White, room.Black];
    me.send({ t: 'move', g: room.game.g, n: room.n, m });
    await me.next('ack', a => a.n === room.n);
    const got = await you.next('move', x => x.n === room.n);
    assert.equal(got.m, m);
    room.n++;
  }
}

const scores = async client => (await client.next('room', m => m.seats.some(s => s?.score > 0))).seats.map(s => s?.score);
const FOOLS_MATE = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];

test('trang, /health và đường dẫn lạ', async t => {
  const { port } = await startServer(t);
  const get = path => fetch(`http://localhost:${port}${path}`);
  const health = await get('/health');
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
  assert.match(await (await get('/')).text(), /<title>Cờ Vua 3D<\/title>/);
  assert.equal((await get('/rules.js')).status, 200);
  for (const path of ['/server.js', '/../server.js', '/__proto__', '/constructor']) {
    assert.equal((await get(path)).status, 404, path);
  }
});

test('tạo phòng, tham gia, báo lỗi mã', async t => {
  const server = await startServer(t);
  const { A, B, code } = await makeRoom(server);
  assert.match(code, /^\d{6}$/);
  const C = await server.client();
  C.send({ t: 'join', code: '12ab' });
  assert.match((await C.next('err')).msg, /6 chữ số|không tồn tại/);
  C.send({ t: 'join', code: code === '000000' ? '000001' : '000000' });
  assert.match((await C.next('err')).msg, /không tồn tại/);
  C.send({ t: 'join', code });
  assert.match((await C.next('err')).msg, /đầy/);
  A.clear(); B.clear();
});

test('chỉ chủ phòng chỉnh màu và giờ; đổi thì cả hai bỏ sẵn sàng', async t => {
  const server = await startServer(t);
  const { A, B } = await makeRoom(server);
  A.send({ t: 'ready', v: true });
  await B.next('room', m => m.seats[0].ready);
  B.send({ t: 'set', minutes: 30 });
  assert.equal((await B.next('room', m => m.seats[0].ready)).minutes, 10);
  A.send({ t: 'set', minutes: 5, color: 'b' });
  const room = await B.next('room', m => m.minutes === 5);
  assert.equal(room.color, 'b');
  assert.ok(room.seats.every(s => !s.ready));
});

test('nước đi sai bị từ chối, nước đúng được chuyển tiếp', async t => {
  const server = await startServer(t);
  const room = await makeRoom(server);
  await startGame(room);
  const { White, Black } = room;
  Black.send({ t: 'move', g: 1, n: 0, m: 'e7e5' });
  assert.equal((await Black.next('game')).rejected, 'Chưa đến lượt');
  for (const [m, why] of [['e2e5', 'Sai luật'], ['zz', 'Nước đi không hợp lệ']]) {
    White.send({ t: 'move', g: 1, n: 0, m });
    const state = await White.next('game');
    assert.equal(state.rejected, why);
    assert.deepEqual(state.moves, []);
  }
  White.send({ t: 'move', g: 1, n: 5, m: 'e2e4' });
  assert.equal((await White.next('game')).rejected, 'Sai thứ tự nước đi');
  await play(room, 'e2e4', 'e7e5');
});

test('đồng hồ chỉ chạy sau khi bên đến lượt báo diễn xong, hoặc hết trần chờ', async t => {
  const server = await startServer(t, { DONE_CAP: '700' });
  const room = await makeRoom(server);
  await startGame(room);
  const { White, Black } = room;
  White.send({ t: 'done', g: 1, n: 0 });
  assert.equal((await Black.next('clock')).c[2], 'w');
  White.clear(); Black.clear();
  White.send({ t: 'move', g: 1, n: 0, m: 'e2e4' });
  assert.equal((await Black.next('move')).c[2], 0, 'nhận nước đi thì cả hai đồng hồ dừng');
  const started = performance.now();
  assert.equal((await Black.next('clock')).c[2], 'b', 'không ai báo thì hết trần chờ vẫn chạy');
  assert.ok(performance.now() - started > 550);
});

test('hết giờ do máy chủ quyết, cộng điểm bên thắng', async t => {
  const server = await startServer(t, { MINUTE_MS: '800', DONE_CAP: '100' });
  const room = await makeRoom(server);
  room.A.send({ t: 'set', minutes: 1 });
  await startGame(room);
  const over = await room.Black.next('over');
  assert.equal(over.w, 'b');
  assert.equal(over.r, 'Trắng hết giờ');
  assert.equal(over.c[0], 0);
  assert.deepEqual(await scores(room.A), [0, 1]);
});

test('đầu hàng, tái đấu đổi màu, tỷ số đi theo người', async t => {
  const server = await startServer(t);
  const room = await makeRoom(server);
  const first = await startGame(room);
  assert.deepEqual(first.colors, ['w', 'b']);
  room.A.send({ t: 'resign', g: 1 });
  assert.equal((await room.B.next('over')).r, 'Trắng đầu hàng');
  assert.deepEqual(await scores(room.A), [0, 1]);
  room.A.send({ t: 'rematch' });
  await room.B.next('room', m => m.seats[0].rematch);
  const second = await startGame(room, 'rematch');
  assert.deepEqual(second.colors, ['b', 'w']);
  assert.equal(second.g, 2);
  room.White.send({ t: 'resign', g: 2 });             // khách đang cầm Trắng đầu hàng
  await room.A.next('over');
  const after = await room.B.next('room', m => m.seats[0].score > 0);
  assert.deepEqual(after.seats.map(s => s.score), [1, 1]);
});

test('chiếu hết', async t => {
  const server = await startServer(t);
  const room = await makeRoom(server);
  await startGame(room);
  await play(room, ...FOOLS_MATE);
  const over = await room.White.next('over');
  assert.equal(over.w, 'b');
  assert.equal(over.r, 'Chiếu hết');
});

test('yêu cầu hòa (lặp 3 lần), mỗi người 0,5', async t => {
  const server = await startServer(t);
  const room = await makeRoom(server);
  await startGame(room);
  room.White.send({ t: 'claim', g: 1 });             // chưa đủ điều kiện: bị bỏ qua
  await play(room, 'g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1', 'f6g8');
  room.Black.send({ t: 'claim', g: 1 });             // không phải lượt mình: bị bỏ qua
  room.White.send({ t: 'claim', g: 1 });
  const over = await room.Black.next('over');
  assert.equal(over.w, null);
  assert.match(over.r, /3 lần/);
  assert.deepEqual(await scores(room.A), [0.5, 0.5]);
});

test('mỗi người một chủ đề, gắn đúng theo màu ở cả hai máy', async t => {
  const server = await startServer(t);
  const room = await makeRoom(server, { theme: 'hell' }, { theme: 'alien' });
  room.A.send({ t: 'ready', v: true }); room.B.send({ t: 'ready', v: true });
  const [a, b] = [await room.A.next('game'), await room.B.next('game')];
  assert.deepEqual(a.themes, { w: 'hell', b: 'alien' });
  assert.deepEqual(b.themes, a.themes);
  room.A.send({ t: 'resign', g: 1 });
  await room.A.next('over');
  assert.deepEqual((await startGame(room, 'rematch')).themes, { w: 'alien', b: 'hell' });
});

test('rớt mạng rồi vào lại đúng ghế, nhận đủ lịch sử', async t => {
  const server = await startServer(t);
  const room = await makeRoom(server);
  await startGame(room);
  await play(room, 'e2e4', 'd7d5');
  room.B.ws.terminate();
  const gone = await room.A.next('room', m => m.seats[1] && !m.seats[1].on);
  assert.ok(gone.seats[1].away > 55_000);
  const wrong = await server.client();
  wrong.send({ t: 'resume', code: room.code, token: 'sai' });
  assert.equal((await wrong.next('err')).on, 'resume');
  const back = await server.client();
  back.send({ t: 'resume', code: room.code, token: room.seatB.token });
  assert.equal((await back.next('room', m => m.seats[1].on)).you, 1);
  const state = await back.next('game');
  assert.deepEqual(state.moves, ['e2e4', 'd7d5']);
  assert.equal(state.over, null);
});

test('vắng quá hạn trong ván thì bị xử thua', async t => {
  const server = await startServer(t, { AWAY_LIMIT: '1000' });
  const room = await makeRoom(server);
  await startGame(room);
  room.B.ws.terminate();
  const over = await room.A.next('over');
  assert.equal(over.w, 'w');
  assert.match(over.r, /Khách mất kết nối/);
});

test('rời phòng: khách rời giữa ván bị thua; chủ phòng rời thì đóng phòng', async t => {
  const server = await startServer(t);
  const room = await makeRoom(server);
  await startGame(room);
  room.B.send({ t: 'leave' });
  assert.equal((await room.A.next('over')).r, 'Khách đã rời phòng');
  const empty = await room.A.next('room', m => !m.seats[1]);
  assert.equal(empty.seats[0].score, 1);
  assert.equal(empty.started, false);
  const C = await server.client();
  C.send({ t: 'join', code: room.code });
  await C.next('seat');
  room.A.send({ t: 'leave' });
  assert.match((await C.next('gone')).msg, /đã đóng/);
});

test('phòng không còn ai bị xóa', async t => {
  const server = await startServer(t, { EMPTY_LIMIT: '500' });
  const room = await makeRoom(server);
  room.A.ws.terminate(); room.B.ws.terminate();
  await sleep(1200);
  const C = await server.client();
  C.send({ t: 'resume', code: room.code, token: room.seatA.token });
  assert.equal((await C.next('err')).on, 'resume');
});

test('gói tin sai kích thước, kiểu, tần suất', async t => {
  const server = await startServer(t);
  const big = await server.client();
  big.send({ t: 'create', name: 'x'.repeat(4000) });
  assert.equal(await big.closed, 1009);

  const junk = await server.client();
  for (const bad of ['', 'null', '[]', 'abc', '{"t":"__proto__"}', '{"t":"move"}', '{"t":"set","name":{}}',
    '{"t":"create","admin":1}', '{"t":"ping","c":"x"}', '{"t":"join","code":123456}', '{"t":5}']) junk.send(bad);
  assert.equal(await junk.closed, 1008);

  const flood = await server.client();
  for (let i = 0; i < 200; i++) flood.send({ t: 'ping', c: i });
  assert.equal(await flood.closed, 1008);

  const fine = await server.client();                 // máy chủ vẫn sống; tên được cắt còn 20 ký tự, bỏ ký tự điều khiển
  fine.send({ t: 'create', name: 'a\u0000b' + 'c'.repeat(60) });
  assert.equal((await fine.next('room')).seats[0].name, 'ab' + 'c'.repeat(18));
});

test('giới hạn số lần thử mã phòng', async t => {
  const server = await startServer(t);
  const { code } = await makeRoom(server);
  const wrong = code === '000000' ? '000001' : '000000';
  const C = await server.client();
  for (let i = 0; i < 9; i++) {                       // makeRoom không tính; 9 lần sai + 1 lần nữa là đủ 10
    C.send({ t: 'join', code: wrong });
    assert.match((await C.next('err')).msg, /không tồn tại/);
  }
  C.send({ t: 'join', code });                        // lần thứ 10: phòng đầy
  assert.match((await C.next('err')).msg, /đầy/);
  const D = await server.client();                    // đổi kết nối không xóa được giới hạn
  D.send({ t: 'join', code: wrong });
  assert.match((await D.next('err')).msg, /quá nhiều lần/);
});

test('trên Render thì tính giới hạn theo địa chỉ thật trong header', async t => {
  const server = await startServer(t, { RENDER: 'true' });
  const from = ip => ({ headers: { 'cf-connecting-ip': ip } });
  for (let i = 0; i < 20; i++) await server.client(from('1.1.1.1'));
  assert.equal(await (await server.client(from('1.1.1.1'))).closed, 1008);
  const other = await server.client(from('2.2.2.2'));
  other.send({ t: 'create' });
  await other.next('seat');
});

test('giới hạn kết nối cùng lúc từ một địa chỉ', async t => {
  const server = await startServer(t);
  for (let i = 0; i < 20; i++) await server.client();
  const extra = await server.client();
  assert.equal(await extra.closed, 1008);
});
