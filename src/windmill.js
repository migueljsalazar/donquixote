/**
 * windmill.js — the La Mancha windmill model factory + the windmills standing in the landscape.
 *
 *   game.factories.windmill({ scale, seed, ruined }) -> { group, tower, cap, hub, sails[4], height, update, dispose }
 *   game.world.windmillSites  [{ id, pos, mill, claimed, ruined }]   (stable objects, see game.js)
 *   game.debug.gotoMill()     teleports the player ~40 m from the nearest site, facing it
 *
 * All mills share the same handful of merged geometries and three materials, so a mill costs
 * 7 draw calls up close (tower, cap, hub, 4 sails) and 3 at distance (tower, cap, merged rotor).
 */
import * as THREE from './three.js';
import { clamp, damp, hash2, mulberry32, smoothstep, TAU } from './util.js';

const TOWER_H = 9.5;          // masonry height
const CAP_H = 3.6;            // cone height above the masonry
const SAIL_LEN = 8.5;         // hub centre to sail tip
const HUB_Y = 1.15, HUB_Z = 4.4, HUB_TILT = -0.08;   // hub in cap space; axle tilts slightly skyward
const CELL = 330, SITE_CHANCE = 0.45;
const KEEP_R = 1100, DROP_R = 1250, MILL_R = 900, LOD_NEAR = 300, LOD_FAR = 340;

// --------------------------------------------------------------------------- tiny geometry merger
const _m = new THREE.Matrix4(), _nm = new THREE.Matrix3(), _v = new THREE.Vector3();
const _q = new THREE.Quaternion(), _e = new THREE.Euler(), _s = new THREE.Vector3(), _p = new THREE.Vector3();
const _c = new THREE.Color(), _up = new THREE.Vector3(0, 1, 0), _d = new THREE.Vector3();

class Merge {
  constructor() { this.p = []; this.n = []; this.uv = []; this.c = []; this.idx = []; this.count = 0; }
  /** Append `geo` transformed by `mat`, tinted `color` (optionally a per-vertex tint callback). */
  add(geo, mat, color, tint = null) {
    const pos = geo.attributes.position, nor = geo.attributes.normal, uv = geo.attributes.uv;
    _nm.getNormalMatrix(mat);
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(mat);
      this.p.push(_v.x, _v.y, _v.z);
      const k = tint ? tint(_v) : 1;
      this.c.push(color.r * k, color.g * k, color.b * k);
      if (nor) { _v.fromBufferAttribute(nor, i).applyMatrix3(_nm).normalize(); this.n.push(_v.x, _v.y, _v.z); } else this.n.push(0, 1, 0);
      if (uv) this.uv.push(uv.getX(i), uv.getY(i)); else this.uv.push(0.5, 0.5);
    }
    if (geo.index) { const a = geo.index.array; for (let i = 0; i < a.length; i++) this.idx.push(a[i] + this.count); }
    else for (let i = 0; i < pos.count; i++) this.idx.push(i + this.count);
    this.count += pos.count;
    geo.dispose();
    return this;
  }
  /** Append at position / euler rotation / scale. */
  put(geo, color, x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, tint = null) {
    _m.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(sx, sy, sz));
    return this.add(geo, _m, color, tint);
  }
  /** Tapered round timber from a to b. */
  beam(ax, ay, az, bx, by, bz, r0, r1, color, sides = 6) {
    _d.set(bx - ax, by - ay, bz - az);
    const len = _d.length();
    _q.setFromUnitVectors(_up, _d.normalize());
    _m.compose(_p.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, _s.set(1, 1, 1));
    return this.add(new THREE.CylinderGeometry(r1, r0, len, sides, 1), _m, color);
  }
  build(recomputeNormals = false) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    g.setIndex(this.idx);
    if (recomputeNormals) g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  }
}

// --------------------------------------------------------------------------- palette
const COL = {
  lime: new THREE.Color(1, 1, 1),                 // multiplied by the plaster texture
  stone: new THREE.Color(0.62, 0.56, 0.47),
  door: new THREE.Color(0.2, 0.13, 0.08),
  hole: new THREE.Color(0.035, 0.03, 0.028),
  soot: new THREE.Color(0.16, 0.13, 0.11),
  thatch: new THREE.Color(0.17, 0.135, 0.105),
  timber: new THREE.Color(0.3, 0.215, 0.14),
  timberDark: new THREE.Color(0.2, 0.145, 0.1),
  canvas: new THREE.Color(0.86, 0.79, 0.64),
  canvasDirty: new THREE.Color(0.66, 0.58, 0.45),
  iron: new THREE.Color(0.1, 0.095, 0.09),
};

// --------------------------------------------------------------------------- procedural lime plaster
function makePlasterTextures() {
  const W = 512, H = 256;
  if (typeof document === 'undefined') return { map: null, bump: null };
  const rnd = mulberry32(1605);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const bv = document.createElement('canvas'); bv.width = W; bv.height = H;
  const c = cv.getContext('2d'), b = bv.getContext('2d');
  c.fillStyle = '#ece5d6'; c.fillRect(0, 0, W, H);
  b.fillStyle = '#808080'; b.fillRect(0, 0, W, H);
  // trowelled blotches: warm / cool lime patches, repeated across the seam
  for (let i = 0; i < 520; i++) {
    const x = rnd() * W, y = rnd() * H, r = 6 + rnd() * 34, warm = rnd();
    const a = 0.03 + rnd() * 0.06;
    c.fillStyle = warm > 0.5 ? `rgba(255,250,236,${a})` : `rgba(${150 + warm * 60 | 0},${128 + warm * 50 | 0},${96 + warm * 40 | 0},${a})`;
    b.fillStyle = `rgba(${rnd() > 0.5 ? 255 : 0},${rnd() > 0.5 ? 255 : 0},128,${0.05 + rnd() * 0.06})`;
    for (const ox of [-W, 0, W]) {
      c.beginPath(); c.ellipse(x + ox, y, r * (1 + rnd()), r * 0.6, rnd() * 3, 0, TAU); c.fill();
      b.beginPath(); b.ellipse(x + ox, y, r, r * 0.5, rnd() * 3, 0, TAU); b.fill();
    }
  }
  // patches where the lime has fallen and the rubble masonry shows
  for (let i = 0; i < 9; i++) {
    const x = rnd() * W, y = 30 + rnd() * (H - 50), r = 7 + rnd() * 16;
    c.fillStyle = `rgba(${150 + rnd() * 30 | 0},${118 + rnd() * 25 | 0},${84 + rnd() * 20 | 0},0.75)`;
    b.fillStyle = 'rgba(40,40,40,0.8)';
    c.beginPath(); b.beginPath();
    for (let k = 0; k < 9; k++) {
      const a = (k / 9) * TAU, rr = r * (0.55 + rnd() * 0.6);
      c.lineTo(x + Math.cos(a) * rr * 1.5, y + Math.sin(a) * rr);
      b.lineTo(x + Math.cos(a) * rr * 1.5, y + Math.sin(a) * rr);
    }
    c.fill(); b.fill();
    c.fillStyle = 'rgba(70,52,38,0.5)';
    for (let k = 0; k < 6; k++) c.fillRect(x - r + rnd() * 2 * r, y - r * 0.6 + rnd() * r * 1.2, 5 + rnd() * 8, 1.2);
  }
  // rain streaks running down from the eave (canvas y = 0 is the top of the wall)
  for (let i = 0; i < 80; i++) {
    const x = rnd() * W, len = 30 + rnd() * 150, w = 1 + rnd() * 5;
    const g = c.createLinearGradient(0, 0, 0, len);
    const a = 0.05 + rnd() * 0.14;
    g.addColorStop(0, `rgba(92,76,58,${a})`); g.addColorStop(1, 'rgba(92,76,58,0)');
    c.fillStyle = g; c.fillRect(x, 0, w, len);
  }
  // ochre dust splashed up from the ground, damp at the plinth
  const g2 = c.createLinearGradient(0, H * 0.62, 0, H);
  g2.addColorStop(0, 'rgba(176,138,88,0)'); g2.addColorStop(0.75, 'rgba(170,132,84,0.32)'); g2.addColorStop(1, 'rgba(120,92,60,0.6)');
  c.fillStyle = g2; c.fillRect(0, H * 0.62, W, H * 0.38);
  // hairline cracks in the lime
  for (let i = 0; i < 26; i++) {
    let x = rnd() * W, y = rnd() * H;
    c.strokeStyle = `rgba(60,48,40,${0.25 + rnd() * 0.35})`; c.lineWidth = 0.6 + rnd() * 0.9;
    b.strokeStyle = 'rgba(0,0,0,0.9)'; b.lineWidth = 1.4;
    c.beginPath(); b.beginPath(); c.moveTo(x, y); b.moveTo(x, y);
    const n = 5 + (rnd() * 9 | 0);
    for (let k = 0; k < n; k++) { x += (rnd() - 0.5) * 16; y += 4 + rnd() * 12; c.lineTo(x, y); b.lineTo(x, y); }
    c.stroke(); b.stroke();
  }
  // fine grain
  for (let i = 0; i < 5000; i++) {
    const v = rnd();
    c.fillStyle = v > 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(90,70,50,0.05)';
    c.fillRect(rnd() * W, rnd() * H, 1.5, 1.5);
    b.fillStyle = v > 0.5 ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)';
    b.fillRect(rnd() * W, rnd() * H, 2, 2);
  }
  const map = new THREE.CanvasTexture(cv), bump = new THREE.CanvasTexture(bv);
  map.colorSpace = THREE.SRGBColorSpace;
  for (const t of [map, bump]) { t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.ClampToEdgeWrapping; t.anisotropy = 4; }
  return { map, bump };
}

// --------------------------------------------------------------------------- shared geometry
const TOWER_PROFILE = [
  [3.55, -1.4], [3.55, 0.0], [3.5, 0.55], [3.32, 0.7], [3.27, 2.2], [3.2, 4.0], [3.12, 6.0], [3.04, 8.0],
  [2.98, 9.25], [3.06, 9.32], [3.06, 9.5],
].map(([r, y]) => new THREE.Vector2(r, y));
const CAP_PROFILE = [[3.42, -0.22], [3.34, 0.0], [2.72, 1.05], [1.75, 2.2], [0.75, 3.18], [0.12, 3.55], [0, 3.6]]
  .map(([r, y]) => new THREE.Vector2(r, y));
const towerR = (y) => 3.3 - 0.034 * y;   // wall radius at height y (matches the taper of TOWER_PROFILE)

/** Door, windows and mooring posts shared by the pristine and the ruined tower. */
function addTowerDetails(M, rnd, ruined) {
  // arched plank door, slightly proud of a dark reveal, 35 degrees round from the sails
  const a = 0.62, r = towerR(1.2);
  const arch = new THREE.Shape();
  arch.moveTo(-0.62, 0); arch.lineTo(-0.62, 1.55); arch.absarc(0, 1.55, 0.62, Math.PI, 0, true); arch.lineTo(0.62, 0); arch.lineTo(-0.62, 0);
  const frame = new THREE.Shape();
  frame.moveTo(-0.8, 0); frame.lineTo(-0.8, 1.55); frame.absarc(0, 1.55, 0.8, Math.PI, 0, true); frame.lineTo(0.8, 0); frame.lineTo(-0.8, 0);
  M.put(new THREE.ExtrudeGeometry(frame, { depth: 0.3, bevelEnabled: false, curveSegments: 8 }), COL.stone,
    Math.sin(a) * (r - 0.2), 0.02, Math.cos(a) * (r - 0.2), 0, a, 0);
  M.put(new THREE.ExtrudeGeometry(arch, { depth: 0.3, bevelEnabled: false, curveSegments: 8 }), ruined ? COL.hole : COL.door,
    Math.sin(a) * (r - 0.16), 0.03, Math.cos(a) * (r - 0.16), 0, a, 0);
  // stone step
  M.put(new THREE.BoxGeometry(1.9, 0.22, 0.8), COL.stone, Math.sin(a) * (r + 0.25), 0.02, Math.cos(a) * (r + 0.25), 0, a, 0);
  // deep-set windows: two on the body, a ring of ventanillos under the eave
  const win = (ang, y, w, h) => {
    const rr = towerR(y);
    M.put(new THREE.BoxGeometry(w + 0.2, h + 0.2, 0.2), COL.stone, Math.sin(ang) * (rr - 0.05), y, Math.cos(ang) * (rr - 0.05), 0, ang, 0);
    M.put(new THREE.BoxGeometry(w, h, 0.2), COL.hole, Math.sin(ang) * (rr - 0.02), y, Math.cos(ang) * (rr - 0.02), 0, ang, 0);
  };
  win(a + 0.05, 4.6, 0.55, 0.7); win(a + 2.6, 5.4, 0.5, 0.6); win(a - 1.9, 3.3, 0.5, 0.6);
  if (!ruined) for (let i = 0; i < 12; i++) win((i + 0.5) * (TAU / 12), 8.55, 0.3, 0.34);
  // mooring posts (hitos) in an arc behind the mill, where the tail pole is lashed
  for (let i = 0; i < 7; i++) {
    const ang = Math.PI + (i - 3) * 0.42, pr = 10.2 + rnd() * 0.5, h = 0.75 + rnd() * 0.3;
    M.put(new THREE.CylinderGeometry(0.13, 0.2, h + 0.8, 6), COL.stone, Math.sin(ang) * pr, h / 2 - 0.4, Math.cos(ang) * pr,
      (rnd() - 0.5) * 0.16, rnd() * 3, (rnd() - 0.5) * 0.16);
  }
}

function buildTowerGeo() {
  const rnd = mulberry32(77);
  const M = new Merge();
  M.put(new THREE.LatheGeometry(TOWER_PROFILE, 32), COL.lime, 0, 0, 0);
  addTowerDetails(M, rnd, false);
  return M.build();
}

/** Cone cap + dormer + windshaft + tail pole, in cap space (y = 0 at the top of the masonry). */
function buildCapGeo(phiLength = TAU, ruined = false) {
  const rnd = mulberry32(31);
  const M = new Merge();
  // thatch tint: streaky around the cone, sun-bleached toward the eave
  const tint = (v) => 0.8 + 0.35 * hash2(Math.atan2(v.x, v.z) * 14, v.y * 1.5) + (v.y < 0.6 ? 0.25 : 0);
  M.put(new THREE.LatheGeometry(CAP_PROFILE, 24, 0, phiLength), COL.thatch, 0, 0, 0, 0, 0, 0, 1, 1, 1, tint);
  // ridge battens holding the covering down
  for (let i = 0; i < 8; i++) {
    const a = (i + 0.5) * (phiLength / 8);
    M.beam(Math.sin(a) * 3.36, 0.02, Math.cos(a) * 3.36, Math.sin(a) * 0.5, 3.36, Math.cos(a) * 0.5, 0.05, 0.035, COL.timberDark, 4);
  }
  M.put(new THREE.CylinderGeometry(0.05, 0.09, 1.1, 5), COL.timberDark, 0, 3.9, 0);          // finial
  if (!ruined) M.put(new THREE.CylinderGeometry(3.3, 3.3, 0.14, 24, 1, true), COL.timberDark, 0, -0.16, 0);  // curb ring
  // dormer the windshaft pokes through
  M.put(new THREE.BoxGeometry(1.5, 1.25, 2.4), COL.timberDark, 0, 0.95, 2.3, HUB_TILT, 0, 0);
  M.put(new THREE.BoxGeometry(1.75, 0.12, 2.6), COL.thatch, 0, 1.64, 2.3, HUB_TILT, 0, 0);
  // windshaft out to the hub
  M.beam(0, HUB_Y - 0.25, 0.8, 0, HUB_Y - 0.02, HUB_Z - 0.2, 0.3, 0.24, COL.timber, 8);
  if (!ruined) {
    // palo de gobierno: the long tail pole from the back of the cap down to the mooring posts, with braces
    M.beam(0, 1.5, -2.2, 0, -8.85, -10.4, 0.2, 0.12, COL.timber, 6);
    M.beam(2.4, 0.5, -1.9, 0, -4.2, -6.7, 0.09, 0.07, COL.timberDark, 5);
    M.beam(-2.4, 0.5, -1.9, 0, -4.2, -6.7, 0.09, 0.07, COL.timberDark, 5);
    M.beam(0, -8.8, -10.35, 0.9 + rnd() * 0.2, -9.4, -10.6, 0.03, 0.03, COL.canvasDirty, 4);   // lashing rope
  }
  return M.build();
}

/** One sail (aspa) in sail space: +Y runs out from the hub, the lattice faces +Z. */
function addSail(M, mat, len = SAIL_LEN, broken = false) {
  const rnd = mulberry32(broken ? 9 : 5);
  const T = new THREE.Matrix4();
  const at = (geo, color, x, y, z, rx = 0, ry = 0, rz = 0, tint = null) => {
    T.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(1, 1, 1)).premultiply(mat);
    M.add(geo, T, color, tint);
  };
  const y0 = 1.55, W = 1.0;
  // stout square stock, tapering to the tip
  at(new THREE.CylinderGeometry(broken ? 0.13 : 0.085, 0.17, len, 4, 1), COL.timber, 0, len / 2, 0, 0, Math.PI / 4, 0);
  // ladder-like frame: four long rails, cross bars every ~0.7 m
  const span = len - y0;
  for (const x of [-W, -W * 0.5, W * 0.5, W]) {
    const short = broken ? span * (0.55 + rnd() * 0.45) : span;
    at(new THREE.BoxGeometry(0.07, short, 0.07), COL.timberDark, x, y0 + short / 2, 0.09);
  }
  const rungs = Math.round(span / 0.7);
  for (let i = 0; i <= rungs; i++) {
    if (broken && rnd() < 0.3) continue;
    at(new THREE.BoxGeometry(W * 2 + 0.16, 0.06, 0.06), COL.timber, 0, y0 + (i / rungs) * span, 0.03, 0, 0, broken ? (rnd() - 0.5) * 0.2 : 0);
  }
  // canvas: lashed over three quarters of the frame, pressed back between the bars by the wind
  const cw = broken ? W * 1.1 : W * 1.55, ch = broken ? span * 0.45 : span - 0.25;
  const cloth = new THREE.PlaneGeometry(cw, ch, 4, rungs * 2);
  const cp = cloth.attributes.position;
  for (let i = 0; i < cp.count; i++) {
    const u = cp.getX(i) / cw + 0.5, v = cp.getY(i) / ch + 0.5;
    const belly = Math.abs(Math.sin(v * Math.PI * rungs)) * (0.05 + 0.09 * Math.sin(u * Math.PI));
    cp.setZ(i, -belly - 0.1 * Math.sin(u * Math.PI) * Math.sin(v * Math.PI) + (broken ? (rnd() - 0.5) * 0.25 : 0));
  }
  cloth.computeVertexNormals();
  const cx = -W + cw / 2;
  const cloTint = (v) => 0.82 + 0.3 * hash2(v.x * 3.1 + v.z * 2.3, v.y * 2.7);
  at(cloth, broken ? COL.canvasDirty : COL.canvas, cx, y0 + 0.12 + ch / 2, 0.14, 0, 0, 0, cloTint);
  // the furled quarter, rolled and tied along the next rail
  if (!broken) at(new THREE.CylinderGeometry(0.1, 0.12, ch, 6, 4), COL.canvasDirty, -W + cw + 0.1, y0 + 0.12 + ch / 2, 0.16, 0, 0, 0, cloTint);
}

function addHub(M) {
  M.put(new THREE.BoxGeometry(0.62, 0.62, 0.7), COL.timberDark, 0, 0, 0, 0, 0, Math.PI / 4);
  M.put(new THREE.CylinderGeometry(0.2, 0.26, 0.5, 8), COL.iron, 0, 0, 0.5, Math.PI / 2, 0, 0);
  for (let i = 0; i < 4; i++) {          // iron straps clamping the stocks
    const a = i * Math.PI / 2;
    M.put(new THREE.BoxGeometry(0.42, 0.1, 0.42), COL.iron, -Math.sin(a) * 0.75, Math.cos(a) * 0.75, 0, 0, 0, a);
  }
}

function buildRuinTowerGeo() {
  const rnd = mulberry32(404);
  const M = new Merge();
  const BITE = 0.9;                                    // direction (angle from +Z) of the collapsed bite
  const lathe = new THREE.LatheGeometry(TOWER_PROFILE, 40);
  const lp = lathe.attributes.position;
  const rim = (ang) => {                               // jagged height of the surviving wall at this bearing
    const d = Math.abs(Math.atan2(Math.sin(ang - BITE), Math.cos(ang - BITE)));
    const seg = Math.round(ang * 40 / TAU);
    return TOWER_H - 0.4 - hash2(seg, 3) * 1.5 - (6.4 + hash2(seg, 9) * 1.2) * smoothstep(1.7, 0.15, d);
  };
  for (let i = 0; i < lp.count; i++) {
    const top = rim(Math.atan2(lp.getX(i), lp.getZ(i)));
    if (lp.getY(i) > top) lp.setY(i, top);
  }
  lathe.computeVertexNormals();
  // scorch: soot licking down from the broken rim, heaviest around the bite
  const scorch = (v) => {
    const ang = Math.atan2(v.x, v.z), drop = rim(ang) - v.y;
    const d = Math.abs(Math.atan2(Math.sin(ang - BITE), Math.cos(ang - BITE)));
    const streak = 0.6 + 0.8 * hash2(Math.round(ang * 40 / TAU), 17);
    return 1 - 0.8 * smoothstep(3.2 * streak, 0, drop) * (0.45 + 0.55 * smoothstep(2.4, 0.3, d));
  };
  M.put(lathe, COL.lime, 0, 0, 0, 0, 0, 0, 1, 1, 1, scorch);
  // dark floor so the hollow reads as gutted, not see-through
  M.put(new THREE.CircleGeometry(3.2, 16), COL.soot, 0, 0.35, 0, -Math.PI / 2, 0, 0);
  addTowerDetails(M, rnd, true);
  // rubble: masonry blocks spilled out of the bite, a scatter all round
  for (let i = 0; i < 26; i++) {
    const spill = i < 18;
    const ang = spill ? BITE + (rnd() - 0.5) * 1.5 : rnd() * TAU;
    const r = spill ? 1.2 + rnd() * rnd() * 7.5 : 3.8 + rnd() * 3;
    const sz = 0.35 + rnd() * (spill ? 0.95 : 0.5);
    const g = new THREE.DodecahedronGeometry(sz * 0.62, 0);
    _c.copy(COL.lime).multiplyScalar(rnd() < 0.3 ? 0.35 : 0.7 + rnd() * 0.3);
    if (rnd() < 0.4) _c.copy(COL.stone);
    M.put(g, _c, Math.sin(ang) * r, sz * 0.22 + (spill ? Math.max(0, 2.2 - r * 0.45) : 0), Math.cos(ang) * r,
      rnd() * 3, rnd() * 3, rnd() * 3, 1 + rnd() * 0.6, 0.6 + rnd() * 0.3, 1);
  }
  return M.build();
}

/** Everything wooden in the wreck that does not sit on the cap: snapped sails on the ground, splintered timbers. */
function buildRuinDebrisGeo() {
  const rnd = mulberry32(88);
  const M = new Merge();
  const T = new THREE.Matrix4();
  // two snapped sails lying where they fell (flat on the ground, one propped on the rubble)
  T.compose(_p.set(4.6, 0.25, 6.2), _q.setFromEuler(_e.set(-Math.PI / 2 + 0.06, 0.5, 0.0)), _s.set(1, 1, 1));
  addSail(M, T, 6.4, true);
  T.compose(_p.set(-6.5, 0.2, 2.0), _q.setFromEuler(_e.set(-Math.PI / 2 - 0.12, -1.9, 0.1)), _s.set(1, 1, 1));
  addSail(M, T, 5.2, true);
  // the tail pole, fallen behind
  M.beam(1.2, 0.25, -3.6, -1.8, 0.2, -11.5, 0.2, 0.13, COL.timber, 6);
  // splintered timbers
  for (let i = 0; i < 14; i++) {
    const ang = rnd() * TAU, r = 3.6 + rnd() * 5, len = 1.2 + rnd() * 2.8, tilt = rnd() < 0.3 ? 0.5 + rnd() * 0.5 : rnd() * 0.12;
    const x = Math.sin(ang) * r, z = Math.cos(ang) * r, yaw = rnd() * TAU;
    M.beam(x, 0.12, z, x + Math.sin(yaw) * len * Math.cos(tilt), 0.12 + Math.sin(tilt) * len, z + Math.cos(yaw) * len * Math.cos(tilt),
      0.07 + rnd() * 0.05, 0.03 + rnd() * 0.05, rnd() < 0.3 ? COL.soot : COL.timberDark, 4);
  }
  return M.build();
}

// --------------------------------------------------------------------------- shared assets
let A = null;
function assets() {
  if (A) return A;
  const tex = makePlasterTextures();
  const plaster = new THREE.MeshStandardMaterial({ map: tex.map, bumpMap: tex.bump, bumpScale: 1.6, roughness: 0.93, metalness: 0, vertexColors: true });
  const ruinPlaster = plaster.clone(); ruinPlaster.side = THREE.DoubleSide;
  const wood = new THREE.MeshStandardMaterial({ roughness: 0.86, metalness: 0.02, vertexColors: true, side: THREE.DoubleSide });
  const I = new THREE.Matrix4();
  const sail = new Merge(); addSail(sail, I);
  const hub = new Merge(); addHub(hub);
  const rotor = new Merge(); addHub(rotor);
  for (let i = 0; i < 4; i++) addSail(rotor, new THREE.Matrix4().makeRotationZ(i * Math.PI / 2));
  const stub = new Merge(); addSail(stub, I, 3.1, true);
  A = {
    plaster, ruinPlaster, wood,
    tower: buildTowerGeo(), cap: buildCapGeo(), sail: sail.build(), hub: hub.build(), rotor: rotor.build(),
    ruinTower: buildRuinTowerGeo(), ruinCap: buildCapGeo(4.3, true), ruinDebris: buildRuinDebrisGeo(), stub: stub.build(),
  };
  return A;
}

// --------------------------------------------------------------------------- factory
function shadowed(mesh, cast = true, receive = true) { mesh.castShadow = cast; mesh.receiveShadow = receive; return mesh; }

function createWindmill(opts = {}) {
  const a = assets();
  const scale = opts.scale || 1, ruined = !!opts.ruined;
  const rnd = mulberry32((opts.seed | 0) * 2654435761 + 12345);
  const group = new THREE.Group(); group.name = ruined ? 'windmill-ruin' : 'windmill';
  group.scale.setScalar(scale);
  const tower = new THREE.Group(), cap = new THREE.Group(), hub = new THREE.Object3D();
  group.add(tower, cap); cap.add(hub);
  hub.position.set(0, HUB_Y, HUB_Z); hub.rotation.x = HUB_TILT;
  const sails = [];
  const sailMeshes = [];
  let rotorMesh = null, hubMesh = null;

  tower.add(shadowed(new THREE.Mesh(ruined ? a.ruinTower : a.tower, ruined ? a.ruinPlaster : a.plaster)));
  if (ruined) {
    tower.add(shadowed(new THREE.Mesh(a.ruinDebris, a.wood)));
    // the cap has slumped into the bite: tip the cone toward it about the horizontal axis across the bite
    cap.position.set(1.15, 6.9, 0.9);
    cap.quaternion.setFromAxisAngle(_v.set(0.62, 0, -0.78).normalize(), 0.72);
    cap.add(shadowed(new THREE.Mesh(a.ruinCap, a.wood)));
    hub.add(hubMesh = shadowed(new THREE.Mesh(a.hub, a.wood)));
    hub.rotation.z = 0.5;
    for (let i = 0; i < 4; i++) {
      const s = new THREE.Object3D(); s.rotation.z = i * Math.PI / 2; hub.add(s); sails.push(s);
      if (i === 1 || i === 2) s.add(shadowed(new THREE.Mesh(a.stub, a.wood)));
    }
  } else {
    cap.position.y = TOWER_H;
    cap.add(shadowed(new THREE.Mesh(a.cap, a.wood)));
    hub.add(hubMesh = shadowed(new THREE.Mesh(a.hub, a.wood)));
    for (let i = 0; i < 4; i++) {
      const s = new THREE.Object3D(); s.rotation.z = i * Math.PI / 2; hub.add(s); sails.push(s);
      const mesh = shadowed(new THREE.Mesh(a.sail, a.wood)); s.add(mesh); sailMeshes.push(mesh);
    }
    rotorMesh = shadowed(new THREE.Mesh(a.rotor, a.wood)); rotorMesh.visible = false; hub.add(rotorMesh);
    hub.rotation.z = rnd() * TAU;
  }

  let omega = 0, t = rnd() * 10, far = false;
  const phase = rnd() * TAU;
  const inst = {
    group, tower, cap, hub, sails, ruined,
    height: (TOWER_H + CAP_H) * scale,
    radius: 3.6 * scale,
    /** Distance LOD: far = one merged rotor mesh instead of hub + 4 sails. */
    setFar(v) {
      if (ruined || v === far) return;
      far = v;
      rotorMesh.visible = v; hubMesh.visible = !v;
      for (let i = 0; i < 4; i++) sailMeshes[i].visible = !v;
    },
    update(dt, state) {
      if (ruined) return;
      const target = state && state.sailSpeed !== undefined ? state.sailSpeed : 0.45;
      omega = damp(omega, target, 0.7, dt);             // heavy rotor: slow to spin up, slow to stop
      t += dt;
      // gusts make the rotation surge a little; each sail sags under its own weight as it comes round
      const ang = hub.rotation.z - (omega * (1 + 0.08 * Math.sin(t * 0.9 + phase))) * dt;
      hub.rotation.z = ang < -TAU ? ang + TAU : ang;
      if (far) return;
      const flex = clamp(Math.abs(omega), 0, 2.5);
      for (let i = 0; i < 4; i++) {
        const s = sails[i], sa = ang + i * Math.PI / 2;
        s.rotation.z = i * Math.PI / 2 + 0.012 * Math.sin(sa);
        s.rotation.x = -0.02 - 0.018 * flex + 0.01 * flex * Math.sin(t * 2.3 + i * 1.7 + phase) + 0.004 * Math.sin(t * 9.1 + i * 2.9);
      }
    },
    dispose() { if (group.parent) group.parent.remove(group); },   // geometry / materials are shared
  };
  return inst;
}

// --------------------------------------------------------------------------- landscape sites
const cellCache = new Map();       // 'cx_cz' -> descriptor {id, x, y, z, seed} | null
const siteById = new Map();
const forced = [];                 // descriptors guaranteed in front of the start
const ruinedIds = new Set();
let sites = null, world = null, lastCx = 1e9, lastCz = 1e9, manageT = 0, maxMills = 7;

function cellSite(cx, cz) {
  const id = cx + '_' + cz;
  if (cellCache.has(id)) return cellCache.get(id);
  let d = null;
  if (hash2(cx * 7 + world.seed, cz * 13 - world.seed) < SITE_CHANCE) {
    const jx = (hash2(cx + 91, cz - 17) - 0.5) * 150, jz = (hash2(cx - 53, cz + 29) - 0.5) * 150;
    const top = world.findHilltop((cx + 0.5) * CELL + jx, (cz + 0.5) * CELL + jz, 85, 7);
    let x = top.x, z = top.z;
    const rx = world.roadX(z);
    if (Math.abs(x - rx) < 25) x = rx + (x >= rx ? 1 : -1) * (30 + hash2(cx, cz) * 25);
    if (Math.hypot(x, z) >= 150) d = { id, x, y: world.heightAt(x, z), z, seed: (hash2(cx, cz + 5) * 1e6) | 0 };
  }
  cellCache.set(id, d);
  return d;
}

/** The first chapter needs targets ahead of the start: top the hashed sites up to three in the +Z cone. */
function computeForced() {
  forced.length = 0;
  const ahead = [];
  for (let cx = -2; cx <= 2; cx++) for (let cz = -1; cz <= 2; cz++) {
    const d = cellSite(cx, cz);
    if (!d) continue;
    const dist = Math.hypot(d.x, d.z);
    if (dist >= 180 && dist <= 450 && d.z > Math.abs(d.x) * 0.9) ahead.push(d);
  }
  const spots = [[1, 215], [-1, 305], [1, 400]];
  for (let i = 0; i < spots.length && ahead.length + forced.length < 3; i++) {
    let z = spots[i][1], x = 0, ok = false;
    for (let tries = 0; tries < 4 && !ok; tries++, z += 14) {
      const top = world.findHilltop(world.roadX(z) + spots[i][0] * 75, z, 28, 5);
      x = top.x; z = top.z;
      if (Math.abs(x - world.roadX(z)) < 30) x = world.roadX(z) + spots[i][0] * 42;
      ok = true;
      for (const o of ahead) if (Math.hypot(o.x - x, o.z - z) < 70) ok = false;
    }
    forced.push({ id: 'f' + i, x, y: world.heightAt(x, z), z, seed: 500 + i * 37 });
  }
}

function addSite(d) {
  if (siteById.has(d.id)) return;
  const site = {
    id: d.id, pos: new THREE.Vector3(d.x, d.y, d.z), mill: null, claimed: false, ruined: ruinedIds.has(d.id),
    seed: d.seed, dist: 0, shownRuined: false, farLod: false, obstacle: { x: d.x, z: d.z, r: 3.9, owner: 'windmill' }, hasObstacle: false,
  };
  siteById.set(d.id, site);
  sites.push(site);
}

function scanCells(px, pz) {
  const pcx = Math.floor(px / CELL), pcz = Math.floor(pz / CELL);
  for (let cx = pcx - 4; cx <= pcx + 4; cx++) for (let cz = pcz - 4; cz <= pcz + 4; cz++) {
    const d = cellSite(cx, cz);
    if (d && Math.hypot(d.x - px, d.z - pz) < KEEP_R) addSite(d);
  }
  for (let i = 0; i < forced.length; i++) {
    const d = forced[i];
    if (Math.hypot(d.x - px, d.z - pz) < KEEP_R) addSite(d);
  }
}

function setObstacle(site, on) {
  if (on === site.hasObstacle) return;
  const list = world.obstacles;
  if (on) list.push(site.obstacle);
  else { const i = list.indexOf(site.obstacle); if (i >= 0) list.splice(i, 1); }
  site.hasObstacle = on;
}

function dropMill(site) {
  if (site.mill) { site.mill.dispose(); site.mill = null; }
  site.shownRuined = false;
}

function seatMill(game, site, ruined) {
  dropMill(site);
  const make = game.factories.windmill || createWindmill;
  const mill = make({ scale: 1 + (hash2(site.seed, 3) - 0.5) * 0.14, seed: site.seed, ruined });
  placeMill(game, site, mill);
  game.scene.add(mill.group);
  site.mill = mill; site.shownRuined = ruined;
}

/** Stand the mill on its site with the sails turned into the wind (as the miller would leave them). */
function placeMill(game, site, mill) {
  const w = game.world.wind;
  const yaw = Math.atan2(-w.x, -w.y) + (hash2(site.seed, 11) - 0.5) * 0.5;
  mill.group.position.copy(site.pos);
  mill.group.rotation.set(0, yaw, 0);
  mill.group.visible = true;
}

const byDist = (a, b) => a.dist - b.dist;
const spin = { sailSpeed: 0.45 };

/** 4 Hz housekeeping: site set, which sites carry a mill, ruin swaps, LOD, obstacles. */
function manage(game) {
  const p = game.player.pos;
  const pcx = Math.floor(p.x / CELL), pcz = Math.floor(p.z / CELL);
  if (pcx !== lastCx || pcz !== lastCz) { lastCx = pcx; lastCz = pcz; scanCells(p.x, p.z); }
  for (let i = sites.length - 1; i >= 0; i--) {
    const s = sites[i];
    s.dist = Math.hypot(s.pos.x - p.x, s.pos.z - p.z);
    if (s.ruined) ruinedIds.add(s.id);
    if (s.dist > DROP_R && !s.claimed) {
      dropMill(s); setObstacle(s, false);
      siteById.delete(s.id); sites.splice(i, 1);
    }
  }
  sites.sort(byDist);
  let shown = 0;
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    if (s.claimed) { setObstacle(s, false); if (s.mill && s.mill.setFar) s.mill.setFar(false); continue; }   // giants.js owns it
    const want = s.dist < MILL_R && shown < maxMills;
    if (!want) { dropMill(s); setObstacle(s, false); continue; }
    shown++;
    if (!s.mill || s.shownRuined !== s.ruined) seatMill(game, s, s.ruined);
    s.farLod = s.dist > (s.farLod ? LOD_NEAR : LOD_FAR);      // hysteresis band
    if (s.mill.setFar) s.mill.setFar(s.farLod);
    setObstacle(s, true);
  }
}

function resetRun(game) {
  ruinedIds.clear();
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    s.claimed = false; s.ruined = false;
    if (s.mill) {
      if (s.shownRuined) dropMill(s);          // rebuilt pristine by the next manage pass
      else placeMill(game, s, s.mill);         // undo whatever giants.js did to it
    }
  }
  lastCx = 1e9; manageT = 0;
  manage(game);
}

export default {
  name: 'windmill',

  init(game) {
    world = game.world;
    sites = world.windmillSites;
    assets();                                   // build every geometry / material up front
    game.factories.windmill = createWindmill;
    maxMills = game.quality.tier === 0 ? 5 : 7;
    game.events.on('quality', (e) => { maxMills = e.tier === 0 ? 5 : 7; });
    game.events.on('run:start', () => resetRun(game));
    computeForced();
    manage(game);

    game.debug.gotoMill = (ruined = false) => {
      let best = null;
      for (let i = 0; i < sites.length; i++) if (!best || sites[i].dist < best.dist) best = sites[i];
      if (!best) return null;
      if (ruined) best.ruined = true;
      const p = game.player;
      let dx = p.pos.x - best.pos.x, dz = p.pos.z - best.pos.z;
      const l = Math.hypot(dx, dz) || 1;
      dx /= l; dz /= l;
      p.pos.x = best.pos.x + dx * 40; p.pos.z = best.pos.z + dz * 40;
      p.pos.y = world.heightAt(p.pos.x, p.pos.z);
      p.yaw = Math.atan2(-dx, -dz); p.speed = 0;
      manageT = 0; manage(game);
      return best;
    };
  },

  update(dt, game) {
    if (!sites) return;
    manageT -= game.rawDt || dt;
    if (manageT <= 0) { manageT = 0.25; manage(game); }
    // sails turn with the wind; Quixote's madness whips them faster
    const w = world.wind, wl = Math.hypot(w.x, w.y);
    spin.sailSpeed = clamp(0.3 + 0.3 * wl, 0.35, 0.7) * (1 + 1.3 * world.madness);
    for (let i = 0; i < sites.length; i++) {
      const s = sites[i];
      if (s.mill && !s.claimed) s.mill.update(dt, spin);   // giants.js spins the mill of a site it has claimed
    }
  },
};
