/**
 * DON QUIXOTE — THE GIANTS OF LA MANCHA
 * Core game context + THE CONTRACT every module builds against.
 * ============================================================================
 *
 * No build step. Native ES modules. Every module lives flat in src/<name>.js and
 * is loaded by main.js with a guarded dynamic import: a missing/broken module is
 * skipped and the game keeps running on core fallbacks. So NEVER statically import
 * another gameplay module — talk to it only through `game` (below).
 * Allowed static imports: './three.js', './util.js', './game.js' (for helpers).
 *
 * MODULE SHAPE
 *   export default {
 *     name: 'sky',                 // must equal the file name
 *     init(game) {},               // may be async. Build objects, add to game.scene, subscribe to events.
 *     update(dt, game) {},         // every frame, in MODULES order. dt = scaled seconds (0 while paused).
 *   };
 *
 * UNITS / AXES
 *   Metres, seconds, radians. Y is up. Ground height = game.world.heightAt(x, z).
 *   Heading `yaw`: forward = (sin yaw, 0, cos yaw). An Object3D with rotation.y = yaw
 *   faces along that forward if the MODEL IS BUILT FACING +Z (nose toward +Z, up +Y).
 *   For a model facing +Z its LEFT side is +X and its RIGHT side is -X.
 *
 * STATES  game.state: 'loading' | 'title' | 'playing' | 'paused' | 'dead' | 'victory'
 *   game.setState(s) -> emits 'state' {from,to}.  game.startRun(chapter=0) resets and enters
 *   'playing' (emits 'run:start' {chapter}).  Simulate gameplay only when game.state === 'playing'
 *   (ambient animation — wind, sails, clouds, title camera — may run in any state).
 *
 * EVENTS  game.events.on(name, fn) / .off / .emit(name, payload)
 *   'state'          {from, to}
 *   'run:start'      {chapter}                     new run / retry: reset your module state
 *   'resize'         {w, h, aspect, portrait, dpr} canvas size in CSS px
 *   'quality'        {tier}                        0 low, 1 medium, 2 high
 *   'footfall'       {who, pos:Vector3, strength, hoof}   who: 'player' | 'sancho' | 'rival' | ...
 *   'lance:hit'      {enemy, weakPoint, point:Vector3, damage, speed, crit, killed}
 *   'lance:shatter'  {point:Vector3}
 *   'lance:restore'  {}
 *   'player:hurt'    {amount, kind, from:Vector3|null, blocked:boolean}
 *   'player:death'   {}
 *   'enemy:spawn'    {enemy}
 *   'enemy:death'    {enemy, pos:Vector3}
 *   'giant:transform'{enemy, pos}                  windmill starts turning into a giant
 *   'giant:step'     {pos, strength}               footstep impact (shake / dust / thud)
 *   'giant:slam'     {pos, radius}                 arm/fist slam shockwave
 *   'chapter:start'  {index, title, subtitle}
 *   'chapter:complete' {index}
 *   'wave:start'     {index, count}
 *   'score'          {points, total, pos:Vector3|null, label}
 *   'dialogue'       {speaker, text}
 *
 * SHARED STATE (all created here with safe defaults; owners overwrite / fill in)
 *   game.scene / camera / renderer        THREE objects (created by main.js)
 *   game.time (scaled seconds since boot), game.dt, game.rawDt, game.frame
 *   game.view     {w, h, aspect, portrait, dpr}
 *   game.quality  {tier, pixelRatio, shadowSize, density (0..1 foliage/particles), postfx}
 *   game.input    {steer, pace, lance, spur, shield, pause, any}       -> see createInput()
 *                 steer +1 = turn RIGHT = player.yaw DECREASES (yaw -= steer * rate * dt)
 *   game.world    {heightAt, normalAt, roadX, findHilltop, sunDir, wind, madness, madnessBase, ...}
 *   game.player   {pos, yaw, speed, hp, stamina, lance:{intact, couch, tip, base}, ...}  -> createPlayer()
 *   game.enemies  Enemy[]  (see ENEMY CONTRACT)
 *   game.spawners {type: (opts) => Enemy}   registered by enemy modules; call via game.spawn(type, opts)
 *   game.factories{horse, knight, windmill} model factories (see FACTORY CONTRACT)
 *   game.fx / game.audio / game.hud       service APIs with no-op defaults (see below)
 *   game.score, game.combo, game.best, game.chapter, game.stats
 *   game.debug    free-form bag for test hooks (game.debug.forceInput = {pace:1} overrides input)
 *
 * ENEMY CONTRACT (objects pushed with game.addEnemy(e); owner module updates them each frame)
 *   {
 *     type: 'giant' | 'soldier' | 'sheep' | 'shepherd' | 'rival',
 *     name: 'Briareus', isBoss: bool,
 *     alive: true, hp, maxHp,
 *     pos: Vector3 (ground point), radius (m, body cylinder the horse cannot ride through), height (m),
 *     madness: 0..1  (how strongly this enemy pulls the world into Quixote's vision; core takes the max),
 *     staggered: bool (optional — true while a giant kneels with its heart exposed), trampleable: bool (optional),
 *     vel: Vector3 (optional — combat adds closing speed),
 *     weakPoints: [{ id, pos: Vector3 (WORLD), radius, mult (damage multiplier), active: bool }],
 *     hazards:    [{ id, a: Vector3, b: Vector3 (WORLD capsule a->b), radius, damage, knock, active: bool, kind }],
 *     takeHit({ damage, point, weakPoint, speed, dir }) -> { damage, killed, shatter?:bool }   // called by combat.js
 *     dispose()                                   // remove meshes; called on run reset
 *   }
 *   Owner calls game.killEnemy(e) when hp <= 0 (emits 'enemy:death'), and game.removeEnemy(e) when the
 *   corpse is finally cleaned up. combat.js tests the player's lance tip against active weakPoints and
 *   the player's body against active hazards, and calls game.player.hurt().
 *
 * FACTORY CONTRACT (model modules only build visuals; they never read input or move themselves)
 *   game.factories.horse(opts)    opts {kind:'rocinante'|'charger'|'donkey', scale}
 *     -> { group, saddle: Object3D (attach a rider here), phase: 0..1 gait cycle,
 *          update(dt, {speed (m/s), turn (-1..1), rear (0..1), dead (bool)}),
 *          onFootfall: null | (hoofIndex, worldPos:Vector3, strength) => void, dispose() }
 *   game.factories.knight(opts)   opts {kind:'quixote'|'whiteMoon'|'sancho'}
 *     -> { group, lanceTip: Object3D, lanceBase: Object3D (read world positions from these),
 *          update(dt, {couch (0..1 lance lowered), shield (0..1), speed, turn, recoil (0..1), lanceIntact, dead}),
 *          dispose() }
 *   game.factories.windmill(opts) opts {scale, seed, ruined (bool)}
 *     -> { group, hub: Object3D (sail axle), sails: Object3D[4], tower: Object3D, cap: Object3D, height,
 *          update(dt, {sailSpeed (rad/s)}), dispose() }
 *   All models are built facing +Z, origin on the ground between the feet / at the tower base.
 *
 * SERVICES (no-op defaults here; the named module replaces the functions)
 *   game.fx.burst(kind, pos, opts)      fx.js     kind: 'dust'|'hoof'|'sparks'|'splinters'|'stone'|'wool'|'embers'|'canvas'
 *                                                 opts {count, dir:Vector3, speed, spread, scale, color}
 *   game.fx.shockwave(pos, radius, opts) fx.js
 *   game.fx.shake(amount 0..1, seconds)  camera.js
 *   game.fx.impact(strength 0..1)        render.js (chromatic kick / flash / radial blur)
 *   game.fx.slowmo(scale, seconds)       core (implemented here)
 *   game.fx.hitstop(seconds)             core (implemented here)
 *   game.audio.play(name, opts)          audio.js  names: 'hoof','lanceHit','lanceShatter','giantRoar','giantStep',
 *                                                  'giantSwing','giantSlam','giantFall','transform','hurt','block','sheep',
 *                                                  'whoosh','ui','chapter','death','victory','spur','lanceReady'
 *                                                  opts {pos:Vector3, volume, pitch}
 *   game.audio.unlock()                  audio.js  call inside a user gesture (hud/input do this)
 *   game.audio.setMuted(bool)            audio.js
 *   game.hud.toast(text, seconds)        hud.js
 *   game.hud.dialogue(speaker, text, seconds)
 *   game.hud.chapterCard(title, subtitle, seconds)
 *   game.hud.objective(text | null)
 *   game.hud.bossBar(name | null, fraction)
 *   game.hud.marker(id, pos:Vector3 | null, label)   world-space objective marker (null removes)
 *
 * PERFORMANCE BUDGET (iPhone Safari is the target): <= ~180 draw calls, <= ~450k triangles in view,
 *   instancing for anything repeated, zero per-frame allocations in update loops (reuse temp vectors),
 *   no synchronous shader compile spikes mid-fight where avoidable (create materials at init).
 */
import * as THREE from './three.js';
import { clamp, clamp01, damp, fbm2, noise2, smoothstep } from './util.js';

/** Init + update order. */
export const MODULES = [
  'input',
  'horse', 'knight', 'windmill',          // model factories
  'terrain', 'sky', 'vegetation', 'props',
  'player', 'sancho', 'giants', 'sheep', 'rival',
  'combat', 'director',
  'fx', 'camera', 'audio', 'hud', 'render',
];

// --------------------------------------------------------------------------- world shape (deterministic)
/** Meandering dirt road runs roughly along +Z. Returns the road centre X at a given Z. */
export function roadX(z) {
  return 34 * Math.sin(z * 0.0043) + 13 * Math.sin(z * 0.0127 + 1.7);
}

/** Ground height in metres. La Mancha: wide dry plain, long swells, occasional low hills. */
export function heightAt(x, z) {
  let h = fbm2(x * 0.0031, z * 0.0031, 4) * 13.0;
  h += fbm2(x * 0.021 + 40.0, z * 0.021 - 17.0, 2) * 0.9;
  const ridge = Math.max(0, noise2(x * 0.0017 + 9.1, z * 0.0017 - 3.3));
  h += ridge * ridge * 34.0;
  // calm, nearly flat country around the start so the first gallop is clean
  const flat = smoothstep(30, 240, Math.hypot(x, z));
  h *= 0.12 + 0.88 * flat;
  // the road is cut slightly into the land
  const rd = Math.abs(x - roadX(z));
  h -= (1 - smoothstep(2.5, 9, rd)) * 0.25;
  return h;
}

const _n = new THREE.Vector3();
/** Ground normal (returns a shared Vector3 unless `out` is given). */
export function normalAt(x, z, out = _n) {
  const e = 0.75;
  const hx = heightAt(x + e, z) - heightAt(x - e, z);
  const hz = heightAt(x, z + e) - heightAt(x, z - e);
  return out.set(-hx, 2 * e, -hz).normalize();
}

/** Highest sampled point within `radius` of (cx, cz). Returns {x, z, y}. Used to seat windmills on hills. */
export function findHilltop(cx, cz, radius = 80, steps = 9) {
  let best = { x: cx, z: cz, y: heightAt(cx, cz) };
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < steps; j++) {
      const x = cx + ((i / (steps - 1)) * 2 - 1) * radius;
      const z = cz + ((j / (steps - 1)) * 2 - 1) * radius;
      const y = heightAt(x, z);
      if (y > best.y) best = { x, z, y };
    }
  }
  return best;
}

// --------------------------------------------------------------------------- tiny event bus
function createEmitter() {
  const map = new Map();
  return {
    on(name, fn) { if (!map.has(name)) map.set(name, []); map.get(name).push(fn); return () => this.off(name, fn); },
    off(name, fn) { const a = map.get(name); if (!a) return; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    emit(name, payload) {
      const a = map.get(name); if (!a) return;
      for (let i = 0; i < a.length; i++) {
        try { a[i](payload); } catch (err) { console.error(`[event:${name}]`, err); }
      }
    },
  };
}

function createInput() {
  return {
    steer: 0,        // -1 (turn left) .. +1 (turn right)
    pace: 0,         // -1 (rein in / halt) .. +1 (gallop). 0 = keep an easy canter.
    lance: false,    // held: couch the lance (lowered, ready to strike)
    spur: false,     // held: sprint, drains stamina
    shield: false,   // held: raise shield
    pause: false,    // true for the frame pause was requested
    any: false,      // true for the frame any key / touch began (title / continue)
  };
}

function createPlayer(game) {
  const p = {
    pos: new THREE.Vector3(0, 0, 0),   // ground point under the horse
    vel: new THREE.Vector3(),
    yaw: 0,                            // heading, forward = (sin yaw, 0, cos yaw)
    speed: 0,                          // forward speed m/s
    cruiseSpeed: 9, maxSpeed: 15, sprintSpeed: 21,
    turn: 0,                           // -1..1 current lean / turn amount (for animation)
    hp: 100, maxHp: 100,
    stamina: 1,                        // 0..1
    alive: true,
    invuln: 0,                         // seconds of invulnerability left
    radius: 1.1, height: 2.7,
    gait: 'idle', gaitPhase: 0,
    shield: 0,                         // 0..1 raised amount
    stagger: 0,                        // 0..1 recoil after being struck (animation hint)
    lance: {
      intact: true,
      couch: 0,                        // 0 (upright) .. 1 (fully lowered)
      couched: false,                  // couch > 0.8 : the lance can strike
      tip: new THREE.Vector3(0, 1.7, 3.4),    // WORLD position of the lance point (player.js keeps current)
      base: new THREE.Vector3(0, 1.5, 0.4),   // WORLD position of the grip
      prevTip: new THREE.Vector3(0, 1.7, 3.4),
      length: 3.6,
    },
    object: null,                      // THREE.Group root of the visual (player.js)
    /** Damage the player. kind: 'swing' | 'slam' | 'stomp' | 'stone' | 'charge' | 'lance' | 'trample'. */
    hurt(amount, from = null, kind = 'hit') {
      if (!p.alive || p.invuln > 0 || game.state !== 'playing') return false;
      let blocked = false;
      if (p.shield > 0.6 && from) {
        // shield covers the front-left arc
        const dx = from.x - p.pos.x, dz = from.z - p.pos.z;
        const ang = Math.atan2(dx, dz) - p.yaw;
        const rel = Math.atan2(Math.sin(ang), Math.cos(ang));
        if (rel > -0.9 && rel < 2.2) blocked = true;
      }
      const dmg = blocked ? amount * 0.2 : amount;
      p.hp = Math.max(0, p.hp - dmg);
      p.invuln = blocked ? 0.35 : 0.9;
      p.stagger = blocked ? 0.4 : 1;
      game.combo = 0;
      game.stats.hitsTaken++;
      game.events.emit('player:hurt', { amount: dmg, kind, from, blocked });
      if (p.hp <= 0) {
        p.alive = false;
        game.events.emit('player:death', {});
        game.setState('dead');
      }
      return true;
    },
    heal(amount) { p.hp = Math.min(p.maxHp, p.hp + amount); },
    breakLance(point) {
      if (!p.lance.intact) return;
      p.lance.intact = false;
      game.stats.lancesBroken++;
      game.events.emit('lance:shatter', { point: point || p.lance.tip });
    },
    restoreLance() {
      if (p.lance.intact) return;
      p.lance.intact = true;
      game.events.emit('lance:restore', {});
    },
    reset() {
      p.pos.set(0, heightAt(0, 0), 0); p.vel.set(0, 0, 0); p.yaw = 0; p.speed = 0; p.turn = 0;
      p.hp = p.maxHp; p.stamina = 1; p.alive = true; p.invuln = 1.5; p.shield = 0; p.stagger = 0;
      p.lance.intact = true; p.lance.couch = 0; p.lance.couched = false;
    },
  };
  return p;
}

export function detectQuality(params) {
  const forced = params.get('q');
  const ua = navigator.userAgent || '';
  let coarse = false;
  try { coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches); } catch (e) { /* older webviews */ }
  const mobile = /iPhone|iPad|iPod|Android/i.test(ua) || (navigator.maxTouchPoints > 1 && /Mac/.test(ua)) || coarse;
  const mem = navigator.deviceMemory || 4;
  let tier = mobile ? 1 : 2;
  if (mobile && /iPhone|iPad|Mac/.test(ua)) tier = 2;       // modern Apple GPUs are strong; adaptive res protects us
  if (mem <= 2) tier = 0;
  if (forced !== null && forced !== '') tier = clamp(parseInt(forced, 10) || 0, 0, 2);
  return applyTier({ mobile }, tier);
}
export function applyTier(q, tier) {
  q.tier = tier;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  // Phones start a notch below native resolution: at 3x screens the extra pixels cost far more than they show.
  q.pixelRatio = Math.min(dpr, tier === 2 ? (q.mobile ? 1.5 : 2) : tier === 1 ? (q.mobile ? 1.25 : 1.5) : 1);
  q.shadowSize = tier === 2 ? 2048 : tier === 1 ? 1024 : 0;   // 0 = no shadows
  q.density = tier === 2 ? 1 : tier === 1 ? 0.6 : 0.3;
  q.postfx = tier >= 1;
  return q;
}

export function createGame(canvas) {
  const params = new URLSearchParams(location.search);
  const noop = () => {};
  const game = {
    THREE, canvas, params,
    renderer: null, scene: null, camera: null,
    time: 0, dt: 0, rawDt: 0, frame: 0, timeScale: 1, ready: false,
    state: 'loading',
    modules: {},                     // name -> loaded module object
    moduleStatus: {},                // name -> 'ok' | 'missing' | 'error: ...'
    events: createEmitter(),
    view: { w: 1, h: 1, aspect: 1, portrait: false, dpr: 1 },
    quality: detectQuality(params),
    input: createInput(),
    world: {
      heightAt, normalAt, roadX, findHilltop,
      sunDir: new THREE.Vector3(-0.55, 0.32, 0.77).normalize(),   // direction TOWARD the sun (sky.js owns)
      sunColor: new THREE.Color(1.0, 0.82, 0.6),
      fogColor: new THREE.Color(0.85, 0.76, 0.62),
      wind: new THREE.Vector2(0.8, 0.35),                         // XZ direction * strength (0..~1.5)
      madness: 0,                                                 // smoothed 0..1 — Quixote's vision bleeding into reality
      madnessBase: 0,                                             // director-set floor
      // windmill.js keeps this list of windmills standing in the landscape around the player:
      //   { id, pos: Vector3 (ground), mill: windmill instance | null, claimed: bool, ruined: bool }
      // giants.js "claims" a site when a giant is spawned there (the mill you saw on the hill IS the giant),
      // hides site.mill.group while the giant lives and sets site.ruined = true when it dies.
      windmillSites: [],
      // Solid scenery near the player: { x, z, r, owner } — each module adds/removes only its own entries.
      obstacles: [],
      sancho: null,                                               // sancho.js: { pos: Vector3, yaw }
      seed: parseInt(params.get('seed') || '1605', 10),
    },
    player: null,
    enemies: [],
    spawners: {},
    factories: {},
    score: 0, combo: 0, best: 0, chapter: 0,
    stats: { hits: 0, kills: 0, hitsTaken: 0, lancesBroken: 0, topSpeed: 0, bestHit: 0, time: 0 },
    debug: { forceInput: null },

    fx: {
      burst: noop, shockwave: noop, shake: noop, impact: noop,
      // NaN / undefined arguments are ignored: a NaN time scale would poison game.time for the whole session
      slowmo(scale, seconds) { if (!(scale >= 0) || !(seconds > 0)) return; game._slow.scale = scale; game._slow.t = Math.max(game._slow.t, seconds); },
      hitstop(seconds) { if (!(seconds > 0)) return; game._hitstop = Math.max(game._hitstop, seconds); },
    },
    audio: { play: noop, unlock: noop, setMuted: noop, muted: false },
    hud: { toast: noop, dialogue: noop, chapterCard: noop, objective: noop, bossBar: noop, marker: noop },

    _slow: { scale: 1, t: 0 }, _hitstop: 0,

    setState(next) {
      if (next === game.state) return;
      const from = game.state;
      game.state = next;
      game.events.emit('state', { from, to: next });
    },
    startRun(chapter = 0) {
      for (const e of game.enemies.slice()) { try { e.dispose && e.dispose(); } catch (err) { console.error(err); } }
      game.enemies.length = 0;
      game.score = 0; game.combo = 0; game.chapter = chapter;
      Object.assign(game.stats, { hits: 0, kills: 0, hitsTaken: 0, lancesBroken: 0, topSpeed: 0, bestHit: 0, time: 0 });
      game.world.madnessBase = 0; game.world.madness = 0;
      game._slow.t = 0; game._hitstop = 0; game.timeScale = 1;
      game.player.reset();
      game.setState('playing');
      game.events.emit('run:start', { chapter });
    },
    pause() { if (game.state === 'playing') game.setState('paused'); },
    resume() { if (game.state === 'paused') game.setState('playing'); },

    addScore(points, pos = null, label = '') {
      const total = Math.round(points * (1 + game.combo * 0.25));
      game.score += total;
      if (game.score > game.best) { game.best = game.score; try { localStorage.setItem('dq.best', String(game.best)); } catch (e) { /* storage may be unavailable */ } }
      game.events.emit('score', { points: total, total: game.score, pos, label });
      return total;
    },

    addEnemy(e) { game.enemies.push(e); game.events.emit('enemy:spawn', { enemy: e }); return e; },
    killEnemy(e) {
      if (!e.alive) return;
      e.alive = false; e.hp = 0;
      game.stats.kills++;
      game.events.emit('enemy:death', { enemy: e, pos: e.pos });
    },
    removeEnemy(e) { const i = game.enemies.indexOf(e); if (i >= 0) game.enemies.splice(i, 1); },
    spawn(type, opts = {}) {
      const fn = game.spawners[type];
      if (!fn) return null;
      try { return fn(opts); } catch (err) { console.error(`[spawn:${type}]`, err); return null; }
    },

    setQualityTier(tier) {
      tier = clamp(tier, 0, 2);
      if (tier === game.quality.tier) return;
      applyTier(game.quality, tier);
      game.events.emit('quality', { tier });
      if (game._applySize) game._applySize();
    },
    setPixelRatio(pr) {
      game.quality.pixelRatio = pr;
      if (game._applySize) game._applySize();
    },

    /** Called by main.js once per frame BEFORE module updates. Returns the scaled dt. */
    _tick(rawDt) {
      game.rawDt = rawDt;
      let scale = 1;
      if (game._slow.t > 0) { game._slow.t -= rawDt; scale = game._slow.scale; }
      game.timeScale = damp(game.timeScale, scale, scale < game.timeScale ? 30 : 6, rawDt);
      let dt = Math.min(rawDt, 1 / 20) * game.timeScale;
      if (game._hitstop > 0) { game._hitstop -= rawDt; dt *= 0.02; }
      if (game.state === 'paused' || game.state === 'loading') dt = 0;
      game.dt = dt;
      game.time += dt;
      game.frame++;
      // world madness follows the strongest source
      let target = game.world.madnessBase;
      for (let i = 0; i < game.enemies.length; i++) {
        const m = game.enemies[i].madness;
        if (m > target) target = m;
      }
      game.world.madness = damp(game.world.madness, clamp01(target), 1.6, dt);
      const p = game.player;
      if (game.state === 'playing') {
        game.stats.time += dt;
        if (p.invuln > 0) p.invuln -= dt;
        p.stagger = Math.max(0, p.stagger - dt * 1.6);
        if (p.speed > game.stats.topSpeed) game.stats.topSpeed = p.speed;
      }
      return dt;
    },
  };
  game.player = createPlayer(game);
  try { game.best = parseInt(localStorage.getItem('dq.best') || '0', 10) || 0; } catch (e) { game.best = 0; }
  return game;
}
