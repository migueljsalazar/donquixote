// SANCHO PANZA on Dapple the donkey — the faithful squire. Not an enemy, cannot be hurt.
// Follows Quixote at a trot, keeps well clear of anything dangerous, and — his real job — carries the
// spare lance: when the player's lance shatters he raises a fresh one and rides in to hand it over.
// Publishes game.world.sancho = { pos, yaw }; emits 'footfall' { who: 'sancho', ... }.
import * as THREE from './three.js';
import { clamp, clamp01, damp, angleDiff, wrapAngle, easeOutBack, smoothstep, TAU } from './util.js';

const MAX_SPEED = 13, ACCEL = 5, DECEL = 8, TURN_RATE = 1.6;
const FOLLOW_BACK = 13, FOLLOW_RIGHT = 6;
const SAFE_DIST = 45, RESUPPLY_SAFE = 30, HAND_DIST = 5.5;
const LOST_DIST = 150, RESEAT_DIST = 45;
const RAISE_DELAY = 0.8, WINE_CHARGES = 2;
const LANCE_LEN = 3.6, LANCE_BELOW_GRIP = 0.9;

// ---- module state (everything hoisted: update() allocates nothing)
const S = {
  root: null, donkey: null, rider: null, fallback: null,
  pos: new THREE.Vector3(), yaw: 0, speed: 0, turn: 0, pitch: 0,
  mode: 'follow',                 // 'follow' | 'standoff' | 'resupply' | 'handover' | 'mourn' | 'idle'
  brokenT: 0, raise: 0, flourish: 0, lanceGone: 0, bearing: 0,
  wine: WINE_CHARGES, markerOn: false, calloutT: 0, wasFight: false, handed: 0,
  phase: 0, lastStep: 0, saddleY: 1.22, snap: true, warned: false, riderOnly: null,
  lancePivot: null, glint: null, tipMat: null, armPivot: null,
};
const _t = new THREE.Vector3(), _f = new THREE.Vector3(), _m = new THREE.Vector3(), _tip = new THREE.Vector3();
const _foot = { who: 'sancho', pos: new THREE.Vector3(), strength: 0.4, hoof: 0 };
const _horseState = { speed: 0, turn: 0, rear: 0, dead: false };
const _riderState = { couch: 0, shield: 0, speed: 0, turn: 0, recoil: 0, lanceIntact: false, dead: false };
const _pub = { pos: S.pos, yaw: 0 };
let _game = null;

// --------------------------------------------------------------------------- tiny geometry merge (vertex colours)
const _mat4 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _p = new THREE.Vector3(), _s = new THREE.Vector3();
function part(list, geo, color, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  _mat4.compose(_p.set(px, py, pz), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(sx, sy, sz));
  g.applyMatrix4(_mat4);
  const n = g.attributes.position.count, col = new Float32Array(n * 3), c = new THREE.Color(color);
  for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  list.push(g);
  geo.dispose();
}
function merge(list) {
  let n = 0;
  for (const g of list) n += g.attributes.position.count;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3);
  let o = 0;
  for (const g of list) {
    pos.set(g.attributes.position.array, o); nor.set(g.attributes.normal.array, o); col.set(g.attributes.color.array, o);
    o += g.attributes.position.count * 3; g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return out;
}
function mesh(list, material, parent) {
  const m = new THREE.Mesh(merge(list), material);
  m.castShadow = true; m.receiveShadow = false;
  parent.add(m);
  return m;
}

// --------------------------------------------------------------------------- stand-in donkey + rider
const COAT = 0x6d665c, COAT_DARK = 0x4a443d, PALE = 0xb9ae9a, HOOF = 0x1f1b18, CLOTH = 0x5a3b24, LINEN = 0x9b8a68,
  SKIN = 0x9a6b50, STRAW = 0xa88a4e, BLANKET = 0x7c3223, LEATHER = 0x3b2618, BEARD = 0x2b221c;

function buildFallback(matte) {
  const g = new THREE.Group();
  const fb = { group: g, legs: [], head: null, tail: null, body: null, riderRoot: null, arm: null };

  // -- barrel, neck, saddle (one mesh that bobs)
  const body = new THREE.Group(); g.add(body); fb.body = body;
  let L = [];
  const barrel = new THREE.CapsuleGeometry(0.31, 0.62, 6, 14);
  const bp = barrel.attributes.position;
  for (let i = 0; i < bp.count; i++) {              // belly sag + narrow chest: reads as an animal, not a pill
    const y = bp.getY(i), z = bp.getZ(i), x = bp.getX(i);
    const along = y / 0.62;                          // capsule axis is Y before we lay it down
    bp.setZ(i, z * (1 + 0.12 * Math.cos(along * 2.2)) + (z < 0 ? 0 : 0.02));
    bp.setX(i, x * (0.92 - 0.08 * along));
  }
  barrel.computeVertexNormals();
  part(L, barrel, COAT, 0, 0.93, -0.02, Math.PI / 2, 0, 0);
  part(L, new THREE.SphereGeometry(0.29, 12, 8), PALE, 0, 0.84, 0.0, 0, 0, 0, 0.86, 0.7, 1.75);           // pale belly
  part(L, new THREE.CylinderGeometry(0.13, 0.2, 0.62, 10), COAT, 0, 1.2, 0.56, 0.86, 0, 0);                // neck
  part(L, new THREE.BoxGeometry(0.035, 0.11, 0.6), COAT_DARK, 0, 1.33, 0.5, 0.86 - Math.PI / 2, 0, 0);     // upright mane
  part(L, new THREE.CylinderGeometry(0.335, 0.335, 0.5, 14, 1, true, -1.9, 3.8), BLANKET, 0, 0.95, -0.05, Math.PI / 2, 0, Math.PI); // saddle blanket
  part(L, new THREE.SphereGeometry(0.2, 10, 6), LEATHER, 0, 1.2, -0.05, 0, 0, 0, 1.0, 0.32, 1.35);         // pack saddle
  part(L, new THREE.SphereGeometry(0.16, 8, 6), LINEN, 0.33, 0.98, -0.36, 0, 0, 0, 0.6, 1, 1.1);           // saddlebags
  part(L, new THREE.SphereGeometry(0.16, 8, 6), LINEN, -0.33, 0.98, -0.36, 0, 0, 0, 0.6, 1, 1.1);
  part(L, new THREE.SphereGeometry(0.11, 8, 6), LEATHER, 0.36, 1.02, 0.12, 0, 0, 0.3, 0.7, 1.4, 0.8);      // wineskin
  mesh(L, matte, body);

  // -- head (nods): long muzzle, pale nose, the famous ears
  const head = new THREE.Group(); head.position.set(0, 1.43, 0.8); body.add(head); fb.head = head;
  L = [];
  part(L, new THREE.CylinderGeometry(0.085, 0.14, 0.46, 10), COAT, 0, -0.1, 0.17, 1.05, 0, 0);
  part(L, new THREE.SphereGeometry(0.15, 10, 8), COAT, 0, 0.02, 0.0, 0, 0, 0, 0.9, 1, 1.05);
  part(L, new THREE.SphereGeometry(0.095, 8, 6), PALE, 0, -0.22, 0.36, 0, 0, 0, 1, 0.95, 1.1);
  for (const sx of [1, -1]) {
    part(L, new THREE.ConeGeometry(0.06, 0.36, 6), COAT_DARK, sx * 0.1, 0.27, -0.06, -0.22, 0, -sx * 0.3, 1, 1, 0.45);
    part(L, new THREE.SphereGeometry(0.022, 6, 4), HOOF, sx * 0.115, 0.03, 0.1);                           // eye
  }
  mesh(L, matte, head);

  // -- legs: shared geometry, pivot at shoulder / hip
  L = [];
  part(L, new THREE.CylinderGeometry(0.085, 0.055, 0.36, 8), COAT, 0, -0.18, 0);
  part(L, new THREE.CylinderGeometry(0.05, 0.04, 0.3, 8), COAT_DARK, 0, -0.5, 0);
  part(L, new THREE.CylinderGeometry(0.048, 0.062, 0.09, 8), HOOF, 0, -0.685, 0.008);
  const legGeo = merge(L);
  const legAt = [[0.16, 0.73, 0.36], [-0.16, 0.73, 0.36], [0.17, 0.73, -0.4], [-0.17, 0.73, -0.4]];
  for (let i = 0; i < 4; i++) {
    const leg = new THREE.Mesh(legGeo, matte);
    leg.position.set(legAt[i][0], legAt[i][1], legAt[i][2]);
    leg.castShadow = true;
    g.add(leg); fb.legs.push(leg);
  }

  // -- tail with tuft
  const tail = new THREE.Group(); tail.position.set(0, 1.08, -0.6); body.add(tail); fb.tail = tail;
  L = [];
  part(L, new THREE.CylinderGeometry(0.03, 0.02, 0.42, 6), COAT, 0, -0.2, -0.04, -0.2, 0, 0);
  part(L, new THREE.ConeGeometry(0.05, 0.22, 6), COAT_DARK, 0, -0.5, -0.1, Math.PI - 0.2, 0, 0);
  mesh(L, matte, tail);

  // -- Sancho: short, round, brown wool, wide straw hat
  const rider = new THREE.Group(); rider.position.set(0, 1.24, -0.05); body.add(rider); fb.riderRoot = rider;
  L = [];
  const torso = new THREE.LatheGeometry([
    new THREE.Vector2(0.0, 0.0), new THREE.Vector2(0.26, 0.02), new THREE.Vector2(0.33, 0.2), new THREE.Vector2(0.31, 0.38),
    new THREE.Vector2(0.23, 0.55), new THREE.Vector2(0.12, 0.63), new THREE.Vector2(0.0, 0.64)], 14);
  part(L, torso, CLOTH, 0, 0, 0, 0.06, 0, 0, 1, 1, 0.92);
  part(L, new THREE.CylinderGeometry(0.325, 0.33, 0.06, 14), LEATHER, 0, 0.2, 0.01, 0.06, 0, 0, 1, 1, 0.93);     // belt
  part(L, new THREE.SphereGeometry(0.15, 12, 9), SKIN, 0, 0.78, 0.03);                                           // head
  part(L, new THREE.SphereGeometry(0.13, 10, 6), BEARD, 0, 0.71, 0.06, 0, 0, 0, 1.02, 0.7, 0.95);                // beard
  part(L, new THREE.SphereGeometry(0.03, 6, 5), SKIN, 0, 0.78, 0.18);                                            // nose
  const hat = new THREE.LatheGeometry([
    new THREE.Vector2(0.36, -0.03), new THREE.Vector2(0.34, 0.0), new THREE.Vector2(0.16, 0.035), new THREE.Vector2(0.14, 0.12),
    new THREE.Vector2(0.09, 0.19), new THREE.Vector2(0.0, 0.2)], 16);
  part(L, hat, STRAW, 0, 0.87, 0.02, -0.1, 0, 0.04);
  for (const sx of [1, -1]) {
    part(L, new THREE.CapsuleGeometry(0.105, 0.3, 4, 8), CLOTH, sx * 0.29, -0.05, 0.14, -0.75, 0, sx * 0.18);    // thigh
    part(L, new THREE.CapsuleGeometry(0.075, 0.3, 4, 8), LINEN, sx * 0.36, -0.36, 0.3, 0.15, 0, sx * 0.06);      // shin
    part(L, new THREE.SphereGeometry(0.08, 8, 6), LEATHER, sx * 0.37, -0.58, 0.33, 0, 0, 0, 0.9, 0.7, 1.6);      // shoe
  }
  part(L, new THREE.CapsuleGeometry(0.075, 0.3, 4, 8), CLOTH, 0.3, 0.36, 0.14, -0.9, 0, 0.25);                   // rein arm
  part(L, new THREE.SphereGeometry(0.06, 6, 5), SKIN, 0.24, 0.24, 0.3);
  mesh(L, matte, rider);

  // lance arm on its own pivot so it can lift the spare aloft
  const arm = new THREE.Group(); arm.position.set(-0.3, 0.52, 0.0); rider.add(arm); fb.arm = arm;
  L = [];
  part(L, new THREE.CapsuleGeometry(0.075, 0.32, 4, 8), CLOTH, 0, -0.2, 0);
  part(L, new THREE.SphereGeometry(0.065, 6, 5), SKIN, 0, -0.43, 0);
  mesh(L, matte, arm);
  return fb;
}

// --------------------------------------------------------------------------- the spare lance + glint
function buildLance(matte) {
  const pivot = new THREE.Group();
  pivot.rotation.order = 'YXZ';
  const L = [];
  const top = LANCE_LEN - LANCE_BELOW_GRIP;
  const shaft = new THREE.LatheGeometry([
    new THREE.Vector2(0.0, -LANCE_BELOW_GRIP), new THREE.Vector2(0.034, -LANCE_BELOW_GRIP + 0.02), new THREE.Vector2(0.03, -0.12),
    new THREE.Vector2(0.023, -0.08), new THREE.Vector2(0.023, 0.1), new THREE.Vector2(0.036, 0.16),
    new THREE.Vector2(0.03, 1.2), new THREE.Vector2(0.017, top - 0.24)], 8);
  part(L, shaft, 0x7a5330, 0, 0, 0);
  const vamplate = new THREE.LatheGeometry([
    new THREE.Vector2(0.03, 0.2), new THREE.Vector2(0.1, 0.17), new THREE.Vector2(0.105, 0.155), new THREE.Vector2(0.035, 0.12)], 12);
  part(L, vamplate, 0x565a5e, 0, 0, 0);
  for (let i = 0; i < 3; i++) part(L, new THREE.CylinderGeometry(0.031, 0.031, 0.07, 8), i === 1 ? 0xb9ae9a : 0x7c3223, 0, 0.5 + i * 0.09, 0);
  const shaftMesh = new THREE.Mesh(merge(L), matte);
  shaftMesh.castShadow = true;
  pivot.add(shaftMesh);

  S.tipMat = new THREE.MeshStandardMaterial({ color: 0xc9cdd2, roughness: 0.28, metalness: 0.95, emissive: 0xffd9a0, emissiveIntensity: 0 });
  const tipGeo = new THREE.LatheGeometry([
    new THREE.Vector2(0.019, 0), new THREE.Vector2(0.03, 0.03), new THREE.Vector2(0.022, 0.1), new THREE.Vector2(0.0, 0.24)], 6);
  const tip = new THREE.Mesh(tipGeo, S.tipMat);
  tip.position.y = top - 0.24;
  pivot.add(tip);

  // star-shaped glint, additive, only drawn while the lance is held aloft
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const x = c.getContext('2d');
  const rg = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  rg.addColorStop(0, 'rgba(255,244,214,1)'); rg.addColorStop(0.18, 'rgba(255,214,140,0.55)'); rg.addColorStop(1, 'rgba(255,190,90,0)');
  x.fillStyle = rg; x.fillRect(0, 0, 64, 64);
  x.globalCompositeOperation = 'lighter';
  for (const [w, h] of [[64, 3], [3, 64]]) {
    const lg = w > h ? x.createLinearGradient(0, 0, 64, 0) : x.createLinearGradient(0, 0, 0, 64);
    lg.addColorStop(0, 'rgba(255,230,170,0)'); lg.addColorStop(0.5, 'rgba(255,246,220,0.95)'); lg.addColorStop(1, 'rgba(255,230,170,0)');
    x.fillStyle = lg; x.fillRect((64 - w) / 2, (64 - h) / 2, w, h);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const glint = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0, fog: false }));
  glint.position.y = top - 0.06;
  glint.visible = false;
  pivot.add(glint);
  S.glint = glint;
  return pivot;
}

// --------------------------------------------------------------------------- helpers
function awake(e) { return e && e.alive && e.pos && (e.madness > 0.3 || e.type === 'rival'); }

/** Place Sancho relative to the player: `back` metres behind, `right` metres to the player's right. */
function seat(game, back, right) {
  const p = game.player, s = Math.sin(p.yaw), c = Math.cos(p.yaw);
  S.pos.x = p.pos.x - s * back - c * right;          // right of a +Z-facing model is -X  ->  (-cos, +sin)
  S.pos.z = p.pos.z - c * back + s * right;
  S.pos.y = game.world.heightAt(S.pos.x, S.pos.z);
  S.yaw = p.yaw; S.speed = 0; S.turn = 0;
}

function clearMarker(game) {
  if (S.markerOn) { game.hud.marker('sancho', null); S.markerOn = false; }
}

function reset(game) {
  seat(game, 12, 6);
  S.mode = 'follow'; S.brokenT = 0; S.raise = 0; S.flourish = 0; S.lanceGone = 0; S.handed = 0;
  S.wine = WINE_CHARGES; S.calloutT = 0; S.wasFight = false;
  clearMarker(game);
}

/** Pursuit / arrival steering toward (tx, tz). `cruise` = speed to hold on arrival (match the knight's pace). */
function drive(game, tx, tz, dt, arriveR, cruise, faceYaw) {
  const dx = tx - S.pos.x, dz = tz - S.pos.z, dist = Math.hypot(dx, dz);
  const fx = Math.sin(S.yaw), fz = Math.cos(S.yaw);
  let wantYaw = S.yaw, want = 0;
  if (dist > arriveR) {
    wantYaw = Math.atan2(dx, dz);
    want = Math.min(MAX_SPEED, cruise + 1.2 + (dist - arriveR) * 0.6);
  } else {
    want = Math.min(cruise, MAX_SPEED);
    wantYaw = faceYaw;
  }
  // light obstacle avoidance: bias the heading away from scenery just ahead
  const obs = game.world.obstacles;
  let avoid = 0;
  if (obs && S.speed > 0.4) {
    for (let i = 0; i < obs.length; i++) {
      const o = obs[i], ox = o.x - S.pos.x, oz = o.z - S.pos.z, r = (o.r || 1) + 0.8;
      const d = Math.hypot(ox, oz);
      if (d > r + 6) continue;
      if (d < r && d > 1e-3) { S.pos.x -= (ox / d) * (r - d); S.pos.z -= (oz / d) * (r - d); }   // never inside a trunk or wall
      if (ox * fx + oz * fz <= 0) continue;                                                       // behind us
      const w = 1 - clamp01((d - r) / 6);
      avoid += (ox * fz - oz * fx > 0 ? -1 : 1) * w * 1.1;                                        // obstacle on the left -> veer right
    }
  }
  const err = angleDiff(S.yaw, wrapAngle(wantYaw + clamp(avoid, -1.3, 1.3)));
  const rate = TURN_RATE * (S.speed < 1 ? 0.75 : 1);
  const dYaw = clamp(err, -rate * dt, rate * dt);
  S.yaw = wrapAngle(S.yaw + dYaw);
  S.turn = damp(S.turn, dt > 0 ? clamp(-dYaw / (TURN_RATE * dt), -1, 1) : 0, 5, dt);              // +1 = turning right
  want *= clamp(1.15 - Math.abs(err) / 1.9, 0.3, 1);                                              // slow down to turn tightly
  S.speed += clamp(want - S.speed, -DECEL * dt, ACCEL * dt);
  if (S.speed < 0.05 && want === 0) S.speed = 0;
  S.pos.x += Math.sin(S.yaw) * S.speed * dt;
  S.pos.z += Math.cos(S.yaw) * S.speed * dt;
  return dist;
}

/** Soft exclusion ring around every awake enemy — he drifts out rather than teleporting. */
function keepClear(game, radius, dt) {
  const en = game.enemies;
  for (let i = 0; i < en.length; i++) {
    const e = en[i];
    if (!awake(e)) continue;
    const dx = S.pos.x - e.pos.x, dz = S.pos.z - e.pos.z, d = Math.hypot(dx, dz), r = radius + (e.radius || 0);
    if (d < r && d > 1e-3) {
      const push = Math.min(r - d, 7 * dt);
      S.pos.x += (dx / d) * push; S.pos.z += (dz / d) * push;
    }
  }
}

/** Pull a target point out of every awake enemy's danger ring (toward Sancho's side of it). */
function safeTarget(game, t, radius) {
  const en = game.enemies;
  for (let i = 0; i < en.length; i++) {
    const e = en[i];
    if (!awake(e)) continue;
    const r = radius + (e.radius || 0) + 1;
    if (Math.hypot(t.x - e.pos.x, t.z - e.pos.z) >= r) continue;
    let dx = S.pos.x - e.pos.x, dz = S.pos.z - e.pos.z, d = Math.hypot(dx, dz);
    if (d < 1e-3) { dx = 1; dz = 0; d = 1; }
    t.x = e.pos.x + (dx / d) * r; t.z = e.pos.z + (dz / d) * r;
  }
}

function nearestAwake(game, x, z) {
  const en = game.enemies;
  let best = null, bd = Infinity;
  for (let i = 0; i < en.length; i++) {
    const e = en[i];
    if (!awake(e)) continue;
    const d = Math.hypot(e.pos.x - x, e.pos.z - z);
    if (d < bd) { bd = d; best = e; }
  }
  return best;
}

function emitFoot(hoof, worldPos) {
  _foot.hoof = hoof;
  if (worldPos) _foot.pos.copy(worldPos); else _foot.pos.copy(S.pos);
  _game.events.emit('footfall', _foot);
}

// --------------------------------------------------------------------------- simulation
function simulate(dt, game) {
  const p = game.player, st = game.state;
  const pdx = p.pos.x - S.pos.x, pdz = p.pos.z - S.pos.z, pDist = Math.hypot(pdx, pdz);
  const ps = Math.sin(p.yaw), pc = Math.cos(p.yaw);
  const faceP = Math.atan2(pdx, pdz);

  if (st === 'title' || st === 'loading') {
    seat(game, 0.8, 3.5);
    S.mode = 'idle';
    clearMarker(game);
    return;
  }
  if (st === 'dead') {
    S.mode = 'mourn';
    clearMarker(game);
    drive(game, p.pos.x - pc * 3.8, p.pos.z + ps * 3.8, dt, 1.2, 0, faceP);
    if (pDist < 3.3 && pDist > 1e-3) { S.pos.x -= (pdx / pDist) * (3.3 - pDist); S.pos.z -= (pdz / pDist) * (3.3 - pDist); }   // not on top of the fallen horse
    return;
  }
  if (st !== 'playing') {                       // victory etc.: ease to a halt where he stands
    S.mode = 'idle';
    clearMarker(game);
    drive(game, S.pos.x, S.pos.z, dt, 1, 0, faceP);
    return;
  }

  // ---- lost? quietly re-seat behind the camera so he is never seen popping in
  if (pDist > LOST_DIST) {
    game.camera.getWorldDirection(_f);
    let fx = _f.x, fz = _f.z, fl = Math.hypot(fx, fz);
    if (fl < 0.2) { fx = ps; fz = pc; fl = 1; }
    fx /= fl; fz /= fl;
    S.pos.x = p.pos.x - fx * RESEAT_DIST + fz * 5;
    S.pos.z = p.pos.z - fz * RESEAT_DIST - fx * 5;
    // if that is somehow in front of the lens (odd camera), fall back to straight behind the knight
    const cp = game.camera.position;
    if ((S.pos.x - cp.x) * fx + (S.pos.z - cp.z) * fz > 0) { S.pos.x = p.pos.x - ps * RESEAT_DIST; S.pos.z = p.pos.z - pc * RESEAT_DIST; }
    _t.copy(S.pos); safeTarget(game, _t, SAFE_DIST); S.pos.x = _t.x; S.pos.z = _t.z;
    S.yaw = Math.atan2(p.pos.x - S.pos.x, p.pos.z - S.pos.z);
    S.speed = Math.min(MAX_SPEED, p.speed);
    S.snap = true;                              // new ground: take its height at once instead of easing from the old spot
  }

  const broken = p.lance && p.lance.intact === false;
  const foe = nearestAwake(game, p.pos.x, p.pos.z);
  const fight = !!foe && (Math.hypot(foe.pos.x - p.pos.x, foe.pos.z - p.pos.z) < 95 || Math.hypot(foe.pos.x - S.pos.x, foe.pos.z - S.pos.z) < 70);
  S.calloutT -= dt;

  // ---- lance resupply bookkeeping
  if (broken) {
    S.brokenT += dt;                            // (director.js voices the call-out on 'lance:shatter')
  } else {
    S.brokenT = 0;
    clearMarker(game);
  }
  const offering = broken && S.brokenT >= RAISE_DELAY;

  if (offering) {
    S.mode = 'resupply';
    _t.set(p.pos.x, 0, p.pos.z);
    safeTarget(game, _t, RESUPPLY_SAFE);
    drive(game, _t.x, _t.z, dt, 3.2, 0, faceP);
    keepClear(game, RESUPPLY_SAFE, dt);
    _m.set(S.pos.x, S.pos.y + S.saddleY + 2.4, S.pos.z);
    game.hud.marker('sancho', _m, 'NEW LANCE');
    S.markerOn = true;
    if (pDist < HAND_DIST) {
      p.restoreLance();
      clearMarker(game);
      game.hud.toast('A fresh lance!', 2.2);
      p.heal(8);
      game.addScore(150, S.pos, 'RE-ARMED');
      // (audio.js plays 'lanceReady' on the 'lance:restore' event restoreLance() just emitted)
      S.flourish = 1.5; S.handed++; S.brokenT = 0;
    }
  } else if (S.flourish > 0) {
    // hold still, facing the knight, while the lance changes hands
    S.mode = 'handover';
    drive(game, S.pos.x, S.pos.z, dt, 1, 0, faceP);
  } else if (fight) {
    // peel off to the far side of the knight from the danger and wait there
    S.mode = 'standoff';
    let ex = p.pos.x - foe.pos.x, ez = p.pos.z - foe.pos.z, ed = Math.hypot(ex, ez);
    if (ed < 1e-3) { ex = -ps; ez = -pc; ed = 1; }
    const reach = Math.max(ed + 22, SAFE_DIST + 12 + (foe.radius || 0));
    _t.set(foe.pos.x + (ex / ed) * reach, 0, foe.pos.z + (ez / ed) * reach);
    safeTarget(game, _t, SAFE_DIST);
    drive(game, _t.x, _t.z, dt, 2.5, 0, faceP);
    keepClear(game, SAFE_DIST, dt);
    if (!S.wasFight && S.calloutT <= 0) {
      game.hud.dialogue('SANCHO', foe.type === 'giant'
        ? 'Look well, your worship — those are windmills, not giants!'
        : 'Have a care, señor! I shall guard the baggage from here.', 4);
      S.calloutT = 14;
    }
  } else {
    // trot along behind-right of the knight, matching his pace on arrival; halt when he halts
    S.mode = 'follow';
    const tx = p.pos.x - ps * FOLLOW_BACK - pc * FOLLOW_RIGHT;
    const tz = p.pos.z - pc * FOLLOW_BACK + ps * FOLLOW_RIGHT;
    if (S.wine > 0 && p.hp < p.maxHp * 0.35) drive(game, p.pos.x, p.pos.z, dt, 3.2, 0, faceP);   // hurry in with the wineskin
    else drive(game, tx, tz, dt, 1.6, p.speed > 0.6 ? p.speed : 0, p.speed > 0.6 ? p.yaw : faceP);
  }
  S.wasFight = fight;

  // ---- wineskin
  if (S.wine > 0 && p.alive && p.hp > 0 && p.hp < p.maxHp * 0.35 && pDist < HAND_DIST) {
    S.wine--;
    p.heal(30);
    game.hud.toast('A swallow of wine restores you', 2.6);
    game.hud.dialogue('SANCHO', 'Drink, señor — a little wine mends all wounds.', 4);
    game.audio.play('ui', { pos: S.pos, volume: 0.7 });
  }
}

// --------------------------------------------------------------------------- presentation
function present(dt, game) {
  const w = game.world, t = game.time, p = game.player;
  // terrain following + slope pitch (nose up when the ground ahead is higher)
  const fx = Math.sin(S.yaw), fz = Math.cos(S.yaw);
  const gy = w.heightAt(S.pos.x, S.pos.z);
  S.pos.y = S.snap ? gy : damp(S.pos.y, gy, 18, dt);
  const slope = Math.atan2(w.heightAt(S.pos.x + fx * 0.7, S.pos.z + fz * 0.7) - w.heightAt(S.pos.x - fx * 0.7, S.pos.z - fz * 0.7), 1.4);
  S.pitch = S.snap ? -slope : damp(S.pitch, -slope, 6, dt);
  S.snap = false;
  S.root.position.copy(S.pos);
  S.root.rotation.set(S.pitch, S.yaw, -S.turn * 0.07 * clamp01(S.speed / 6));
  _pub.yaw = S.yaw;

  const moving = clamp01(S.speed / 2.5);
  const bowed = S.mode === 'mourn' && S.speed < 0.5 ? 1 : 0;

  if (S.donkey) {
    _horseState.speed = S.speed; _horseState.turn = S.turn;
    S.donkey.update(dt, _horseState);
    if (S.rider) {
      _riderState.speed = S.speed; _riderState.turn = S.turn;
      S.rider.update(dt, _riderState);
      S.rider.group.rotation.x = damp(S.rider.group.rotation.x, bowed * 0.36, 2.5, dt);
    }
  }
  if (S.fallback) {
    // two-beat trot: diagonal pairs swing together; stride ~1.5 m per cycle
    const fb = S.fallback;
    S.phase += (S.speed / 1.5) * dt;
    const ph = S.phase * TAU, swing = 0.62 * moving;
    for (let i = 0; i < 4; i++) {
      const a = ph + (i === 0 || i === 3 ? 0 : Math.PI);
      fb.legs[i].rotation.x = Math.sin(a) * swing;
      fb.legs[i].position.y = 0.73 + Math.max(0, Math.cos(a)) * 0.06 * moving;   // lift on the forward swing
    }
    const breathe = Math.sin(t * 1.7) * 0.006;
    fb.body.position.y = Math.abs(Math.sin(ph)) * 0.045 * moving + breathe;
    fb.body.rotation.x = Math.sin(ph * 2 + 0.6) * 0.018 * moving;
    fb.head.rotation.x = damp(fb.head.rotation.x, 0.12 + Math.sin(ph * 2) * 0.09 * moving + Math.sin(t * 0.6) * 0.05 * (1 - moving) + bowed * 0.75, 6, dt);
    fb.head.rotation.y = Math.sin(t * 0.43) * 0.22 * (1 - moving);
    fb.tail.rotation.z = Math.sin(t * 2.3) * 0.25 + Math.sin(ph) * 0.2 * moving;
    fb.tail.rotation.x = -0.25 * moving;
    fb.riderRoot.position.y = 1.24 + Math.sin(ph * 2 - 0.9) * 0.03 * moving;     // he jounces a beat behind the donkey
    fb.riderRoot.rotation.x = damp(fb.riderRoot.rotation.x, Math.sin(ph * 2 - 0.9) * 0.035 * moving + bowed * 0.42, 2.5, dt);
    fb.riderRoot.rotation.z = Math.sin(ph) * 0.03 * moving;
    fb.arm.rotation.x = -2.55 * S.raise - 0.25;
    fb.arm.rotation.z = -0.22 + 0.15 * S.raise;
    // synthetic hoof cadence: two beats per cycle
    const step = Math.floor(S.phase * 2);
    if (step !== S.lastStep) {
      S.lastStep = step;
      if (S.speed > 0.8 && game.state === 'playing') emitFoot(step & 1 ? 1 : 0, null);
    }
  }

  // ---- the spare lance: carried upright, raised when needed, tilted to the knight on hand-over
  const offering = S.mode === 'resupply';
  S.flourish = Math.max(0, S.flourish - dt);
  if (S.flourish <= 0 && S.lanceGone > 0) S.lanceGone = Math.max(0, S.lanceGone - dt);
  const fl = S.flourish > 0 ? 1 - S.flourish / 1.5 : 0;                  // 0..1 through the hand-over
  const raiseTarget = offering || (S.flourish > 0 && fl < 0.6) ? 1 : 0;
  S.raise = damp(S.raise, raiseTarget, raiseTarget ? 5 : 3, dt);
  const up = easeOutBack(S.raise);                                       // overshoots as he thrusts it up
  const lp = S.lancePivot;
  const sway = Math.sin(t * 3.1) * 0.05 * S.raise + Math.sin(S.phase * TAU * 2) * 0.025 * moving;
  // bearing of the knight in Sancho's frame, for the hand-over tilt
  const rel = angleDiff(S.yaw, Math.atan2(p.pos.x - S.pos.x, p.pos.z - S.pos.z));
  const tilt = S.flourish > 0 ? Math.sin(Math.min(1, fl * 1.6) * Math.PI * 0.5) * 1.0 : 0;
  S.bearing = tilt > 0 ? damp(S.bearing, rel, 8, dt) : damp(S.bearing, 0, 4, dt);
  lp.position.set(-0.44 - 0.06 * up, S.saddleY + 0.1 + 0.88 * up, 0.02 + 0.2 * up);
  lp.rotation.set(-0.13 * (1 - S.raise) + 0.08 * up + sway + tilt, S.bearing, sway * 0.7 - 0.04);
  // handed over at the end of the flourish; a fresh one slides out of the pack a moment later
  if (S.flourish > 0 && fl > 0.8 && S.lanceGone === 0) S.lanceGone = 1.2;
  const shown = S.flourish > 0 && fl > 0.8 ? 1 - smoothstep(0.8, 1, fl) : S.lanceGone > 0 ? easeOutBack(1 - S.lanceGone / 1.2) * (S.flourish > 0 ? 0 : 1) : 1;
  lp.scale.setScalar(Math.max(0.001, shown));
  // glint: slow pulse with a sharp flare every couple of seconds
  const flare = Math.pow(Math.max(0, Math.sin(t * 2.6)), 12);
  const g = S.raise * (0.35 + 0.65 * flare);
  S.tipMat.emissiveIntensity = g * 1.4;
  S.glint.visible = g > 0.03;
  if (S.glint.visible) {
    S.glint.material.opacity = Math.min(1, g * 1.2);
    const cd = S.glint.getWorldPosition(_tip).distanceTo(game.camera.position);
    S.glint.scale.setScalar((0.5 + 0.9 * flare) * (1 + cd * 0.035));     // stays readable far off
    S.glint.material.rotation = t * 0.4;
  }
}

// --------------------------------------------------------------------------- perf: shadow-pass gating
// Sancho usually rides behind the chase camera, where neither he nor his long low-sun shadow can be seen.
// His ~34 shadow-pass draw calls are only paid while he, or the far end of his shadow, is in front of the camera.
const _casters = [];
let _castOn = true;
function gateShadows(game) {
  if (_casters.length === 0) return;
  const e = game.camera.matrixWorld.elements, sd = game.world.sunDir;
  const fx = -e[8], fy = -e[9], fz = -e[10];
  const d0 = (S.pos.x - e[12]) * fx + (S.pos.y - e[13]) * fy + (S.pos.z - e[14]) * fz;
  const d1 = d0 - (sd.x * fx + sd.z * fz) * 10;      // shadow tip, cast away from the sun
  const on = d0 > -1.5 || d1 > -1.5;
  if (on !== _castOn) { _castOn = on; for (let i = 0; i < _casters.length; i++) _casters[i].castShadow = on; }
}

// --------------------------------------------------------------------------- module
export default {
  name: 'sancho',

  init(game) {
    _game = game;
    const root = new THREE.Group();
    root.name = 'sancho';
    root.rotation.order = 'YXZ';
    S.root = root;
    const matte = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });

    // preferred: the shared model factories; otherwise a hand-built stand-in
    try {
      if (game.factories.horse) {
        const d = game.factories.horse({ kind: 'donkey' });
        if (d && d.group && typeof d.update === 'function') {
          S.donkey = d;
          root.add(d.group);
          d.onFootfall = (hoof, worldPos) => { if (game.state === 'playing') emitFoot(hoof, worldPos); };
          if (game.factories.knight && d.saddle) {
            const r = game.factories.knight({ kind: 'sancho' });
            if (r && r.group && typeof r.update === 'function') { S.rider = r; d.saddle.add(r.group); }
          }
          if (d.saddle) {
            root.updateWorldMatrix(true, true);
            S.saddleY = clamp(d.saddle.getWorldPosition(_t).y, 0.7, 1.8);
          }
        }
      }
    } catch (err) {
      console.warn('[module:sancho] factory build failed, using stand-in', err);
      if (S.donkey && S.donkey.group) root.remove(S.donkey.group);
      S.donkey = null; S.rider = null; S.saddleY = 1.22;
    }
    if (!S.donkey || !S.rider) {
      const fb = buildFallback(matte);
      S.fallback = fb;
      if (S.donkey) {                     // real donkey, stand-in rider: keep only the rider, seated on the saddle
        fb.group.remove(fb.body);
        for (const leg of fb.legs) { fb.group.remove(leg); leg.visible = false; }
        for (const c of fb.body.children.slice()) if (c !== fb.riderRoot) fb.body.remove(c);
        fb.body.position.set(0, 0, 0);
        root.add(fb.body);
        fb.riderOffset = S.saddleY - 1.24;
        fb.body.position.y = fb.riderOffset;
        S.fallback = null;                // static stand-in rider; the factory donkey drives the motion
        S.riderOnly = fb;
      } else {
        root.add(fb.group);
      }
    }
    S.lancePivot = buildLance(matte);
    root.add(S.lancePivot);
    game.scene.add(root);
    _casters.length = 0; _castOn = true;
    root.traverse((o) => { if (o.isMesh && o.castShadow) _casters.push(o); });

    game.world.sancho = _pub;
    reset(game);
    S.snap = true;
    game.events.on('run:start', () => { reset(game); S.snap = true; });
    game.events.on('state', (e) => { if (e && e.to === 'title') S.snap = true; });

    game.debug.sanchoInfo = () => ({
      mode: S.mode, pos: [+S.pos.x.toFixed(2), +S.pos.y.toFixed(2), +S.pos.z.toFixed(2)], yaw: +S.yaw.toFixed(3),
      speed: +S.speed.toFixed(2), distToPlayer: +Math.hypot(game.player.pos.x - S.pos.x, game.player.pos.z - S.pos.z).toFixed(2),
      raise: +S.raise.toFixed(2), wine: S.wine, handed: S.handed, markerOn: S.markerOn,
      model: S.donkey ? (S.rider ? 'factory' : 'factory donkey + stand-in rider') : 'stand-in',
    });
  },

  update(dt, game) {
    if (!S.root) return;
    try {
      if (dt > 0) simulate(dt, game);
      else if (game.state === 'title' || game.state === 'loading') seat(game, 0.8, 3.5);
      present(dt, game);
      gateShadows(game);
    } catch (err) {
      if (!S.warned) { S.warned = true; console.warn('[module:sancho] update failed', err); }
    }
  },
};
