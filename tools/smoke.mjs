// Headless smoke test / screenshot harness (Playwright + software WebGL).
//
//   node tools/smoke.mjs [options]
//     --out <dir>        where screenshots go            (default test-out/<pid>)
//     --portrait         390x844 instead of 844x390
//     --size WxH         custom viewport
//     --dpr <n>          device scale factor             (default 1)
//     --shots <n>        number of screenshots           (default 2)
//     --steps <n>        sim steps between screenshots   (default 45)
//     --dt <sec>         sim step                        (default 0.0333)
//     --q <0|1|2>        quality tier                    (default 1)
//     --query "a=b&c=d"  extra URL params (autostart=1 is on by default; pass --title to stay on the title screen)
//     --title            do not autostart
//     --input '{"pace":1,"steer":0.2,"lance":true}'   forced input for the whole run
//     --eval "js"        run in the page after boot (e.g. "__game.spawn('giant',{})")
//     --script file.mjs  default export async ({page, advance, shot, evaluate}) => {}  for custom scenarios
//
// The page runs with ?manual=1: time only advances through __game.advance(steps, dt), so results are
// deterministic and independent of how slow software rendering is. Prints a JSON report; exit code 1 on errors.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 && i + 1 < args.length ? args[i + 1] : def; };
const flag = (name) => args.includes('--' + name);

const outDir = path.resolve(opt('out', path.join('test-out', String(process.pid))));
fs.mkdirSync(outDir, { recursive: true });
let [vw, vh] = flag('portrait') ? [390, 844] : [844, 390];
if (opt('size')) [vw, vh] = opt('size').split('x').map(Number);
const dpr = parseFloat(opt('dpr', '1'));
const shots = parseInt(opt('shots', '2'), 10);
const steps = parseInt(opt('steps', '45'), 10);
const dt = parseFloat(opt('dt', '0.0333'));
const q = opt('q', '1');
const extra = opt('query', '');
const forced = opt('input', '');
const evalJs = opt('eval', '');
const scriptFile = opt('script', '');

// ---- at most 4 browsers at once across all agents sharing this machine
const LOCK_DIR = path.join(os.tmpdir(), 'dq-smoke-locks');
fs.mkdirSync(LOCK_DIR, { recursive: true });
const SLOTS = 4, STALE_MS = 240000;
async function acquire() {
  const t0 = Date.now();
  for (;;) {
    for (let i = 0; i < SLOTS; i++) {
      const dir = path.join(LOCK_DIR, 'slot-' + i);
      try { fs.mkdirSync(dir); return dir; } catch (e) {
        try { if (Date.now() - fs.statSync(dir).mtimeMs > STALE_MS) fs.rmdirSync(dir); } catch (e2) { /* raced */ }
      }
    }
    if (Date.now() - t0 > 300000) throw new Error('timed out waiting for a browser slot');
    await new Promise((r) => setTimeout(r, 400 + Math.random() * 600));
  }
}

const report = { ok: false, errors: [], warnings: [], modules: {}, shots: [], state: null };
let slot = null, browser = null, srv = null;
const hardTimeout = setTimeout(() => { report.errors.push('harness hard timeout (200s)'); finish(1); }, 200000);

function finish(code) {
  clearTimeout(hardTimeout);
  try { if (slot) fs.rmdirSync(slot); } catch (e) { /* ignore */ }
  report.ok = report.errors.length === 0;
  console.log(JSON.stringify(report, null, 1));
  Promise.resolve(browser && browser.close()).catch(() => {}).finally(() => { if (srv) srv.server.close(); process.exit(code); });
}

try {
  slot = await acquire();
  srv = await startServer(0);
  browser = await chromium.launch({
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: dpr, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    const t = m.type();
    const text = m.text();
    if (t === 'error') { if (!/favicon|fonts\.g|net::ERR_/.test(text)) report.errors.push(text.slice(0, 1500)); }
    else if (t === 'warning') { if (report.warnings.length < 25) report.warnings.push(text.slice(0, 300)); }
  });
  page.on('pageerror', (e) => report.errors.push('pageerror: ' + String(e && e.stack || e).slice(0, 1500)));

  const params = ['manual=1', 'q=' + q, 'seed=1605'];
  if (!flag('title')) params.push('autostart=1');
  if (extra) params.push(extra);
  await page.goto(`http://127.0.0.1:${srv.port}/?${params.join('&')}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__game && window.__game.ready, null, { timeout: 90000 });

  const advance = (n = steps, d = dt) => page.evaluate(([n, d]) => window.__game.advance(n, d), [n, d]);
  const evaluate = (fn, arg) => page.evaluate(fn, arg);
  let shotIndex = 0;
  const shot = async (name) => {
    const file = path.join(outDir, `${name || 'shot-' + shotIndex}.png`);
    shotIndex++;
    await page.screenshot({ path: file });
    report.shots.push(file);
    return file;
  };

  if (forced) await page.evaluate((f) => { window.__game.debug.forceInput = JSON.parse(f); }, forced);
  if (evalJs) await page.evaluate(evalJs);

  if (scriptFile) {
    const mod = await import(path.resolve(scriptFile));
    await mod.default({ page, advance, shot, evaluate, report });
  } else {
    const timings = [];
    for (let i = 0; i < shots; i++) {
      timings.push(await advance(steps, dt));
      await shot();
    }
    report.timing = timings[timings.length - 1];
  }

  Object.assign(report, await page.evaluate(() => {
    const g = window.__game, info = g.renderer.info;
    return {
      modules: g.moduleStatus,
      state: g.state,
      stats: {
        time: +g.time.toFixed(2), frame: g.frame, enemies: g.enemies.length, score: g.score, madness: +g.world.madness.toFixed(2),
        drawCalls: info.render.calls, triangles: info.render.triangles, geometries: info.memory.geometries, textures: info.memory.textures,
        player: { x: +g.player.pos.x.toFixed(1), y: +g.player.pos.y.toFixed(1), z: +g.player.pos.z.toFixed(1), speed: +g.player.speed.toFixed(1), hp: g.player.hp, lance: g.player.lance.intact, gait: g.player.gait },
      },
    };
  }));
  finish(report.errors.length ? 1 : 0);
} catch (err) {
  report.errors.push('harness: ' + String(err && err.stack || err).slice(0, 1500));
  finish(1);
}
