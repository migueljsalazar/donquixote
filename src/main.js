// Boot + main loop. Loads every module with a guarded dynamic import so one broken
// module can never take the game down. See game.js for the contract.
import * as THREE from './three.js';
import { createGame, MODULES } from './game.js';
import { clamp, damp, dampAngle } from './util.js';

const canvas = document.getElementById('game');
const bootEl = document.getElementById('boot');
const bootBar = document.getElementById('boot-bar');
const bootMsg = document.getElementById('boot-msg');
const game = createGame(canvas);
window.__game = game;

const MANUAL = game.params.get('manual') === '1';      // test harness drives the loop via __game.advance()
const AUTOSTART = game.params.get('autostart') === '1';
const errorCounts = {};

function reportError(name, err) {
  errorCounts[name] = (errorCounts[name] || 0) + 1;
  if (errorCounts[name] <= 3) console.error(`[module:${name}]`, err && err.stack ? err.stack : err);
  if (errorCounts[name] === 60) {
    console.error(`[module:${name}] disabled after repeated errors`);
    if (game.modules[name]) game.modules[name].update = null;
  }
}
game.reportError = reportError;

function fatal(msg) {
  if (bootMsg) bootMsg.textContent = msg;
  if (bootEl) bootEl.classList.add('fatal');
}

function applySize() {
  const w = Math.max(1, window.innerWidth), h = Math.max(1, window.innerHeight);
  const v = game.view;
  v.w = w; v.h = h; v.aspect = w / h; v.portrait = h > w; v.dpr = game.quality.pixelRatio;
  game.renderer.setPixelRatio(game.quality.pixelRatio);
  game.renderer.setSize(w, h, false);
  game.camera.aspect = v.aspect;
  game.camera.updateProjectionMatrix();
  game.events.emit('resize', { w, h, aspect: v.aspect, portrait: v.portrait, dpr: v.dpr });
}
game._applySize = applySize;

// ---------------------------------------------------------------- fallbacks (only used when a module is missing)
const fb = {};
function installFallbacks() {
  if (!game.modules.sky) {
    game.scene.background = new THREE.Color(0xcdb893);
    const hemi = new THREE.HemisphereLight(0xfff1d6, 0x6b5a3c, 0.9);
    const sun = new THREE.DirectionalLight(0xffd9a0, 2.2);
    sun.position.copy(game.world.sunDir).multiplyScalar(100);
    game.scene.add(hemi, sun);
  }
  if (!game.modules.terrain) {
    const geo = new THREE.PlaneGeometry(1200, 1200, 96, 96);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) pos.setY(i, game.world.heightAt(pos.getX(i), pos.getZ(i)));
    geo.computeVertexNormals();
    fb.ground = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: 0xa8935e }));
    game.scene.add(fb.ground);
  }
  if (!game.modules.player) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.7, 1.1, 2.3), new THREE.MeshLambertMaterial({ color: 0x6d5a45 }));
    body.position.y = 1.2;
    const rider = new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.0, 0.4), new THREE.MeshLambertMaterial({ color: 0x9aa3ad }));
    rider.position.y = 2.2;
    g.add(body, rider);
    game.scene.add(g);
    fb.player = g;
    game.player.object = g;
  }
}
function updateFallbacks(dt) {
  const p = game.player, inp = game.input;
  if (fb.player) {
    if (game.state === 'playing' && p.alive) {
      const target = inp.pace < -0.3 ? 0 : inp.spur ? p.sprintSpeed : p.cruiseSpeed + Math.max(0, inp.pace) * (p.maxSpeed - p.cruiseSpeed);
      p.speed = damp(p.speed, target, 1.5, dt);
      p.yaw -= inp.steer * dt * 1.4;
      p.pos.x += Math.sin(p.yaw) * p.speed * dt;
      p.pos.z += Math.cos(p.yaw) * p.speed * dt;
      p.pos.y = game.world.heightAt(p.pos.x, p.pos.z);
      p.lance.couch = damp(p.lance.couch, inp.lance ? 1 : 0, 10, dt);
      p.lance.couched = p.lance.couch > 0.8;
      p.lance.prevTip.copy(p.lance.tip);
      p.lance.tip.set(p.pos.x + Math.sin(p.yaw) * 3.4, p.pos.y + 1.7, p.pos.z + Math.cos(p.yaw) * 3.4);
      p.lance.base.set(p.pos.x, p.pos.y + 1.5, p.pos.z);
    }
    fb.player.position.copy(p.pos);
    fb.player.rotation.y = p.yaw;
  }
  if (fb.ground) { fb.ground.position.x = Math.round(p.pos.x / 100) * 0; }
  if (!game.modules.camera) {
    const cam = game.camera;
    const bx = p.pos.x - Math.sin(p.yaw) * 9, bz = p.pos.z - Math.cos(p.yaw) * 9;
    cam.position.x = damp(cam.position.x, bx, 4, game.rawDt);
    cam.position.z = damp(cam.position.z, bz, 4, game.rawDt);
    cam.position.y = damp(cam.position.y, Math.max(p.pos.y, game.world.heightAt(bx, bz)) + 3.6, 4, game.rawDt);
    cam.lookAt(p.pos.x + Math.sin(p.yaw) * 6, p.pos.y + 2, p.pos.z + Math.cos(p.yaw) * 6);
  }
  if (!game.modules.hud && !game.modules.director && game.state === 'title' && inp.any) game.startRun(0);
}

// ---------------------------------------------------------------- loop
function step(rawDt) {
  const dt = game._tick(rawDt);
  for (let i = 0; i < MODULES.length; i++) {
    const name = MODULES[i];
    const m = game.modules[name];
    if (m && m.update) {
      try { m.update(dt, game); } catch (err) { reportError(name, err); }
    }
    if (name === 'input' && game.debug.forceInput) Object.assign(game.input, game.debug.forceInput);
  }
  updateFallbacks(dt);
}
function render() {
  try {
    if (game.renderFrame) game.renderFrame();
    else game.renderer.render(game.scene, game.camera);
  } catch (err) {
    reportError('render', err);
    game.renderFrame = null;                      // fall back to the plain renderer
    try { game.renderer.setRenderTarget(null); game.renderer.render(game.scene, game.camera); } catch (e2) { /* give up this frame */ }
  }
}
let last = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const rawDt = clamp((now - last) / 1000, 0, 0.1);
  last = now;
  step(rawDt);
  render();
}
/** Test hook: advance the simulation n steps of dt seconds, then render one frame. */
game.advance = (n = 1, dt = 1 / 30) => {
  const t0 = performance.now();
  for (let i = 0; i < n; i++) step(dt);
  const t1 = performance.now();
  render();
  return { stepMs: (t1 - t0) / Math.max(1, n), renderMs: performance.now() - t1 };
};

// ---------------------------------------------------------------- boot
async function boot() {
  try {
    game.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, stencil: false, depth: true, powerPreference: 'high-performance' });
  } catch (err) {
    fatal('This device could not start WebGL. Try closing other tabs and reloading.');
    return;
  }
  game.renderer.outputColorSpace = THREE.SRGBColorSpace;
  game.renderer.toneMapping = THREE.ACESFilmicToneMapping;
  game.renderer.toneMappingExposure = 1.0;
  game.scene = new THREE.Scene();
  game.scene.fog = new THREE.FogExp2(game.world.fogColor.getHex(), 0.0021);
  game.camera = new THREE.PerspectiveCamera(58, 1, 0.3, 6000);
  game.camera.position.set(0, 4, -10);
  game.scene.add(game.camera);
  applySize();
  window.addEventListener('resize', applySize);
  window.addEventListener('orientationchange', () => setTimeout(applySize, 250));
  if (window.visualViewport) window.visualViewport.addEventListener('resize', applySize);

  // iOS: no page scroll / zoom / callouts while playing
  const stop = (e) => { if (e.cancelable) e.preventDefault(); };
  document.addEventListener('touchmove', stop, { passive: false });
  document.addEventListener('gesturestart', stop, { passive: false });
  document.addEventListener('contextmenu', stop);
  document.addEventListener('dblclick', stop, { passive: false });
  document.addEventListener('visibilitychange', () => { if (document.hidden) game.pause(); last = performance.now(); });
  // iOS only lets audio start inside touchend / click / keydown (not pointerdown), so unlock here as well.
  let lastUnlock = 0;
  const unlock = () => {
    const now = performance.now();
    if (now - lastUnlock < 800) return;
    lastUnlock = now;
    try { game.audio.unlock(); } catch (err) { reportError('audio', err); }
  };
  for (const type of ['touchend', 'click', 'keydown']) window.addEventListener(type, unlock, { capture: true, passive: true });

  let done = 0;
  for (const name of MODULES) {
    if (bootMsg) bootMsg.textContent = name;
    try {
      const mod = (await import(`./${name}.js`)).default;
      if (!mod || typeof mod !== 'object') throw new Error('module has no default export object');
      if (mod.init) await mod.init(game);
      game.modules[name] = mod;
      game.moduleStatus[name] = 'ok';
    } catch (err) {
      const missing = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|404/i.test(String(err && err.message));
      game.moduleStatus[name] = missing ? 'missing' : 'error: ' + (err && err.message);
      if (missing) console.warn(`[boot] module "${name}" not available — using fallback`);
      else console.error(`[module:${name}] init failed:`, err && err.stack ? err.stack : err);
    }
    done++;
    if (bootBar) bootBar.style.transform = `scaleX(${done / MODULES.length})`;
  }
  installFallbacks();
  game.ready = true;
  game.setState('title');
  if (bootEl) { if (MANUAL) bootEl.remove(); else { bootEl.classList.add('done'); setTimeout(() => bootEl.remove(), 900); } }
  if (AUTOSTART) game.startRun(parseInt(game.params.get('chapter') || '0', 10) || 0);
  if (!MANUAL) { last = performance.now(); requestAnimationFrame(frame); }
  else { step(1 / 60); render(); }
}
boot().catch((err) => { console.error('[boot] fatal', err); fatal('Something went wrong while loading. Please reload.'); });
