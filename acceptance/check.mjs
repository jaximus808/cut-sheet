#!/usr/bin/env node
// Cut Sheet acceptance checks. Run from the app's repo root (a ticket's worktree):
//   node /Users/jaxon/coding-project/cut-sheet-checks/check.mjs <open|seek|order|reopen|layout|png|keys|roundtrip|all>
// Each check starts the app with `npm start` on a free port and a fresh data folder, compares, and exits 0 only when
// everything matched. CONTRACT.md beside this file is what the app is held to. Written before the app exists, outside
// its repo, so no ticket can change how it is graded.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const STEPS = path.join(FIX, 'steps.mp4'), LONG = path.join(FIX, 'long.mp4');
const EXPECTED = JSON.parse(fs.readFileSync(path.join(FIX, 'expected.json'), 'utf8'));
const APP = process.cwd();
const PLAYWRIGHT = process.env.CUT_SHEET_PLAYWRIGHT || '/Users/jaxon/coding-project/claudevideo/node_modules/playwright-core/index.mjs';
const CHROME = process.env.CUT_SHEET_CHROME || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell');

let failures = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'}  ${what}`); if (!cond) failures++; return cond; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const near = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- the app ---- */
function freePort() {
  return new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
}
function installIfNeeded() {
  const pkg = path.join(APP, 'package.json');
  if (!fs.existsSync(pkg)) throw new Error(`no package.json in ${APP}: run this from the app's repo root`);
  const j = JSON.parse(fs.readFileSync(pkg, 'utf8'));
  const deps = Object.keys({ ...(j.dependencies || {}), ...(j.devDependencies || {}) });
  if (deps.length && !fs.existsSync(path.join(APP, 'node_modules'))) {
    console.log('..    npm install (dependencies listed, no node_modules)');
    const r = spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: APP, stdio: 'inherit' });
    if (r.status !== 0) throw new Error('npm install failed');
  }
}
async function startApp(data) {
  installIfNeeded();
  const port = await freePort();
  data = data || fs.mkdtempSync(path.join(os.tmpdir(), 'cut-sheet-data-'));
  const child = spawn('npm', ['start'], { cwd: APP, env: { ...process.env, PORT: String(port), CUT_SHEET_DATA: data }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = ''; child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`npm start exited (${child.exitCode}):\n${log.slice(-2000)}`);
    try { if ((await fetch(`${base}/api/health`)).ok) return { base, data, stop: () => stop(child), log: () => log }; } catch {}
    await sleep(250);
  }
  stop(child);
  throw new Error(`GET /api/health never answered 200 within 30 s:\n${log.slice(-2000)}`);
}
function stop(child) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} return sleep(400); }
async function api(app, method, url, body) {
  const r = await fetch(app.base + url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${url} answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const type = r.headers.get('content-type') || '';
  return type.includes('json') ? r.json() : Buffer.from(await r.arrayBuffer());
}

/* ---- pixels: PNGs decoded by the installed ffmpeg ---- */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { input: buf, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`ffmpeg could not decode the PNG: ${r.stderr}`);
  return { w, h, data: r.stdout };
}
/** The average colour of a 12 x 12 square centred on (x, y), away from the index box in the corner. */
function avg(img, x, y) {
  const s = [0, 0, 0]; let n = 0;
  for (let j = -6; j < 6; j++) for (let i = -6; i < 6; i++) {
    const o = ((Math.round(y) + j) * img.w + Math.round(x) + i) * 3;
    s[0] += img.data[o]; s[1] += img.data[o + 1]; s[2] += img.data[o + 2]; n++;
  }
  return s.map((v) => Math.round(v / n));
}
const colorOf = (movie, k) => EXPECTED[movie].colors[k];
const tc = (k, fps) => { const ff = k % fps, s = Math.floor(k / fps); const p = (n) => String(n).padStart(2, '0'); return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(ff)}`; };

/* ---- the checks ---- */
const CHECKS = {
  async open() {
    const app = await startApp();
    try {
      const m = await api(app, 'POST', '/api/open', { path: STEPS });
      ok(m.width === 320 && m.height === 180, `size ${m.width}x${m.height}, expected 320x180`);
      ok(Math.abs(m.fps - 24) < 0.01, `fps ${m.fps}, expected 24`);
      ok(m.frameCount === 96, `frameCount ${m.frameCount}, expected 96`);
      ok(Math.abs(m.duration - 4) < 0.05, `duration ${m.duration}, expected 4`);
      const l = await api(app, 'POST', '/api/open', { path: LONG });
      ok(l.frameCount === 140 && Math.abs(l.fps - 2) < 0.01, `long.mp4: ${l.frameCount} frames at ${l.fps} fps, expected 140 at 2`);
    } finally { await app.stop(); }
  },
  async seek() {
    const app = await startApp();
    try {
      await api(app, 'POST', '/api/open', { path: STEPS });
      for (const k of [0, 1, 2, 23, 24, 47, 48, 94, 95]) {
        const img = decodePng(await api(app, 'GET', `/api/frame/${k}.png`));
        const got = avg(img, img.w / 2, img.h / 2), want = colorOf('steps.mp4', k);
        ok(img.w === 320 && img.h === 180 && near(got, want, 14), `frame ${k}: ${img.w}x${img.h} rgb(${got}) expected rgb(${want})`);
      }
    } finally { await app.stop(); }
  },
  async order() {
    const app = await startApp();
    try {
      await api(app, 'POST', '/api/open', { path: STEPS });
      for (const f of [30, 5, 12, 40]) await api(app, 'POST', '/api/picks', { frame: f });
      let p = await api(app, 'GET', '/api/project');
      ok(same(p.picks, [30, 5, 12, 40]), `picks in the order marked: [${p.picks}], expected [30,5,12,40]`);
      p = await api(app, 'POST', '/api/picks/move', { from: 3, to: 0 });
      ok(same(p.picks, [40, 30, 5, 12]), `after moving position 3 to 0: [${p.picks}], expected [40,30,5,12]`);
      p = await api(app, 'DELETE', '/api/picks/2');
      ok(same(p.picks, [40, 30, 12]), `after removing position 2: [${p.picks}], expected [40,30,12]`);
      p = await api(app, 'GET', '/api/project');
      ok(same(p.picks, [40, 30, 12]) && p.source === STEPS, `project reads back: source ${p.source}, picks [${p.picks}]`);
    } finally { await app.stop(); }
  },
  async reopen() {
    let app = await startApp();
    const data = app.data;
    try {
      await api(app, 'POST', '/api/open', { path: STEPS });
      for (const f of [7, 2, 60]) await api(app, 'POST', '/api/picks', { frame: f });
      await api(app, 'POST', '/api/picks/move', { from: 2, to: 0 });
    } finally { await app.stop(); }
    app = await startApp(data);
    try {
      const p = await api(app, 'GET', '/api/project');
      ok(p.source === STEPS, `after a restart the source is ${p.source}`);
      ok(same(p.picks, [60, 7, 2]), `after a restart the picks are [${p.picks}], expected [60,7,2]`);
    } finally { await app.stop(); }
  },
  async layout() {
    const app = await startApp();
    try {
      await api(app, 'POST', '/api/open', { path: LONG });
      const picks = [121, 0, 119, 3, 139];  // 5 picks in 4 columns: a partial last row; 119/121 cross a minute
      for (const f of picks) await api(app, 'POST', '/api/picks', { frame: f });
      const L = await api(app, 'GET', '/api/sheet/layout?columns=4');
      ok(L.columns === 4 && L.cells.length === 5, `${L.cells.length} cells in ${L.columns} columns, expected 5 in 4`);
      ok(same(L.cells.map((c) => c.frame), picks), `cells in pick order: [${L.cells.map((c) => c.frame)}]`);
      for (const [i, c] of L.cells.entries()) ok(c.timecode === tc(c.frame, 2), `cell ${i} frame ${c.frame} timecode ${c.timecode}, expected ${tc(c.frame, 2)}`);
      const [a, b, , , e] = L.cells;
      ok(b.y === a.y && b.x > a.x, 'cells 0 and 1 share a row, left to right');
      ok(e.y > a.y && Math.abs(e.x - a.x) <= 1, 'cell 4 starts the second row under cell 0');
      ok(L.cells.every((c) => Math.abs(c.width / c.height - 16 / 9) < 0.03), 'every picture keeps the source aspect');
      ok(L.cells.every((c) => c.x >= 0 && c.y >= 0 && c.x + c.width <= L.width && c.y + c.height <= L.height), 'every cell is inside the sheet');
    } finally { await app.stop(); }
  },
  async png() {
    const app = await startApp();
    try {
      await api(app, 'POST', '/api/open', { path: STEPS });
      for (const f of [10, 11, 3, 95, 48]) await api(app, 'POST', '/api/picks', { frame: f });
      await api(app, 'POST', '/api/picks/move', { from: 4, to: 0 });   // [48, 10, 11, 3, 95]
      const out = path.join(app.data, 'check-sheet.png');
      const r = await api(app, 'POST', '/api/sheet/export', { columns: 4, path: out });
      ok(r.path === out && fs.existsSync(out), `export wrote ${r.path}`);
      const L = await api(app, 'GET', '/api/sheet/layout?columns=4');
      const img = decodePng(fs.readFileSync(out));
      ok(img.w === L.width && img.h === L.height, `png is ${img.w}x${img.h}, layout says ${L.width}x${L.height}`);
      for (const c of L.cells) {
        const got = avg(img, c.x + c.width / 2, c.y + c.height / 2), want = colorOf('steps.mp4', c.frame);
        ok(near(got, want, 16), `cell for frame ${c.frame}: rgb(${got}) expected rgb(${want})`);
      }
    } finally { await app.stop(); }
  },
  async keys() { await browserCheck(false); },
  async roundtrip() { await browserCheck(true); },
};

async function browserCheck(roundtrip) {
  const { chromium } = await import(PLAYWRIGHT);
  const app = await startApp();
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(app.base + '/');
    const idx = () => page.locator('[data-testid=frame-index]').innerText().then((s) => Number(s.trim()));
    const picks = () => page.locator('[data-testid=pick]').evaluateAll((els) => els.map((e) => Number(e.dataset.frame)));
    const press = async (key, n = 1) => { for (let i = 0; i < n; i++) await page.keyboard.press(key); await sleep(150); };
    await page.locator('[data-testid=open-path]').fill(STEPS);
    await page.locator('[data-testid=open-path]').press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-testid=frame-index]')?.textContent.trim() === '0', null, { timeout: 15000 });
    await page.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    if (!roundtrip) {
      await press('ArrowRight', 5); ok((await idx()) === 5, `ArrowRight x5: frame ${await idx()}, expected 5`);
      await press('ArrowLeft'); ok((await idx()) === 4, `ArrowLeft: frame ${await idx()}, expected 4`);
      await sleep(400);
      const shot = decodePng(await page.locator('[data-testid=viewer]').screenshot());
      const got = avg(shot, shot.w / 2, shot.h / 2), want = colorOf('steps.mp4', 4);
      ok(near(got, want, 24), `the viewer shows frame 4: rgb(${got}) expected rgb(${want})`);
      await press('m'); await press('ArrowRight', 3); await press('m');
      ok(same(await picks(), [4, 7]), `m, ArrowRight x3, m: picks [${await picks()}], expected [4,7]`);
      await press('Backspace');
      ok(same(await picks(), [4]), `Backspace: picks [${await picks()}], expected [4]`);
    } else {
      await press('ArrowRight', 10); await press('m'); await press('ArrowLeft', 7); await press('m'); await press('ArrowRight', 17); await press('m');
      ok(same(await picks(), [10, 3, 20]), `picks made with the keys: [${await picks()}], expected [10,3,20]`);
      await page.reload();
      await page.waitForSelector('[data-testid=pick]', { timeout: 15000 }).catch(() => {});
      ok(same(await picks(), [10, 3, 20]), `after a reload: [${await picks()}], expected [10,3,20]`);
      await page.locator('[data-testid=export]').click();
      await page.waitForSelector('[data-testid=export-path]', { timeout: 30000 });
      const out = (await page.locator('[data-testid=export-path]').innerText()).trim();
      ok(out === path.join(app.data, 'sheet.png') && fs.existsSync(out), `export wrote ${out}`);
      const L = await api(app, 'GET', '/api/sheet/layout?columns=4');
      const img = decodePng(fs.readFileSync(out));
      for (const c of L.cells) {
        const got = avg(img, c.x + c.width / 2, c.y + c.height / 2), want = colorOf('steps.mp4', c.frame);
        ok(near(got, want, 16), `sheet cell for frame ${c.frame}: rgb(${got}) expected rgb(${want})`);
      }
    }
  } finally { await browser.close(); await app.stop(); }
}

const name = process.argv[2];
const names = name === 'all' ? Object.keys(CHECKS) : [name];
if (!names.every((n) => CHECKS[n])) { console.error(`usage: check.mjs <${Object.keys(CHECKS).join('|')}|all>`); process.exit(2); }
for (const n of names) {
  console.log(`== ${n}  (app: ${APP})`);
  try { await CHECKS[n](); } catch (e) { ok(false, `${n}: ${e.message}`); }
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
