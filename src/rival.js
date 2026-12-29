/**
 * rival.js — THE KNIGHT OF THE WHITE MOON: a jousting duel boss.
 *
 * Provides   game.spawners.rival({ pos?: {x, z}, tier = 0 }) -> enemy (ENEMY CONTRACT, type 'rival')
 *            game.debug.spawnRival(dist = 120, tier = 0), game.debug.rivalInfo()
 * Relies on  game.factories.horse({kind:'charger'}) / game.factories.knight({kind:'whiteMoon'}) when present
 *            (a stand-in black charger + moon-pale knight is built here otherwise),
 *            game.player, game.world.heightAt / normalAt, game.fx, game.audio, game.hud, game.events.
 *
 * Duel: SALUTE (charger rears) -> repeated tilt passes: CHARGE (limited turn rate, lance couched)
 * -> CROSSING (lance hazard) -> OVERRUN -> WHEEL (back exposed) -> DRESS -> CHARGE ...
 * At 0 hp he is UNHORSED: thrown from the saddle in a tumbling arc while the charger bolts.
 */
import * as THREE from './three.js';
import { TAU, clamp, clamp01, damp, lerp, angleDiff, wrapAngle, smoothstep, hash1, easeInOutCubic } from './util.js';

const NAME = 'The Knight of the White Moon';
const SPEAKER = 'KNIGHT OF THE WHITE MOON';
const TAUNTS = [
  'Thy lance is as crooked as thy wits, old man. Come again!',
  'Confess thy lady the lesser, and I shall spare thee the dust.',
  'Once more, knight of the sorrowful face — if that nag can bear thee.',
];
const TURN_RATE = 0.5;        // rad/s while charging: a late sidestep makes him miss
const PASS_OFFSET = 1.25;     // m: he rides to keep the player on his LEFT (lance side crosses left)
const CROSS_DIST = 9.5;       // m: lance hazard window
const GRAVITY = 18;

// ----------------------------------------------------------------------------- module scope temps (no per-frame allocs)
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _footfall = { who: 'rival', pos: new THREE.Vector3(), strength: 0, hoof: 0 };
const SPARKS = { count: 16, speed: 7, spread: 0.9, scale: 1 };
const DUST_LAND = { count: 26, speed: 3.5, spread: 1.2, scale: 1.8 };
const DUST_SKID = { count: 4, speed: 1.2, spread: 0.8, scale: 1.1 };
const SND_BLOCK = { pos: null, volume: 0.9, pitch: 0.9 };
const SND_THUD = { pos: null, volume: 1, pitch: 0.55 };

const rivals = [];
let G = null;
let mats = null;
let fallbackGeo = null;
let warned = false;

// ----------------------------------------------------------------------------- stand-in models
function makeMaterials() {
  // crescent moon device for the shield
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0, '#1b2233'); grad.addColorStop(1, '#0c0f18');
  g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  g.fillStyle = '#eef0ea';
  g.beginPath(); g.arc(64, 60, 34, 0, TAU); g.fill();
  g.fillStyle = '#131827';
  g.beginPath(); g.arc(78, 52, 30, 0, TAU); g.fill();
  g.strokeStyle = '#b9bcc0'; g.lineWidth = 6; g.strokeRect(3, 3, 122, 122);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return {
    armour: new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.85, roughness: 0.32 }),
    matte: new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.05, roughness: 0.72 }),
    shield: new THREE.MeshStandardMaterial({ map: tex, metalness: 0.35, roughness: 0.5, side: THREE.DoubleSide }),
  };
}

/** Bake coloured, transformed parts into one non-indexed geometry (position / normal / color). */
function bake(parts) {
  const list = [];
  let count = 0;
  for (const [geo, color, pos, rot, scl] of parts) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    _p.set(pos[0], pos[1], pos[2]);
    _q.setFromEuler(_e.set(rot ? rot[0] : 0, rot ? rot[1] : 0, rot ? rot[2] : 0));
    _s.set(scl ? scl[0] : 1, scl ? scl[1] : 1, scl ? scl[2] : 1);
    g.applyMatrix4(_m.compose(_p, _q, _s));
    list.push([g, new THREE.Color(color)]);
    count += g.attributes.position.count;
    if (g !== geo) geo.dispose();
  }
  const P = new Float32Array(count * 3), N = new Float32Array(count * 3), C = new Float32Array(count * 3);
  let o = 0;
  for (const [g, col] of list) {
    P.set(g.attributes.position.array, o * 3);
    N.set(g.attributes.normal.array, o * 3);
    for (let i = 0; i < g.attributes.position.count; i++) { C[(o + i) * 3] = col.r; C[(o + i) * 3 + 1] = col.g; C[(o + i) * 3 + 2] = col.b; }
    o += g.attributes.position.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(P, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(N, 3));
  out.setAttribute('color', new THREE.BufferAttribute(C, 3));
  return out;
}

function buildFallbackGeometry() {
  const HIDE = 0x15110e, HOOF = 0x0a0908, CLOTH = 0xc9cdd2, STEEL = 0xd6dade, PLUME = 0xf3f0e6, IVORY = 0xe9e6dc;
  const cyl = (rt, rb, h, n = 8) => new THREE.CylinderGeometry(rt, rb, h, n);
  const sph = (r) => new THREE.SphereGeometry(r, 12, 9);
  const geo = {};
  // --- horse trunk (origin on the ground, nose toward +Z)
  geo.trunk = bake([
    [new THREE.CapsuleGeometry(0.4, 1.15, 5, 12), HIDE, [0, 1.38, 0], [Math.PI / 2, 0, 0], [1, 1, 1.12]],          // barrel
    [sph(0.44), HIDE, [0, 1.42, -0.62], null, [0.98, 1.02, 1.05]],                                               // croup
    [sph(0.4), HIDE, [0, 1.4, 0.66], null, [0.95, 1.05, 0.95]],                                                  // chest
    [cyl(0.19, 0.34, 1.05, 10), HIDE, [0, 1.92, 0.98], [0.72, 0, 0], [0.8, 1, 1.15]],                            // neck
    [cyl(0.1, 0.19, 0.62, 8), HIDE, [0, 2.24, 1.5], [2.15, 0, 0], [0.85, 1, 1.1]],                               // head
    [new THREE.ConeGeometry(0.045, 0.16, 5), HIDE, [0.08, 2.52, 1.3], [-0.2, 0, -0.2]],
    [new THREE.ConeGeometry(0.045, 0.16, 5), HIDE, [-0.08, 2.52, 1.3], [-0.2, 0, 0.2]],
    [new THREE.BoxGeometry(0.06, 0.95, 0.22), 0x0b0908, [0, 2.05, 0.82], [0.72, 0, 0]],                          // mane
    [new THREE.CapsuleGeometry(0.43, 0.75, 4, 12), CLOTH, [0, 1.4, -0.28], [Math.PI / 2, 0, 0], [1.04, 1, 0.98]], // moon-pale trapper
    [new THREE.BoxGeometry(0.5, 0.14, 0.62), 0x2a2018, [0, 1.84, -0.02]],                                        // saddle
  ]);
  geo.legUpper = bake([[cyl(0.13, 0.075, 0.62, 8), HIDE, [0, -0.31, 0]]]);
  geo.legLower = bake([
    [cyl(0.065, 0.055, 0.58, 7), HIDE, [0, -0.29, 0]],
    [cyl(0.07, 0.09, 0.12, 8), HOOF, [0, -0.61, 0.01]],
  ]);
  geo.tail = bake([[new THREE.ConeGeometry(0.13, 1.05, 7), 0x0b0908, [0, -0.5, 0], [Math.PI, 0, 0]]]);
  // --- knight (origin at the seat)
  const torso = new THREE.LatheGeometry([
    new THREE.Vector2(0.001, 0.0), new THREE.Vector2(0.21, 0.0), new THREE.Vector2(0.24, 0.2), new THREE.Vector2(0.29, 0.42),
    new THREE.Vector2(0.3, 0.56), new THREE.Vector2(0.2, 0.68), new THREE.Vector2(0.09, 0.74), new THREE.Vector2(0.001, 0.75),
  ], 14);
  geo.armour = bake([
    [torso, STEEL, [0, 0.02, 0], null, [1, 1, 0.8]],
    [sph(0.17), STEEL, [0, 0.95, 0.01], null, [1, 1.22, 1.12]],                                                  // helm
    [new THREE.ConeGeometry(0.13, 0.24, 8), 0xaeb3b9, [0, 0.93, 0.15], [Math.PI / 2, 0, 0], [1, 1, 0.9]],        // visor beak
    [sph(0.135), STEEL, [0.31, 0.64, 0], null, [1.1, 0.85, 1.1]],
    [sph(0.135), STEEL, [-0.31, 0.64, 0], null, [1.1, 0.85, 1.1]],
    [cyl(0.075, 0.06, 0.5), STEEL, [0.4, 0.42, 0.12], [0.5, 0, 0.15]],                                           // shield arm
    [cyl(0.075, 0.06, 0.5), STEEL, [-0.4, 0.42, 0.1], [0.75, 0, -0.1]],                                          // lance arm
    [cyl(0.11, 0.08, 0.62), STEEL, [0.33, -0.2, 0.18], [0.55, 0, 0.3]],                                          // thighs
    [cyl(0.11, 0.08, 0.62), STEEL, [-0.33, -0.2, 0.18], [0.55, 0, -0.3]],
    [cyl(0.075, 0.065, 0.6), STEEL, [0.45, -0.68, 0.3], [-0.15, 0, 0.05]],                                       // greaves
    [cyl(0.075, 0.065, 0.6), STEEL, [-0.45, -0.68, 0.3], [-0.15, 0, -0.05]],
  ]);
  geo.cloth = bake([
    [new THREE.ConeGeometry(0.075, 0.62, 6), PLUME, [0, 1.36, -0.16], [-0.62, 0, 0], [1, 1, 1.5]],               // white plume
    [new THREE.ConeGeometry(0.05, 0.4, 5), PLUME, [0, 1.22, -0.3], [-1.2, 0, 0]],
    [new THREE.BoxGeometry(0.5, 0.75, 0.03), CLOTH, [0, 0.28, -0.23], [0.12, 0, 0]],                             // short cloak
  ]);
  // lance: grip at the origin, shaft along +Y (butt at -0.85, point at +3.05)
  geo.lance = bake([
    [cyl(0.016, 0.045, 3.9, 8), IVORY, [0, 1.1, 0]],
    [new THREE.ConeGeometry(0.14, 0.3, 10), STEEL, [0, 0.3, 0], [Math.PI, 0, 0]],                                // vamplate
    [new THREE.ConeGeometry(0.03, 0.2, 6), 0x9aa0a8, [0, 3.14, 0]],                                              // coronel
  ]);
  // heater shield, shape in 0..1 so the ShapeGeometry UVs map the crescent texture directly
  const sh = new THREE.Shape();
  sh.moveTo(0.04, 1); sh.lineTo(0.96, 1); sh.lineTo(0.96, 0.55);
  sh.quadraticCurveTo(0.9, 0.18, 0.5, 0); sh.quadraticCurveTo(0.1, 0.18, 0.04, 0.55); sh.lineTo(0.04, 1);
  geo.shield = new THREE.ShapeGeometry(sh, 6);
  geo.shield.translate(-0.5, -0.5, 0);
  return geo;
}

function fallbackHorse() {
  const group = new THREE.Group();
  // rearing pivots about the hind quarters
  const rig = new THREE.Group(); rig.position.set(0, 1.2, -0.6); group.add(rig);
  const inner = new THREE.Group(); inner.position.set(0, -1.2, 0.6); rig.add(inner);
  const trunk = new THREE.Mesh(fallbackGeo.trunk, mats.matte); trunk.castShadow = true; inner.add(trunk);
  const saddle = new THREE.Object3D(); saddle.position.set(0, 1.9, -0.02); inner.add(saddle);
  const tail = new THREE.Mesh(fallbackGeo.tail, mats.matte); tail.position.set(0, 1.62, -1.02); tail.rotation.x = 0.5; inner.add(tail);
  const legs = [];
  const at = [[0.2, 1.22, 0.62], [-0.2, 1.22, 0.62], [0.22, 1.24, -0.68], [-0.22, 1.24, -0.68]];
  for (let i = 0; i < 4; i++) {
    const hip = new THREE.Group(); hip.position.set(at[i][0], at[i][1], at[i][2]);
    const up = new THREE.Mesh(fallbackGeo.legUpper, mats.matte); up.castShadow = true; hip.add(up);
    const knee = new THREE.Group(); knee.position.y = -0.62; hip.add(knee);
    const low = new THREE.Mesh(fallbackGeo.legLower, mats.matte); low.castShadow = true; knee.add(low);
    inner.add(hip);
    legs.push({ hip, knee, hind: i >= 2, off: [0, 0.12, 0.5, 0.62][i] });
  }
  const h = {
    group, saddle, phase: 0, onFootfall: null, _beat: 0,
    update(dt, s) {
      const speed = s.speed || 0, rear = s.rear || 0;
      const k = clamp01(speed / 14);                       // 0 walk .. 1 full gallop
      h.phase = (h.phase + dt * (0.9 + speed * 0.14) * (speed > 0.2 ? 1 : 0)) % 1;
      const amp = speed > 0.2 ? 0.28 + 0.62 * k : 0;
      for (let i = 0; i < 4; i++) {
        const L = legs[i];
        const a = (h.phase + L.off) * TAU;
        let swing = Math.sin(a) * amp;
        let bend = Math.max(0, Math.cos(a)) * amp * 1.5;    // fold the cannon on the forward swing
        if (L.hind) { swing += rear * 0.85; } else { swing -= rear * 1.1; bend += rear * 1.5; }
        L.hip.rotation.x = -swing;
        L.knee.rotation.x = L.hind ? -bend * 0.8 : bend;
      }
      rig.rotation.x = -rear * 0.85 + Math.sin(h.phase * TAU) * 0.035 * k;
      rig.rotation.z = -(s.turn || 0) * 0.16 * k;           // lean into the turn
      rig.position.y = 1.2 + Math.abs(Math.sin(h.phase * TAU)) * 0.07 * k;
      tail.rotation.x = 0.45 + 0.7 * k + Math.sin(h.phase * TAU * 2) * 0.12;
      // two audible beats per stride
      const beat = Math.floor(h.phase * 2);
      if (beat !== h._beat && speed > 0.8) {
        h._beat = beat;
        if (h.onFootfall) { group.getWorldPosition(_v2); h.onFootfall(beat, _v2, 0.35 + 0.65 * k); }
      }
    },
    dispose() { group.removeFromParent(); },
  };
  return h;
}

function fallbackKnight() {
  const group = new THREE.Group();
  const lean = new THREE.Group(); group.add(lean);
  const armour = new THREE.Mesh(fallbackGeo.armour, mats.armour); armour.castShadow = true; lean.add(armour);
  const cloth = new THREE.Mesh(fallbackGeo.cloth, mats.matte); cloth.castShadow = true; lean.add(cloth);
  const shield = new THREE.Mesh(fallbackGeo.shield, mats.shield);
  shield.scale.set(0.62, 0.78, 1); shield.position.set(0.5, 0.42, 0.2); shield.rotation.y = 1.05; shield.castShadow = true;
  lean.add(shield);
  const pivot = new THREE.Group(); pivot.position.set(-0.42, 0.36, 0.3); pivot.rotation.order = 'YXZ'; lean.add(pivot);
  const lance = new THREE.Mesh(fallbackGeo.lance, mats.armour); lance.castShadow = true; pivot.add(lance);
  const lanceBase = new THREE.Object3D(); pivot.add(lanceBase);
  const lanceTip = new THREE.Object3D(); lanceTip.position.y = 3.2; pivot.add(lanceTip);
  let t = 0;
  return {
    group, lanceTip, lanceBase,
    update(dt, s) {
      t += dt;
      const c = easeInOutCubic(s.couch || 0), rec = s.recoil || 0, k = clamp01((s.speed || 0) / 14);
      // upright (slightly forward) -> levelled and angled across the horse's neck toward the left
      pivot.rotation.x = lerp(0.1, 1.5, c) - rec * 0.7;
      pivot.rotation.y = 0.14 * c;
      lean.rotation.x = 0.22 * k * (0.4 + 0.6 * c) - rec * 0.55 + Math.sin(t * 9) * 0.02 * k;
      lean.rotation.z = -(s.turn || 0) * 0.1;
      shield.position.z = 0.2 + 0.12 * c;
      shield.rotation.y = 1.05 - 0.45 * c;                  // shield swings forward when the lance is couched
    },
    dispose() { group.removeFromParent(); },
  };
}

// ----------------------------------------------------------------------------- spawning
function safeFactory(fn, opts) {
  if (!fn) return null;
  try {
    const m = fn(opts);
    return m && m.group ? m : null;
  } catch (err) {
    console.warn('[rival] factory failed, using stand-in', err);
    return null;
  }
}

/** Pick reasonably level ground ~dist ahead of the player. Writes into out (x, z). */
function pickGround(game, dist, out) {
  const p = game.player, w = game.world;
  const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
  let bestN = -1;
  for (let i = 0; i < 7; i++) {
    const side = (i === 0 ? 0 : (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 14);
    const d = dist + (i > 4 ? 18 : 0);
    const x = p.pos.x + fx * d + fz * side, z = p.pos.z + fz * d - fx * side;
    const n = w.normalAt(x, z, _v1).y;
    if (n > bestN + 0.004) { bestN = n; out.x = x; out.z = z; }
  }
  return out;
}

function spawnRival(game, opts) {
  opts = opts || {};
  const tier = Math.max(0, opts.tier | 0);
  const p = game.player;
  if (!fallbackGeo && !(game.factories.horse && game.factories.knight)) fallbackGeo = buildFallbackGeometry();

  let horse = safeFactory(game.factories.horse, { kind: 'charger' });
  let knight = safeFactory(game.factories.knight, { kind: 'whiteMoon' });
  if (!horse || !knight) {
    if (!fallbackGeo) fallbackGeo = buildFallbackGeometry();
    if (!warned) { warned = true; console.warn('[rival] horse/knight factory missing — using stand-in models'); }
    if (!horse) horse = fallbackHorse();
    if (!knight) knight = fallbackKnight();
  }
  if (!horse.saddle) { horse.saddle = new THREE.Object3D(); horse.saddle.position.y = 1.7; horse.group.add(horse.saddle); }

  const group = new THREE.Group();
  group.name = 'rival';
  group.add(horse.group);
  horse.saddle.add(knight.group);

  const r = {
    type: 'rival', isBoss: true, name: NAME,
    alive: true, hp: 150 + 60 * tier, maxHp: 150 + 60 * tier,
    pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 1.2, height: 2.8,
    madness: 0.35, staggered: false, tier,
    weakPoints: [
      { id: 'body', pos: new THREE.Vector3(), radius: 0.95, mult: 1.2, active: true },
      { id: 'helm', pos: new THREE.Vector3(), radius: 0.45, mult: 2.5, active: true },
    ],
    hazards: [
      { id: 'lance', a: new THREE.Vector3(), b: new THREE.Vector3(), radius: 0.45, damage: 26 + 4 * tier, knock: 8, active: false, kind: 'lance' },
    ],
    // --- duel state
    state: 'salute', t: 0, yaw: 0, speed: 0, chargeSpeed: 15.5 + 1.8 * tier,
    couch: 0, recoil: 0, rear: 0, turn: 0,
    pass: 0, runDist: 0, runGoal: 60, wheelDir: 1, hits: 0, taunts: 0, spoke: false,
    kVel: new THREE.Vector3(), kSpin: 0, landed: false, skid: 0, disposed: false,
    group, horse, knight,
    _res: { damage: 0, killed: false, shatter: false },
    takeHit(hit) { return takeHit(game, r, hit || {}); },
    dispose() { disposeRival(game, r); },
  };

  if (opts.pos && Number.isFinite(opts.pos.x) && Number.isFinite(opts.pos.z)) { r.pos.x = opts.pos.x; r.pos.z = opts.pos.z; }
  else pickGround(game, 140, r.pos);
  r.pos.y = game.world.heightAt(r.pos.x, r.pos.z);
  r.yaw = Math.atan2(p.pos.x - r.pos.x, p.pos.z - r.pos.z);       // face the player

  horse.onFootfall = (hoof, worldPos, strength) => {
    _footfall.pos.copy(worldPos || r.pos);
    _footfall.strength = strength === undefined ? 0.8 : strength;
    _footfall.hoof = hoof | 0;
    game.events.emit('footfall', _footfall);
  };

  // shadow casters are gated by distance (the shadow map never reaches him beyond ~60 m): halves his draw calls while far
  r._casters = []; r._castOn = true;
  group.traverse((o) => { if (o.isMesh && o.castShadow) r._casters.push(o); });

  placeVisual(game, r);
  driveRigs(r, 0);
  updateTargets(game, r, 1e9, 1);
  game.scene.add(group);
  rivals.push(r);
  game.addEnemy(r);
  game.hud.bossBar(NAME, 1);
  return r;
}

function disposeRival(game, r) {
  if (r.disposed) return;
  r.disposed = true;
  if (r.alive) game.hud.bossBar(null, 0);                          // removed mid-duel: take his bar with him
  r.alive = false;
  r.madness = 0;
  r.hazards[0].active = false;
  r.weakPoints[0].active = r.weakPoints[1].active = false;
  try { r.knight.group.removeFromParent(); r.knight.dispose && r.knight.dispose(); } catch (err) { /* model already gone */ }
  try { r.horse.onFootfall = null; r.horse.group.removeFromParent(); r.horse.dispose && r.horse.dispose(); } catch (err) { /* model already gone */ }
  r.group.removeFromParent();
  const i = rivals.indexOf(r);
  if (i >= 0) rivals.splice(i, 1);
}

// ----------------------------------------------------------------------------- combat
function takeHit(game, r, hit) {
  const res = r._res;
  res.damage = 0; res.killed = false; res.shatter = false;
  if (!r.alive || r.disposed) return res;
  const wp = hit.weakPoint;
  const id = wp ? (wp.id || wp) : 'body';
  // direction the blow travels (fallback: from the player toward him)
  let hx, hz;
  if (hit.dir && (hit.dir.x !== 0 || hit.dir.z !== 0)) { hx = hit.dir.x; hz = hit.dir.z; }
  else { hx = r.pos.x - game.player.pos.x; hz = r.pos.z - game.player.pos.z; }
  const hl = Math.hypot(hx, hz) || 1;
  const frontal = (hx * Math.sin(r.yaw) + hz * Math.cos(r.yaw)) / hl < -0.35;
  const onShield = frontal && id === 'body';
  let dmg = Math.max(0, hit.damage || 0);
  if (onShield && r.couch > 0.6) dmg *= 0.5;                       // caught on the crescent shield
  r.hits++;
  r.hp = Math.max(0, r.hp - dmg);
  r.recoil = 1;
  r.speed *= 0.6;                                                  // the charger stumbles
  const point = hit.point || r.weakPoints[id === 'helm' ? 1 : 0].pos;
  game.fx.burst('sparks', point, SPARKS);
  if (onShield) { SND_BLOCK.pos = point; game.audio.play('block', SND_BLOCK); }
  // a true joust: lances break on shields about half the time (deterministic)
  res.shatter = onShield && hash1(r.hits * 7 + r.pass * 13 + r.tier * 31 + 5) < 0.5;
  res.damage = dmg;
  game.hud.bossBar(NAME, r.hp / r.maxHp);
  if (r.hp <= 0) { res.killed = true; unhorse(game, r); }
  return res;
}

function unhorse(game, r) {
  game.killEnemy(r);
  r.madness = 0;
  r.state = 'unhorsed'; r.t = 0; r.landed = false; r.skid = 0;
  r.hazards[0].active = false;
  r.weakPoints[0].active = r.weakPoints[1].active = false;
  r.staggered = true;
  // detach the rider, keeping his world transform, and throw him backward over the cantle
  const kg = r.knight.group;
  r.group.updateMatrixWorld(true);
  game.scene.attach(kg);
  const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
  const back = r.speed * 0.3 - 5.2;
  r.kVel.set(fx * back, 6.4, fz * back);
  r.kSpin = -5.4;
  game.fx.slowmo(0.3, 1.0);
  game.fx.shake(0.4, 0.3);
  game.fx.impact(0.9);
  game.hud.bossBar(null, 0);
}

// ----------------------------------------------------------------------------- per-frame
function placeVisual(game, r) {
  r.pos.y = game.world.heightAt(r.pos.x, r.pos.z);
  r.group.position.copy(r.pos);
  r.group.rotation.y = r.yaw;
}

const _horseState = { speed: 0, turn: 0, rear: 0, dead: false };
const _knightState = { couch: 0, shield: 0, speed: 0, turn: 0, recoil: 0, lanceIntact: true, dead: false };
function driveRigs(r, dt) {
  _horseState.speed = r.speed; _horseState.turn = r.turn; _horseState.rear = r.rear; _horseState.dead = false;
  _knightState.couch = r.couch; _knightState.shield = r.couch; _knightState.speed = r.speed; _knightState.turn = r.turn;
  _knightState.recoil = r.recoil; _knightState.lanceIntact = true; _knightState.dead = r.state === 'unhorsed';
  try { r.horse.update(dt, _horseState); } catch (err) { /* a broken model must not stop the duel */ }
  try { r.knight.update(dt, _knightState); } catch (err) { /* idem */ }
}

/** Keep weak points and the lance hazard in world space. `ahead` > 0 when the player is in front of him. */
function updateTargets(game, r, dist, ahead) {
  const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
  const lean = r.rear * 0.9;                                       // rearing lifts and tips him back
  const body = r.weakPoints[0], helm = r.weakPoints[1], hz = r.hazards[0];
  body.pos.set(r.pos.x + fx * (0.12 - lean), r.pos.y + 1.95 + lean * 0.5, r.pos.z + fz * (0.12 - lean));
  helm.pos.set(r.pos.x + fx * (0.16 - lean * 1.3), r.pos.y + 2.65 + lean * 0.6, r.pos.z + fz * (0.16 - lean * 1.3));
  const exposed = r.state === 'wheel' ? 1.5 : 1;                   // back turned during the turn-about
  body.mult = 1.2 * exposed; helm.mult = 2.5 * exposed;
  body.active = helm.active = r.alive;

  hz.active = r.alive && r.state === 'charge' && r.couch > 0.6 && dist < CROSS_DIST && ahead > -0.4;
  // analytic lance line: gripped on his right, crossing over the neck toward his left front
  const lx = fz, lz = -fx;                                         // his LEFT
  hz.a.set(r.pos.x + fx * 0.55 - lx * 0.4, r.pos.y + 1.85, r.pos.z + fz * 0.55 - lz * 0.4);
  hz.b.set(r.pos.x + fx * 4.1 + lx * 0.15, r.pos.y + 1.8, r.pos.z + fz * 4.1 + lz * 0.15);
  // prefer the real model's lance when it reports something sane
  const k = r.knight;
  if (hz.active && k.lanceTip && k.lanceBase) {
    r.group.updateMatrixWorld(true);
    k.lanceBase.getWorldPosition(_v1);
    k.lanceTip.getWorldPosition(_v2);
    const len = _v1.distanceTo(_v2);
    if (len > 1.5 && len < 7 && _v1.distanceToSquared(r.pos) < 36 && Number.isFinite(len)) {
      hz.a.copy(_v1);
      hz.b.copy(_v2).addScaledVector(_v2.sub(_v1).multiplyScalar(1 / len), 0.5);   // reach 0.5 m past the point
    }
  }
}

function say(game, text, seconds) { game.hud.dialogue(SPEAKER, text, seconds); }

function steerToward(r, want, rate, dt) {
  const maxStep = rate * dt;
  const step = clamp(angleDiff(r.yaw, want), -maxStep, maxStep);
  r.yaw = wrapAngle(r.yaw + step);
  return maxStep > 0 ? -step / maxStep : 0;                        // +1 = turning right (yaw decreasing)
}

function updateAlive(game, r, dt) {
  const p = game.player;
  const dx = p.pos.x - r.pos.x, dz = p.pos.z - r.pos.z;
  const dist = Math.hypot(dx, dz);
  let fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
  const ahead = dx * fx + dz * fz;
  const bearing = Math.atan2(dx, dz);
  let turnWant = 0, couchWant = 0, rearWant = 0, speedWant = 0, accel = 5, decel = 7;
  const castOn = dist < (r._castOn ? 64 : 56);
  if (castOn !== r._castOn) { r._castOn = castOn; for (let i = 0; i < r._casters.length; i++) r._casters[i].castShadow = castOn; }

  if (game.state === 'dead' && r.state !== 'halt') { r.state = 'halt'; r.t = 0; }
  r.t += dt;

  switch (r.state) {
    case 'salute': {
      if (!r.spoke) {
        r.spoke = true;
        say(game, 'Illustrious knight, Don Quixote of La Mancha — I am the Knight of the White Moon. I come to do battle with thee.', 5);
      }
      // the charger gathers, rears high, and drops back onto its forehand
      rearWant = smoothstep(0.35, 1.2, r.t) * (1 - smoothstep(1.9, 2.7, r.t));
      turnWant = steerToward(r, bearing, 0.6, dt) * 0.3;
      if (r.t >= 3) { r.state = 'charge'; r.t = 0; }
      break;
    }
    case 'charge': {
      speedWant = r.chargeSpeed; accel = 4.6;
      couchWant = r.t > 0.6 ? 1 : 0;
      if (dist > 5) {
        // lead the player, and ride to pass him on the left (lance side)
        const lead = clamp(dist / Math.max(6, r.speed + p.speed), 0, 1.6);
        const tx = p.pos.x + Math.sin(p.yaw) * p.speed * lead - fz * PASS_OFFSET;
        const tz = p.pos.z + Math.cos(p.yaw) * p.speed * lead + fx * PASS_OFFSET;
        turnWant = steerToward(r, Math.atan2(tx - r.pos.x, tz - r.pos.z), TURN_RATE, dt);
      }
      if (ahead < -1.5) {                                            // passed (or missed) him
        r.state = 'overrun'; r.t = 0; r.pass++; r.runDist = 0;
        r.runGoal = 55 + 20 * hash1(r.pass * 17 + 3);
      }
      break;
    }
    case 'overrun': {
      const k = r.runDist / r.runGoal;
      speedWant = k < 0.55 ? r.chargeSpeed : 7; decel = 5;
      if (r.runDist >= r.runGoal) {
        r.state = 'wheel'; r.t = 0;
        const d = angleDiff(r.yaw, bearing);
        r.wheelDir = Math.abs(d) > 0.05 ? Math.sign(d) : (r.pass % 2 ? 1 : -1);
        if (r.taunts < 2 && r.pass % 2 === 1 && p.alive) { say(game, TAUNTS[(r.pass >> 1) % TAUNTS.length], 3.5); r.taunts++; }
      }
      break;
    }
    case 'wheel': {
      speedWant = 6.5;
      r.yaw = wrapAngle(r.yaw + r.wheelDir * 0.8 * dt);              // wide arc, ~8 m radius
      turnWant = -r.wheelDir;
      if (Math.abs(angleDiff(r.yaw, bearing)) < 0.15 || r.t > 9) { r.state = 'dress'; r.t = 0; }
      break;
    }
    case 'dress': {
      speedWant = 2.6;
      turnWant = steerToward(r, bearing, 1.3, dt) * 0.5;
      if (r.t >= 0.8) { r.state = 'charge'; r.t = 0; }
      break;
    }
    default: {                                                       // 'halt': the player has fallen — rein in and salute
      speedWant = 0; decel = 9;
      rearWant = r.speed < 1.5 ? smoothstep(0.2, 0.9, r.t) * (1 - smoothstep(1.4, 2.2, r.t)) * 0.7 : 0;
      break;
    }
  }

  // weighty speed changes; recoil bleeds off
  const dv = speedWant - r.speed;
  r.speed += clamp(dv, -decel * dt, accel * dt);
  r.recoil = Math.max(0, r.recoil - dt * 1.7);
  r.couch = damp(r.couch, couchWant, couchWant > r.couch ? 5 : 3, dt);
  r.rear = damp(r.rear, rearWant, 7, dt);
  r.turn = damp(r.turn, turnWant, 5, dt);

  fx = Math.sin(r.yaw); fz = Math.cos(r.yaw);
  r.pos.x += fx * r.speed * dt;
  r.pos.z += fz * r.speed * dt;
  r.vel.set(fx * r.speed, 0, fz * r.speed);
  if (r.state === 'overrun') r.runDist += r.speed * dt;
  placeVisual(game, r);
  driveRigs(r, dt);
  updateTargets(game, r, dist, ahead);
}

/** Frozen duel (title / victory / paused): keep him posed and idle, nothing advances. */
function updateIdle(game, r, dt) {
  r.speed = damp(r.speed, 0, 4, dt);
  r.couch = damp(r.couch, 0, 3, dt);
  r.rear = damp(r.rear, 0, 6, dt);
  r.vel.set(0, 0, 0);
  r.hazards[0].active = false;
  placeVisual(game, r);
  driveRigs(r, dt);
}

function updateUnhorsed(game, r, dt) {
  r.t += dt;
  // riderless charger bolts, veering away
  r.speed += clamp(17 - r.speed, -6 * dt, 7 * dt);
  r.yaw = wrapAngle(r.yaw + r.wheelDir * 0.12 * dt);
  r.pos.x += Math.sin(r.yaw) * r.speed * dt;
  r.pos.z += Math.cos(r.yaw) * r.speed * dt;
  r.vel.set(0, 0, 0);
  r.couch = damp(r.couch, 0, 4, dt);
  r.recoil = Math.max(0, r.recoil - dt);
  r.turn = damp(r.turn, 0, 4, dt);
  r.rear = damp(r.rear, 0, 6, dt);
  placeVisual(game, r);
  driveRigs(r, dt);
  if (r.t > 4.5) r.horse.group.visible = _v1.copy(r.pos).sub(game.player.pos).lengthSq() < 150 * 150;

  // the knight: a heavy backward tumbling arc, then a skid in the dust
  const kg = r.knight.group;
  if (!r.landed) {
    r.kVel.y -= GRAVITY * dt;
    kg.position.addScaledVector(r.kVel, dt);
    kg.rotateX(r.kSpin * dt);
    const ground = game.world.heightAt(kg.position.x, kg.position.z) + 0.3;
    if (kg.position.y <= ground && r.kVel.y < 0) {
      r.landed = true; r.skid = 1;
      kg.position.y = ground;
      kg.rotation.order = 'YXZ';
      kg.rotation.set(-Math.PI / 2, Math.atan2(-r.kVel.x, -r.kVel.z) + Math.PI, 0.18);   // flat on his back
      game.fx.burst('dust', kg.position, DUST_LAND);
      game.fx.shake(0.7, 0.6);
      SND_THUD.pos = kg.position; game.audio.play('giantStep', SND_THUD);
      game.hud.dialogue('DON QUIXOTE', 'Dulcinea del Toboso is the fairest woman in the world — and thou art vanquished, knight.', 6);
    }
  } else if (r.skid > 0.02) {
    r.skid = damp(r.skid, 0, 3.2, dt);
    kg.position.x += r.kVel.x * r.skid * dt;
    kg.position.z += r.kVel.z * r.skid * dt;
    kg.position.y = game.world.heightAt(kg.position.x, kg.position.z) + 0.3;
    if (r.skid > 0.25 && (game.frame & 3) === 0) game.fx.burst('dust', kg.position, DUST_SKID);
  }
  if (r.t >= 7) { game.removeEnemy(r); disposeRival(game, r); }
}

// ----------------------------------------------------------------------------- module
export default {
  name: 'rival',

  init(game) {
    G = game;
    mats = makeMaterials();
    // stand-in geometry is only needed when the model factories are absent
    if (!(game.factories.horse && game.factories.knight)) fallbackGeo = buildFallbackGeometry();

    game.spawners.rival = (opts) => spawnRival(game, opts);

    game.events.on('run:start', () => {
      for (let i = rivals.length - 1; i >= 0; i--) disposeRival(game, rivals[i]);
      rivals.length = 0;
    });

    game.debug.spawnRival = (dist = 120, tier = 0) => {
      const at = pickGround(game, dist, { x: 0, z: 0 });
      return game.spawn('rival', { pos: at, tier });
    };
    game.debug.rivalInfo = () => {
      const r = rivals[rivals.length - 1];
      if (!r) return null;
      const p = game.player;
      return {
        state: r.state, t: +r.t.toFixed(2), hp: r.hp, alive: r.alive, pass: r.pass, hits: r.hits,
        x: +r.pos.x.toFixed(2), z: +r.pos.z.toFixed(2), yaw: +r.yaw.toFixed(3), speed: +r.speed.toFixed(2),
        couch: +r.couch.toFixed(2), rear: +r.rear.toFixed(2),
        dist: +Math.hypot(p.pos.x - r.pos.x, p.pos.z - r.pos.z).toFixed(2),
        hazard: r.hazards[0].active, weak: r.weakPoints[0].active, bodyMult: r.weakPoints[0].mult,
        standIn: !(game.factories.horse && game.factories.knight), count: rivals.length,
      };
    };
  },

  update(dt, game) {
    for (let i = rivals.length - 1; i >= 0; i--) {
      const r = rivals[i];
      try {
        if (r.disposed) { rivals.splice(i, 1); continue; }
        if (r.state === 'unhorsed') updateUnhorsed(game, r, dt);
        else if (game.state === 'playing' || game.state === 'dead') updateAlive(game, r, dt);
        else updateIdle(game, r, dt);
      } catch (err) {
        if (!r._warned) { r._warned = true; console.warn('[rival] update failed', err); }
      }
    }
  },
};
