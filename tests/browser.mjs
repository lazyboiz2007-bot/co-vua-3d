// Kiểm thử giao diện bằng hai cửa sổ Chromium. Không bắt buộc; cần cài thêm Playwright:
//   npm install --no-save playwright && npx playwright install chromium && npm run test:browser
// Trang tải Three.js từ cdn.jsdelivr.net nên máy cần có mạng. Ảnh chụp lưu ở tests/anh/.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));
const SHOTS = fileURLToPath(new URL('./anh/', import.meta.url));
mkdirSync(SHOTS, { recursive: true });

let server, port = 0, failures = 0;
const errors = [];
const check = (name, ok, extra = '') => {
  console.log(ok ? 'ĐẠT ' : 'LỖI ', name, extra);
  if (!ok) failures++;
};

function startServer() {
  server = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(port), RENDER: '' } });
  server.stderr.pipe(process.stderr);
  return new Promise(resolve => server.stdout.on('data', d => {
    const m = /localhost:(\d+)/.exec(d);
    if (m) { port = Number(m[1]); resolve(); }
  }));
}
const stopServer = () => new Promise(resolve => { server.on('exit', resolve); server.kill(); });

async function openWindow(browser, tag) {
  const context = await browser.newContext({ viewport: { width: 900, height: 620 } });
  // CDN_DIR: dùng bản sao thư viện trên đĩa khi máy kiểm thử không ra được CDN.
  if (process.env.CDN_DIR) {
    await context.route('https://cdn.jsdelivr.net/**', route => {
      const [name, ...rest] = route.request().url().split('cdn.jsdelivr.net/npm/')[1].split('/');
      return route.fulfill({ path: `${process.env.CDN_DIR}/${name.split('@')[0]}/${rest.join('/')}`,
        contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' } });
    });
  }
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(`${tag}: ${e.message}`));
  await page.goto(`http://localhost:${port}`);
  await page.waitForFunction('window.chessGame', null, { timeout: 90_000 });
  return page;
}

const until = (page, expression, timeout = 40_000) => page.waitForFunction(expression, null, { timeout });
const textOf = (page, id) => page.evaluate(i => document.getElementById(i).textContent, id);

async function move(page, n, uci) {
  await until(page, `chessGame.match.state === 'playing' && chessGame.match.rules.moves.length === ${n}
    && !chessGame.director.busy && chessGame.match.canLocalMove(chessGame.match.rules.turn)`);
  await page.evaluate(u => { chessGame.match.submit({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); }, uci);
}

await startServer();
const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
try {
  const A = await openWindow(browser, 'A'), B = await openWindow(browser, 'B');
  const NAME = '<img src=x>';
  for (const [page, name] of [[A, 'An'], [B, NAME]]) {
    await page.click('[data-go=friend]');
    await page.fill('#netName', name);
  }

  // Máy chủ đang tắt (như khi gói miễn phí đang ngủ): phải báo và tự nối lại.
  await stopServer();
  await A.click('#netCreate');
  await until(A, "document.getElementById('netError').textContent.includes('Đang đánh thức máy chủ')", 15_000);
  check('hiện "Đang đánh thức máy chủ..."', true);
  await startServer();
  await until(A, "/^\\d{6}$/.test(document.getElementById('roomCode').textContent)", 20_000);
  check('máy chủ dậy thì tự tạo phòng, không cần bấm lại', true);

  const code = await textOf(A, 'roomCode');
  await B.fill('#netCode', code);
  await B.click('#netJoin');
  await B.waitForSelector('#roomReady', { state: 'visible' });
  await A.selectOption('#netTheme', 'fire');
  await B.selectOption('#netTheme', 'water');
  await A.waitForTimeout(800);
  const slots = await textOf(A, 'slots');
  check('tên có thẻ HTML hiện nguyên dạng chữ', slots.includes(NAME)
    && await A.evaluate("document.querySelectorAll('#slots img').length") === 0);
  check('phòng chờ thấy chủ đề của nhau', slots.includes('Lửa') && slots.includes('Nước'));
  await A.screenshot({ path: SHOTS + 'phong-cho.png' });

  await A.click('#roomReady');
  await B.click('#roomReady');
  for (const page of [A, B]) {
    await until(page, "chessGame.match.state === 'playing' && document.body.classList.contains('online')");
    await page.evaluate(() => {             // ghi lại chủ đề nào được gọi ra diễn
      const director = chessGame.director, speak = director.speak.bind(director);
      window.__spoke = [];
      director.speak = (timeline, theme) => { window.__spoke.push(theme.id); return speak(timeline, theme); };
    });
  }

  const expected = { w: 'fire', b: 'water' };
  let ok = true;
  const moves = ['b1c3', 'b8c6', 'e2e4', 'e7e5', 'g1e2', 'g8e7'];
  for (const [n, uci] of moves.entries()) {
    for (const page of [A, B]) await page.evaluate(() => { window.__spoke = []; });
    await move(n % 2 ? B : A, n, uci);
    for (const page of [A, B]) {
      await until(page, `chessGame.match.rules.moves.length === ${n + 1}`);
      const first = await page.evaluate('window.__spoke[0]');
      if (first !== expected[n % 2 ? 'b' : 'w']) { ok = false; console.log('  nước', n + 1, 'diễn bằng', first); }
    }
  }
  check('hiệu ứng nước đi theo chủ đề người đi, ở cả hai máy', ok);

  const dressed = page => page.evaluate(() => [...chessGame.decor.entries.values()]
    .filter(e => e.theme).map(e => `${e.id}:${chessGame.match.view.objects.get(e.id).userData.color}:${e.theme.id}`).sort());
  await A.waitForTimeout(2500);
  const [a, b] = [await dressed(A), await dressed(B)];
  const owners = new Set(a.map(x => x.split(':')[1]));
  check('khiên theo chủ đề của chủ quân, giống nhau ở hai máy', owners.size === 2
    && a.every(x => x.endsWith(expected[x.split(':')[1]])) && a.join() === b.join(), `${a.length} quân có trang trí`);
  await A.screenshot({ path: SHOTS + 'van-may-A.png' });
  await B.screenshot({ path: SHOTS + 'van-may-B.png' });

  // Deploy hoặc restart: máy chủ mất phòng.
  await stopServer();
  await until(A, "document.getElementById('netNotice').textContent.includes('Đang đánh thức máy chủ')", 15_000);
  check('mất máy chủ giữa ván: có thông báo', true);
  await startServer();
  for (const page of [A, B]) {
    await until(page, "document.getElementById('netError').textContent.includes('Phòng không còn')", 20_000);
  }
  check('máy chủ khởi động lại: báo mất phòng, quay về màn tạo phòng', await A.isVisible('#netCreate'));
} catch (error) {
  check('chạy hết bài', false, error.message);
} finally {
  check('không có lỗi JavaScript', errors.length === 0, errors.join(' | '));
  await browser.close();
  server.kill();
}
process.exit(failures ? 1 : 0);
