// Cinematic chase camera. Owns game.camera's transform + FOV every frame and implements game.fx.shake().
//
// Layers, evaluated every frame:
//   1. CHASE RIG   spring arm behind the rider (lagged yaw, charge cam over the lance shoulder,
//                  colossus framing near giants, portrait compensation, terrain safety).
//   2. CINE SHOT   title orbit / run intro sweep / chapter side-track / kill-cam / death / victory,
//                  blended over the chase rig with weight `cine.w` in polar space around the rider,
//                  so transitions swing AROUND the horse instead of cutting through it.
//   3. SHAKE       trauma model (shake = trauma^2) with smooth noise + a sprung FOV punch on crits.
//
// Provides: game.fx.shake(amount, seconds), game.cameraRig {mode, yaw, pitch, fov}, game.debug.cam {freeze}.
import * as THREE from './three.js';
import { clamp, clamp01, lerp, damp, dampAngle, angleDiff, smoothstep, noise2, easeInOutCubic, TAU } from './util.js';

const DEG = Math.PI / 180;
const MIN_GROUND = 0.7;                 // camera never closer than this to the terrain

// ---- chase rig tuning (metres / degrees)
const BOOM = 6.8, HEIGHT = 3.0, LOOK_AHEAD = 9, LOOK_UP = 1.9;
const CHARGE_BOOM = 4.5, CHARGE_HEIGHT = 2.45, CHARGE_SIDE = 1.1;
const GIANT_RANGE = 140, GIANT_BOOM = 12, GIANT_HEIGHT = 1.9;
const FOV_REST = 58, FOV_GALLOP = 66, FOV_SPRINT = 74;
const PORTRAIT_SCALE = 1.35, PORTRAIT_AHEAD = 14, MIN_HFOV = 46, MAX_VFOV = 95;

// ---- smoothed chase state
const S = {
  yaw: 0, anchorY: 0, charge: 0, giantW: 0, fov: FOV_REST, portrait: 0, snap: true,
  pos: new THREE.Vector3(0, 4, -10), look: new THREE.Vector3(0, 2, 8), giantPt: new THREE.Vector3(),
  giantDist: 1e9,
  stag: 0, heartPt: new THREE.Vector3(),   // staggered-giant framing weight + smoothed heart position
};
// ---- cinematic layer
const cine = {
  kind: 'title',          // which shot supplies the cine pose
  w: 1,                   // blend weight over the chase rig
  t: 0, dur: 0,           // timed shots (intro / chapter / kill)
  timed: false, skipping: false, intro: false,
  orbit0: 0,              // bearing the death / victory orbit starts from
  clock: 0,               // orbit clock (unscaled seconds)
  side: 1,                // which flank the chapter shot tracks from
  focus: null,            // kill-cam subject (enemy)
  pos: new THREE.Vector3(), look: new THREE.Vector3(), fov: 45,
};
// ---- shake
const shake = { trauma: 0, rate: 1.4, t: 0, punch: 0, punchVel: 0 };

const rig = { mode: 'title', yaw: 0, pitch: 0, fov: FOV_REST };
const _want = new THREE.Vector3(), _look = new THREE.Vector3(), _pos = new THREE.Vector3(), _tgt = new THREE.Vector3();
let gameRef = null;
let lastFov = -1, lastAspect = -1;

// ------------------------------------------------------------------------------------------- shake API
function addShake(amount, seconds) {
  amount = +amount || 0;
  if (amount <= 0) return;
  // a longer requested duration slows the decay; overlapping requests keep the slowest decay
  const rate = clamp(1.4 * 0.5 / Math.max(0.05, +seconds || 0.5), 0.3, 4);
  shake.rate = shake.trauma > 0.02 ? Math.min(shake.rate, rate) : rate;
  // sub-additive: gameplay modules call fx.shake directly AND the camera reacts to the same events, so
  // plain addition pinned trauma at 1 for a whole giant fight. The bigger request wins, the smaller adds 35%.
  const hi = Math.max(shake.trauma, amount), lo = Math.min(shake.trauma, amount);
  shake.trauma = Math.min(1, hi + lo * 0.35);
}
function distToPlayer(pos) {
  const p = gameRef.player.pos;
  return pos ? Math.hypot(pos.x - p.x, pos.z - p.z) : 0;
}

// ------------------------------------------------------------------------------------------- cine control
function startShot(kind, dur) {
  cine.kind = kind; cine.t = 0; cine.dur = dur; cine.timed = true; cine.skipping = false;
}
/** Envelope 0..1 for a timed shot: ease in over `a` seconds, ease out over the last `b`. */
function envelope(t, dur, a, b) {
  return smoothstep(0, a, t) * (1 - smoothstep(dur - b, dur, t));
}

function onRunStart() {
  S.snap = true;
  shake.trauma = 0; shake.punch = 0; shake.punchVel = 0;
  cine.focus = null;
  // sweep from whatever shot was on screen (title / death / victory orbit) into the chase position
  if (cine.timed) cine.kind = 'title';
  cine.timed = true; cine.skipping = false; cine.t = 0; cine.dur = 2.2;
  cine.w = 1; cine.intro = true;
}

// ------------------------------------------------------------------------------------------- chase rig
function findGiant(game) {
  const p = game.player.pos, list = game.enemies;
  let best = null, bestD = GIANT_RANGE * GIANT_RANGE;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || !e.alive || !e.pos) continue;
    // colossi only: a man-sized boss (the rival knight) is framed by the normal chase rig
    if (!(e.type === 'giant' || (e.isBoss && (e.height || 0) > 6))) continue;
    const dx = e.pos.x - p.x, dz = e.pos.z - p.z, d = dx * dx + dz * dz;
    if (d < bestD) { bestD = d; best = e; }
  }
  S.giantDist = best ? Math.sqrt(bestD) : 1e9;
  return best;
}

function solveChase(game, dt) {
  const p = game.player, world = game.world;
  const px = p.pos.x, py = p.pos.y, pz = p.pos.z;
  const snap = S.snap;
  if (snap) { S.yaw = p.yaw; S.anchorY = py; S.charge = 0; S.giantW = 0; S.stag = 0; S.fov = FOV_REST; }

  S.yaw = dampAngle(S.yaw, p.yaw, 3.2, dt);                 // lagged heading: the camera swings wide in turns
  S.anchorY = damp(S.anchorY, py, 5, dt);                   // soft vertical follow, never the raw gallop bob
  const speed = p.speed || 0;
  const gallop = clamp01(speed / (p.maxSpeed || 15));
  const sprint = clamp01((speed - p.maxSpeed) / Math.max(1, p.sprintSpeed - p.maxSpeed));
  const lance = p.lance;
  S.charge = damp(S.charge, lance && lance.intact !== false ? smoothstep(0.5, 0.95, lance.couch) : 0, 5, dt);
  const pf = S.portrait, ch = S.charge;

  // --- colossus: nearest living giant pulls the frame toward itself
  const giant = findGiant(game);
  let giantTarget = 0;
  if (giant) {
    giantTarget = 1 - smoothstep(35, GIANT_RANGE, S.giantDist);
    _tgt.set(giant.pos.x, giant.pos.y + (giant.height || 30) * 0.52, giant.pos.z);
    if (S.giantW < 0.01) S.giantPt.copy(_tgt); else S.giantPt.lerp(_tgt, 1 - Math.exp(-4 * dt));
  }
  S.giantW = damp(S.giantW, giantTarget, 2.2, dt);
  const gw = S.giantW;
  // --- staggered colossus (kneeling, heart exposed): back off and aim at the heart so the target reads
  let stagTarget = 0;
  if (giant && giant.staggered === true && giant.weakPoints) {
    const wps = giant.weakPoints;
    for (let i = 0; i < wps.length; i++) {
      const wp = wps[i];
      if (!wp || wp.id !== 'heart' || !wp.active || !wp.pos) continue;
      stagTarget = 1 - smoothstep(40, 80, S.giantDist);
      if (S.stag < 0.01) S.heartPt.copy(wp.pos); else S.heartPt.lerp(wp.pos, 1 - Math.exp(-5 * dt));
      break;
    }
  }
  S.stag = damp(S.stag, stagTarget, 2.5, dt);
  const st = S.stag;

  // --- boom
  let boom = lerp(BOOM, CHARGE_BOOM, ch) + sprint * 0.6;
  let height = lerp(HEIGHT, CHARGE_HEIGHT, ch);
  boom = lerp(boom, GIANT_BOOM, gw * (0.85 - 0.4 * ch));
  height = lerp(height, GIANT_HEIGHT, gw);
  boom += 3 * st; height += 1.2 * st;                       // staggered giant: further back and higher
  boom *= lerp(1, PORTRAIT_SCALE, pf);
  height *= lerp(1, PORTRAIT_SCALE, pf);
  const side = CHARGE_SIDE * ch;                            // metres to the rider's RIGHT (lance side)

  const fx = Math.sin(S.yaw), fz = Math.cos(S.yaw);         // lagged forward
  const rx = -fz, rz = fx;                                  // rider's right (model faces +Z, right = -X)
  const hx = Math.sin(p.yaw), hz = Math.cos(p.yaw);         // true heading
  // lead the damped follow so position lag (speed / lambda) only stretches the boom a little
  const lead = speed * 0.125;
  const bob = Math.sin((p.gaitPhase || 0) * TAU) * 0.03 * gallop;
  let wx = 0, wz = 0, wy = S.anchorY + height + bob, ground = 0;
  for (let i = 0; i < 4; i++) {
    wx = px - fx * boom + rx * side + hx * lead;
    wz = pz - fz * boom + rz * side + hz * lead;
    ground = world.heightAt(wx, wz) + MIN_GROUND + 0.25;
    // a hill behind the horse: slide the camera forward along the boom rather than digging in
    if (ground - wy > 0.8 && i < 3) boom *= 0.76; else break;
  }
  if (wy < ground) wy = ground;
  _want.set(wx, wy, wz);
  if (snap) S.pos.copy(_want); else S.pos.lerp(_want, 1 - Math.exp(-6 * dt));
  const floor = world.heightAt(S.pos.x, S.pos.z) + MIN_GROUND;
  if (S.pos.y < floor) S.pos.y = floor;

  // --- look target: ahead of the horse, biased into the turn
  const lookYaw = S.yaw + angleDiff(S.yaw, p.yaw) * 0.55;
  const ahead = lerp(LOOK_AHEAD, PORTRAIT_AHEAD, pf);
  _look.set(px + Math.sin(lookYaw) * ahead, S.anchorY + LOOK_UP, pz + Math.cos(lookYaw) * ahead);
  if (ch > 0.001) {
    // along the lance line, so the point of the lance sits near the centre of the frame
    const tip = lance.tip, base = lance.base;
    const tdx = tip.x - px, tdz = tip.z - pz;
    if (tdx * tdx + tdz * tdz < 49 && Math.abs(tip.y - py) < 6) {
      const len = Math.hypot(tip.x - base.x, tip.y - base.y, tip.z - base.z) || 1;
      const dx = (tip.x - base.x) / len, dy = (tip.y - base.y) / len, dz = (tip.z - base.z) / len;
      // mostly straight ahead of the point, a little along the shaft: rider stays left of centre
      _tgt.set(tip.x + (dx * 0.4 + hx * 0.6) * 7, clamp(tip.y + dy * 3, py + 0.9, py + 2.4), tip.z + (dz * 0.4 + hz * 0.6) * 7);
    } else {
      _tgt.set(px + hx * 11 + rx * 0.5, py + 1.6, pz + hz * 11 + rz * 0.5);
    }
    _look.lerp(_tgt, ch * 0.85);
  }
  if (gw > 0.001) {
    // only when the giant is ahead-ish: never whip the view round to look behind the rider
    const gx = S.giantPt.x - px, gz = S.giantPt.z - pz, gl = Math.hypot(gx, gz) || 1;
    const facing = (gx * hx + gz * hz) / gl;
    _look.lerp(S.giantPt, gw * 0.6 * smoothstep(-0.25, 0.5, facing) * (1 - 0.4 * ch));
  }
  if (st > 0.001) {
    // heart near screen centre (the rider-in-frame clamp below keeps the horse in the lower third)
    const sx = S.heartPt.x - px, sz = S.heartPt.z - pz, sl = Math.hypot(sx, sz) || 1;
    _look.lerp(S.heartPt, st * 0.8 * smoothstep(-0.25, 0.5, (sx * hx + sz * hz) / sl));
  }
  if (snap) S.look.copy(_look); else S.look.lerp(_look, 1 - Math.exp(-8 * dt));

  // --- FOV: speed opens the lens; standing under a giant opens it a little more
  const under = giant ? 1 - smoothstep(10, 25, S.giantDist) : 0;
  // mid-range colossus: the boom is long, so tighten the lens — compression makes the giant loom over the rider
  const loom = giant ? S.giantW * smoothstep(22, 48, S.giantDist) * (1 - 0.5 * sprint) : 0;
  const fovT = FOV_REST + (FOV_GALLOP - FOV_REST) * gallop + (FOV_SPRINT - FOV_GALLOP) * sprint + under * 4 - loom * 11;
  S.fov = damp(S.fov, fovT, 3, dt);

  // --- keep the rider inside the frame while the look target climbs the giant
  if (gw > 0.01) {
    const ldx = S.look.x - S.pos.x, ldz = S.look.z - S.pos.z, lh = Math.hypot(ldx, ldz) || 1;
    const pdx = px - S.pos.x, pdz = pz - S.pos.z, ph = Math.hypot(pdx, pdz) || 1;
    const halfV = verticalFov(S.fov, game.view.aspect) * 0.5 * DEG;
    const halfH = Math.atan(Math.tan(halfV) * game.view.aspect);
    const pitchP = Math.atan2(py + 1.0 - S.pos.y, ph);
    const maxPitch = pitchP + halfV * lerp(0.7, 0.45, pf);  // portrait keeps the rider above the thumb zone
    if (Math.atan2(S.look.y - S.pos.y, lh) > maxPitch) S.look.y = S.pos.y + Math.tan(Math.min(maxPitch, 1.3)) * lh;
    const yawP = Math.atan2(pdx, pdz), yawL = Math.atan2(ldx, ldz);
    const off = angleDiff(yawP, yawL), maxOff = halfH * 0.62;
    if (Math.abs(off) > maxOff) {
      const a = yawP + clamp(off, -maxOff, maxOff);
      S.look.x = S.pos.x + Math.sin(a) * lh; S.look.z = S.pos.z + Math.cos(a) * lh;
    }
  }
  S.snap = false;
}

/** Vertical FOV (deg) that keeps the horizontal FOV usable on narrow (portrait) screens. */
function verticalFov(fov, aspect) {
  const hWant = Math.max(38, MIN_HFOV + (fov - FOV_REST) * 0.6) * DEG;
  const h = 2 * Math.atan(Math.tan(fov * 0.5 * DEG) * aspect);
  if (h >= hWant) return fov;
  return Math.min(MAX_VFOV, (2 * Math.atan(Math.tan(hWant * 0.5) / aspect)) / DEG);
}

// ------------------------------------------------------------------------------------------- cine shots
/** Writes cine.pos / cine.look / cine.fov for the current shot. */
function solveCine(game) {
  const p = game.player, world = game.world, sun = world.sunDir;
  const px = p.pos.x, py = p.pos.y, pz = p.pos.z, t = cine.clock, pf = S.portrait;
  const wide = lerp(1, 1.3, pf);
  switch (cine.kind) {
    case 'chapter': {
      // wide tracking shot from the flank that puts the low sun behind the rider (backlit dust)
      const hx = Math.sin(p.yaw), hz = Math.cos(p.yaw), lx = hz * cine.side, lz = -hx * cine.side;
      cine.pos.set(px + lx * 9 * wide + hx * 4.5, py + 1.5, pz + lz * 9 * wide + hz * 4.5);
      cine.look.set(px + hx * 2.5, py + 1.7, pz + hz * 2.5);
      cine.fov = 50;
      break;
    }
    case 'kill': {
      // low, just behind the rider, looking up at the falling giant
      const e = cine.focus, ex = e ? e.pos.x : px, ez = e ? e.pos.z : pz + 30;
      let dx = px - ex, dz = pz - ez; const d = Math.hypot(dx, dz) || 1;
      dx /= d; dz /= d;
      cine.pos.set(px + dx * 6.5 * wide - dz * 2.8, py + 1.1, pz + dz * 6.5 * wide + dx * 2.8);
      const h = e ? (e.height || 30) : 30;
      cine.look.set(lerp(px, ex, 0.8), (e ? e.pos.y : py) + h * 0.4, lerp(pz, ez, 0.8));
      // keep the rider in the lower frame: cap how steeply the lens tilts up
      const lh = Math.hypot(cine.look.x - cine.pos.x, cine.look.z - cine.pos.z) || 1;
      cine.look.y = Math.min(cine.look.y, cine.pos.y + Math.tan(24 * DEG) * lh);
      cine.fov = 64;
      break;
    }
    case 'dead': {
      // slow rising orbit around the fallen knight
      const a = cine.orbit0 + t * 0.14, r = (6 + Math.min(4, t * 0.35)) * wide;
      // rises only as far as keeps the horizon and the burning sky in frame
      cine.pos.set(px + Math.sin(a) * r, py + 1.5 + Math.min(2.9, t * 0.4), pz + Math.cos(a) * r);
      cine.look.set(px, py + 1.0, pz);
      cine.fov = 50;
      break;
    }
    case 'victory': {
      // heroic low front-quarter arc
      const a = p.yaw + 0.55 + Math.sin(t * 0.2) * 0.6, r = 7.2 * wide;
      cine.pos.set(px + Math.sin(a) * r, py + 1.0 + 0.25 * Math.sin(t * 0.31), pz + Math.cos(a) * r);
      cine.look.set(px, py + 2.2, pz);
      cine.fov = 48;
      break;
    }
    default: {
      // TITLE: low crane orbit at ~9 m. The orbit starts opposite the sun so the lens looks into it,
      // and lingers there: angular speed dips whenever the sun is in frame.
      const sunA = Math.atan2(-sun.x, -sun.z);                // camera bearing that puts the sun behind the knight
      const a = sunA + 0.42 + t * 0.085 - 0.3 * Math.sin(t * 0.085);
      const align = Math.max(0, Math.cos(a - sunA));          // 1 when shooting straight into the sun
      const r = 9 * wide;
      cine.pos.set(px + Math.sin(a) * r, py + 1.75 + 0.95 * Math.sin(t * 0.19 + 0.6), pz + Math.cos(a) * r);
      cine.look.set(px, py + 1.75 + 0.55 * align * align, pz);
      cine.fov = 42;
    }
  }
  const floor = world.heightAt(cine.pos.x, cine.pos.z) + MIN_GROUND;
  if (cine.pos.y < floor) cine.pos.y = floor;
}

function updateCine(game, dt) {
  const st = game.state, inp = game.input;
  cine.clock += dt;
  if (st === 'title' || st === 'loading') {
    if (cine.kind !== 'title') { cine.kind = 'title'; }
    cine.timed = false; cine.intro = false;
    cine.w = damp(cine.w, 1, 2.5, dt);
  } else if (st === 'dead' || st === 'victory') {
    if (cine.kind !== st || cine.timed) {
      cine.kind = st; cine.timed = false; cine.intro = false; cine.clock = 0;
      const p = game.player.pos;
      cine.orbit0 = Math.atan2(S.pos.x - p.x, S.pos.z - p.z);   // start the orbit from where the camera is
    }
    cine.w = damp(cine.w, 1, st === 'dead' ? 1.1 : 1.6, dt);
  } else if (cine.timed) {
    cine.t += dt;
    // a fresh tap / key press hands the camera straight back (held buttons do not count: the lance is
    // always held at the moment a giant dies)
    if (inp.any && cine.t > 0.4) cine.skipping = true;
    if (cine.skipping) cine.w = damp(cine.w, 0, 7, dt);
    else if (cine.intro) cine.w = 1 - easeInOutCubic(cine.t / cine.dur);
    else cine.w = envelope(cine.t, cine.dur, cine.kind === 'kill' ? 0.3 : 0.4, 0.6) * (cine.kind === 'kill' ? 0.92 : 1);
    if (cine.t >= cine.dur || (cine.skipping && cine.w < 0.004)) {
      cine.timed = false; cine.intro = false; cine.skipping = false; cine.w = 0; cine.focus = null;
      cine.kind = 'none';   // so the next death / victory re-seeds its orbit (kind would still equal the state)
    }
  } else {
    cine.w = damp(cine.w, 0, 4, dt);
    if (cine.w < 0.002) cine.w = 0;
  }
}

// ------------------------------------------------------------------------------------------- module
export default {
  name: 'camera',

  init(game) {
    gameRef = game;
    game.cameraRig = rig;
    game.debug.cam = { freeze: false };
    game.fx.shake = addShake;
    S.portrait = smoothstep(1.2, 0.75, game.view.aspect);

    const ev = game.events;
    ev.on('run:start', onRunStart);
    ev.on('resize', (e) => { S.portrait = smoothstep(1.2, 0.75, e && e.aspect ? e.aspect : game.view.aspect); lastFov = -1; });
    ev.on('giant:step', (e) => {
      const d = distToPlayer(e && e.pos), s = e && e.strength != null ? e.strength : 1;
      const a = d < 40 ? lerp(0.55, 0.26, d / 40) : 0.26 * (1 - smoothstep(40, 170, d));
      addShake(a * clamp(s, 0.2, 1.5), 0.45);
    });
    ev.on('giant:slam', (e) => {
      const d = distToPlayer(e && e.pos), r = (e && e.radius) || 12;
      addShake(lerp(0.12, 0.85, 1 - smoothstep(r, r + 110, d)), 0.7);
    });
    ev.on('giant:transform', () => addShake(0.55, 2.5));
    ev.on('lance:hit', (e) => {
      const dmg = (e && e.damage) || 0;
      addShake(clamp(0.16 + dmg / 130, 0.16, 0.6) + (e && e.crit ? 0.18 : 0), 0.35);
      if (e && e.crit) shake.punchVel -= 95;                   // sprung ~5 degree punch-in
    });
    ev.on('lance:shatter', () => addShake(0.5, 0.4));
    ev.on('player:hurt', (e) => {
      const amt = (e && e.amount) || 0;
      addShake(e && e.blocked ? 0.3 : clamp(0.45 + amt / 80, 0.45, 0.9), 0.5);
    });
    ev.on('enemy:death', (e) => {
      const en = e && e.enemy;
      if (en && (en.isBoss || en.type === 'giant')) {
        addShake(0.9, 1.6);
        if (game.state === 'playing' && !cine.intro) { startShot('kill', 2.5); cine.focus = en; }
      } else addShake(0.14, 0.3);
    });
    ev.on('chapter:start', () => {
      // not during the opening sweep of a run, and never over a kill-cam
      if (game.state !== 'playing' || game.stats.time < 3 || cine.timed) return;
      const p = game.player, sun = game.world.sunDir;
      // left of the rider is (cos yaw, -sin yaw): pick the flank facing away from the sun
      cine.side = Math.cos(p.yaw) * sun.x - Math.sin(p.yaw) * sun.z > 0 ? -1 : 1;
      startShot('chapter', 1.6);
    });
  },

  update(_dt, game) {
    const cam = game.camera;
    if (!cam || !game.player || (game.debug.cam && game.debug.cam.freeze)) return;
    // unscaled time keeps the camera silky through slow motion and hit-stop; hold still while paused
    const dt = game.state === 'paused' ? 0 : Math.min(game.rawDt || 0, 0.1);
    const p = game.player;

    updateCine(game, dt);
    solveChase(game, dt);

    // ---- compose chase + cine
    let fov = S.fov;
    _pos.copy(S.pos); _look.copy(S.look);
    const w = cine.w;
    if (w > 0) {
      solveCine(game);
      if (w >= 0.999) { _pos.copy(cine.pos); _look.copy(cine.look); }
      else {
        // blend bearing / radius / height around the rider so the move arcs round the horse
        const ax = p.pos.x, az = p.pos.z;
        const cdx = S.pos.x - ax, cdz = S.pos.z - az, kdx = cine.pos.x - ax, kdz = cine.pos.z - az;
        const ca = Math.atan2(cdx, cdz), ka = Math.atan2(kdx, kdz);
        const a = ca + angleDiff(ca, ka) * w, r = lerp(Math.hypot(cdx, cdz), Math.hypot(kdx, kdz), w);
        _pos.set(ax + Math.sin(a) * r, lerp(S.pos.y, cine.pos.y, w), az + Math.cos(a) * r);
        _look.lerp(cine.look, w);
      }
      fov = lerp(fov, cine.fov, w);
    }
    const floor = game.world.heightAt(_pos.x, _pos.z) + MIN_GROUND;
    if (_pos.y < floor) _pos.y = floor;
    // a NaN from any module (player / enemy / lance position) must never reach the camera: the smoothed
    // state would stay poisoned and the screen black. Hold the last good shot and re-seed the rig instead.
    if (!Number.isFinite(_pos.x + _pos.y + _pos.z + _look.x + _look.y + _look.z + fov)) { S.snap = true; return; }

    // ---- shake + FOV punch (semi-implicit spring, under-damped so it overshoots once on the way back)
    shake.t += dt;
    const sdt = Math.min(dt, 1 / 30);
    shake.punchVel += (-150 * shake.punch - 13 * shake.punchVel) * sdt;
    shake.punch += shake.punchVel * sdt;
    if (shake.trauma > 0) { shake.trauma = Math.max(0, shake.trauma - shake.rate * dt); if (shake.trauma === 0) shake.rate = 1.4; }
    const sh = shake.trauma * shake.trauma, st = shake.t;
    if (sh > 0.0005) {
      _pos.x += noise2(st * 17, 11.3) * 0.11 * sh;
      _pos.y += noise2(st * 19, 27.7) * 0.09 * sh;
      _pos.z += noise2(st * 17, 43.1) * 0.11 * sh;
    }

    cam.position.copy(_pos);
    cam.lookAt(_look);
    const dx = _look.x - _pos.x, dy = _look.y - _pos.y, dz = _look.z - _pos.z;
    rig.yaw = Math.atan2(dx, dz);
    rig.pitch = Math.atan2(dy, Math.hypot(dx, dz));

    // handheld sway + breathing (always on, tiny), then trauma shake (up to ~2.2 degrees)
    const calm = 0.0035 + 0.002 * clamp01((p.speed || 0) / 21);
    const amp = 2.2 * DEG * sh;
    cam.rotateX(noise2(st * 0.43, 3.7) * calm + Math.sin(st * 1.3) * 0.0012 + noise2(st * 15, 71.9) * amp);
    cam.rotateY(noise2(st * 0.37, 9.2) * calm + noise2(st * 14, 53.3) * amp);
    cam.rotateZ(noise2(st * 0.29, 15.5) * calm * 0.6 + noise2(st * 16, 97.1) * amp);
    cam.updateMatrixWorld();   // hud markers / audio pan (updated after this module) project with THIS frame's matrices

    const aspect = game.view.aspect || cam.aspect || 1;
    const vfov = clamp(verticalFov(fov, aspect) + shake.punch, 20, MAX_VFOV);
    if (Math.abs(vfov - lastFov) > 0.01 || aspect !== lastAspect) {
      cam.fov = vfov; cam.updateProjectionMatrix();
      lastFov = vfov; lastAspect = aspect;
    }

    rig.fov = vfov;
    rig.mode = w > 0.5 ? (cine.intro ? 'intro' : cine.kind) : S.giantW > 0.35 ? 'colossus' : S.charge > 0.5 ? 'charge' : 'chase';
  },
};
