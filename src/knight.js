/**
 * knight.js — rider model factory (Don Quixote, the Knight of the White Moon, Sancho Panza).
 *
 * game.factories.knight({ kind }) -> { group, lanceTip, lanceBase, update(dt, state), dispose(), kind }
 * Origin = the seat point (pelvis on the saddle), facing +Z, LEFT = +X, RIGHT = -X.
 *
 * Rig: legs hang from the root (they stay on the horse), the torso group pivots at the pelvis and carries
 * spine -> chest -> neck/head and both arms. The lance lives in ROOT space with an explicit upright->couched
 * pose arc (so the steel point is exactly controllable), and the arms/legs follow with analytic two-bone IK.
 */
import * as THREE from './three.js';
import { TAU, clamp, clamp01, damp, lerp, smoothstep, noise2 } from './util.js';

const LANCE_LEN = 3.6;
const GRIP_BACK = 0.75;                 // shaft behind the grip (butt end)
const TIP_Z = LANCE_LEN - GRIP_BACK;    // steel point, in lance space (+Z along the shaft)
const STUMP_Z = 0.9;                    // where a shattered lance ends
const CLOAK_SEG = 7, CLOAK_COLS = 5, CLOAK_L = 0.13;
const PEN_COLS = 5, PEN_ROWS = 3, PEN_Z = 2.36;
const TATTER = [1, 0.4, 0.85, 0.25, 0.7];

// ----------------------------------------------------------------------------- build helpers (init-time only)
const _e = new THREE.Euler(), _bp = new THREE.Vector3(), _bs = new THREE.Vector3(), _bq = new THREE.Quaternion();
const _col = new THREE.Color(), _col2 = new THREE.Color();

function M(x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx) {
  return new THREE.Matrix4().compose(_bp.set(x, y, z), _bq.setFromEuler(_e.set(rx, ry, rz)), _bs.set(sx, sy, sz));
}
/** Tapered tube hanging from the origin down -Y (limb segment convention). */
const cyl = (rTop, rBot, len, seg = 9) => new THREE.CylinderGeometry(rTop, rBot, len, seg, 1).translate(0, -len / 2, 0);
const sph = (r, ws = 10, hs = 7) => new THREE.SphereGeometry(r, ws, hs);
const dome = (r, ws = 10, hs = 4) => new THREE.SphereGeometry(r, ws, hs, 0, TAU, 0, Math.PI / 2);
const lathe = (pts, seg = 12, ps = 0, pl = TAU) => new THREE.LatheGeometry(pts.map((p) => new THREE.Vector2(p[0], p[1])), seg, ps, pl);

/** Push the front of a lathed breastplate into a keel (ridge down the sternum). */
function keel(geo, amount, halfWidth) {
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i);
    if (z > 0) p.setZ(i, z + amount * Math.pow(Math.max(0, 1 - Math.abs(x) / halfWidth), 2));
  }
  geo.computeVertexNormals();
  return geo;
}

/** Merges many small parts into ONE mesh with vertex colours and up to 3 material groups. */
class Builder {
  constructor() { this.parts = [[], [], []]; this.count = [0, 0, 0]; }
  /** mat: 0 metal, 1 cloth/leather/skin, 2 double-sided cloth. wear = brightness breakup, rust = [hex, amount]. */
  add(geo, m, color, mat = 0, wear = 0.14, rust = null) {
    if (m) geo.applyMatrix4(m);
    const g = geo.index ? geo.toNonIndexed() : geo;
    const pos = g.attributes.position, n = pos.count;
    const col = new Float32Array(n * 3);
    _col.set(color);
    if (rust) _col2.set(rust[0]);
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const k = 1 + wear * noise2(x * 23 + y * 17, z * 23 - y * 11);
      let r = _col.r * k, gg = _col.g * k, b = _col.b * k;
      if (rust) {
        const t = smoothstep(-0.25, 0.55, noise2(x * 9 + 3.1, z * 9 + y * 7)) * rust[1];
        r = lerp(r, _col2.r, t); gg = lerp(gg, _col2.g, t); b = lerp(b, _col2.b, t);
      }
      col[i * 3] = r; col[i * 3 + 1] = gg; col[i * 3 + 2] = b;
    }
    this.parts[mat].push({ pos: pos.array, nor: g.attributes.normal.array, col });
    this.count[mat] += n;
    if (g !== geo) geo.dispose();
    return this;
  }
  build(mats) {
    const total = this.count[0] + this.count[1] + this.count[2];
    const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3), col = new Float32Array(total * 3);
    const geo = new THREE.BufferGeometry();
    const used = [];
    let o = 0;
    for (let m = 0; m < 3; m++) {
      if (!this.count[m]) continue;
      geo.addGroup(o, this.count[m], used.length);
      used.push(mats[m]);
      for (const p of this.parts[m]) { pos.set(p.pos, o * 3); nor.set(p.nor, o * 3); col.set(p.col, o * 3); o += p.pos.length / 3; }
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const mesh = new THREE.Mesh(geo, used.length === 1 ? used[0] : used);
    mesh.castShadow = true;
    mesh.userData.tris = total / 3;
    return mesh;
  }
}

// ----------------------------------------------------------------------------- shared materials / textures
let MAT = null;
function ensureMaterials() {
  if (MAT) return MAT;
  const std = (o) => new THREE.MeshStandardMaterial(Object.assign({ vertexColors: true }, o));
  MAT = {
    rust: std({ metalness: 0.42, roughness: 0.45, side: THREE.DoubleSide }),   // no env map in the scene: keep diffuse response, sharper sun glint
    bright: std({ metalness: 0.52, roughness: 0.24, side: THREE.DoubleSide }),
    cloth: std({ metalness: 0, roughness: 0.92 }),
    clothDS: std({ metalness: 0, roughness: 0.95, side: THREE.DoubleSide }),
    moon: null,
  };
  // heater-shield face: white field, silver crescent moon, worn border
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#ece9e1'; g.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 260; i++) { g.fillStyle = `rgba(90,84,74,${0.03 + (i % 5) * 0.012})`; g.fillRect((i * 53) % 128, (i * 97) % 128, 1 + (i % 3), 1 + (i % 7)); }
  g.fillStyle = '#9aa2ad'; g.beginPath(); g.arc(64, 54, 30, 0, TAU); g.fill();
  g.fillStyle = '#ece9e1'; g.beginPath(); g.arc(75, 47, 25, 0, TAU); g.fill();
  g.strokeStyle = '#7d848e'; g.lineWidth = 2; g.beginPath(); g.arc(64, 54, 30, 0.9, 3.6); g.stroke();
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  MAT.moon = new THREE.MeshStandardMaterial({ map: tex, metalness: 0.15, roughness: 0.55 });
  return MAT;
}

// ----------------------------------------------------------------------------- per-kind proportions & palette
const KINDS = {
  quixote: {
    h: 1.0, sw: 0.2, chestR: 0.16, waistR: 0.118, arm: [0.31, 0.29], armR: 0.04, leg: [0.47, 0.49], legR: 0.058,
    footY: -0.75, neck: 0.3, metal: 'rust', lanceR: 1,
    steel: 0x77716a, rustC: [0x5b3823, 0.55], coat: 0x8d7650, breech: 0x5a4a36, skin: 0xb48a68, boot: 0x3f2c1e,
  },
  whiteMoon: {
    h: 1.0, sw: 0.235, chestR: 0.195, waistR: 0.155, arm: [0.3, 0.28], armR: 0.054, leg: [0.45, 0.47], legR: 0.076,
    footY: -0.72, neck: 0.27, metal: 'bright', lanceR: 1.45,
    steel: 0xc9ced6, rustC: null, coat: 0xe9e6de, breech: 0x9aa0a8, skin: 0xb48a68, boot: 0xc9ced6,
  },
  sancho: {
    h: 0.84, sw: 0.2, chestR: 0.2, waistR: 0.225, arm: [0.25, 0.23], armR: 0.052, leg: [0.37, 0.38], legR: 0.078,
    footY: -0.6, neck: 0.25, metal: 'rust', lanceR: 0,
    steel: 0x4a4540, rustC: null, coat: 0x5e432b, breech: 0x4b4136, skin: 0xb9805e, boot: 0x33251a,
  },
};
const BRASS = 0xb48d3c, LEATHER = 0x6a4a2e, BEARD = 0xe4e0d5, CLOAK_RED = 0x7c2b22, ASH = 0xa68b63, POINT = 0xb9bab6;

// ----------------------------------------------------------------------------- runtime temps (no per-frame allocs)
const _d = new THREE.Vector3(), _ax = new THREE.Vector3(), _perp = new THREE.Vector3(), _up = new THREE.Vector3();
const _y = new THREE.Vector3(), _z = new THREE.Vector3(), _t = new THREE.Vector3(), _f = new THREE.Vector3(), _n = new THREE.Vector3();
const _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
const X_AXIS = new THREE.Vector3(1, 0, 0), Y_AXIS = new THREE.Vector3(0, 1, 0), Z_AXIS = new THREE.Vector3(0, 0, 1);
const POLE_ARM_R = new THREE.Vector3(-0.55, -0.35, -0.75), POLE_ARM_L = new THREE.Vector3(0.7, -0.5, -0.5);
const POLE_LEG_L = new THREE.Vector3(0.45, 0.1, 1), POLE_LEG_R = new THREE.Vector3(-0.45, 0.1, 1);
const DEFAULT_STATE = { couch: 0, shield: 0, speed: 0, turn: 0, recoil: 0, lanceIntact: true, dead: false };

/**
 * Analytic two-bone IK. `upper` is a joint whose child segment runs down local -Y for l1, `lower` is the next
 * joint (child of upper, at (0,-l1,0)) whose segment runs down -Y for l2. `target` is in upper's parent space.
 * The elbow/knee bends toward `pole`.
 */
function solveLimb(upper, lower, target, l1, l2, pole) {
  _d.copy(target).sub(upper.position);
  let dist = _d.length();
  if (dist < 1e-4) { _d.set(0, -1, 0); dist = 1e-4; } else _d.multiplyScalar(1 / dist);
  dist = clamp(dist, Math.abs(l1 - l2) + 0.01, (l1 + l2) * 0.999);
  const a = Math.acos(clamp((l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist), -1, 1));   // shoulder offset angle
  const b = Math.acos(clamp((l1 * l1 + l2 * l2 - dist * dist) / (2 * l1 * l2), -1, 1));     // interior elbow angle
  _ax.crossVectors(_d, pole);
  if (_ax.lengthSq() < 1e-6) _ax.set(1, 0, 0);
  _ax.normalize();
  _perp.crossVectors(_ax, _d);                                             // unit, toward the pole
  _up.copy(_d).multiplyScalar(Math.cos(a)).addScaledVector(_perp, Math.sin(a));
  _y.copy(_up).negate();
  _z.crossVectors(_ax, _y);
  _m.makeBasis(_ax, _y, _z);                                               // local X = bend axis, local -Y = upper bone
  upper.quaternion.setFromRotationMatrix(_m);
  lower.rotation.x = -(Math.PI - b);
}

// ----------------------------------------------------------------------------- geometry per body part
function buildPelvis(K, kind, mats) {
  const b = new Builder();
  b.add(sph(0.16, 10, 6), M(0, 0.02, -0.01, 0, 0, 0, 1.05, 0.72, 0.95), K.breech, 1);
  if (kind === 'sancho') {
    // saddlebags, bedroll and the wineskin (bota)
    b.add(new THREE.BoxGeometry(0.1, 0.24, 0.26, 2, 2, 2), M(0.3, -0.2, -0.3, 0, 0, -0.12), LEATHER, 1, 0.3);
    b.add(new THREE.BoxGeometry(0.1, 0.24, 0.26, 2, 2, 2), M(-0.3, -0.2, -0.3, 0, 0, 0.12), LEATHER, 1, 0.3);
    b.add(new THREE.BoxGeometry(0.11, 0.1, 0.27), M(0.3, -0.1, -0.3, 0, 0, -0.12), 0x4a3320, 1, 0.2);
    b.add(new THREE.BoxGeometry(0.11, 0.1, 0.27), M(-0.3, -0.1, -0.3, 0, 0, 0.12), 0x4a3320, 1, 0.2);
    b.add(new THREE.CylinderGeometry(0.075, 0.075, 0.5, 8), M(0, 0.06, -0.3, 0, 0, Math.PI / 2), 0x7a6a4c, 1, 0.3);
    b.add(sph(0.085, 8, 6), M(-0.31, -0.02, -0.08, 0.3, 0, 0.2, 0.75, 1.5, 0.9), 0x2f2118, 1, 0.25);
    b.add(cyl(0.018, 0.026, 0.07, 6), M(-0.33, 0.16, -0.12, 0.3, 0, 0.2), 0x8a7a5a, 1);
  } else {
    // skirt of the buff coat / surcoat flaring over the saddle, and the tassets hanging over the thighs
    const long = kind === 'whiteMoon' ? -0.2 : -0.1;
    b.add(lathe([[K.waistR * 1.05, 0.12], [K.waistR * 1.5, 0.0], [K.waistR * 2.0, long]], 12), M(0, 0, -0.02, 0, 0, 0, 1, 1, 0.9), K.coat, 2, 0.2);
    for (const s of [1, -1]) {
      const g = new THREE.CylinderGeometry(0.1, 0.125, 0.2, 5, 2, true, -0.9, 1.8);
      b.add(g, M(s * 0.125, 0.0, 0.13, -0.95, s * 0.35, 0), K.steel, 0, 0.16, K.rustC);
    }
  }
  return b.build(mats);
}

function buildAbdomen(K, kind, mats) {
  const b = new Builder(), h = K.h;
  const pts = kind === 'sancho'
    ? [[0.17, -0.02], [K.waistR, 0.08 * h], [K.waistR * 1.04, 0.16 * h], [K.chestR, 0.26 * h]]
    : [[K.waistR * 1.15, -0.02], [K.waistR, 0.1 * h], [K.waistR * 1.05, 0.22 * h]];
  b.add(lathe(pts, 12), M(0, 0, kind === 'sancho' ? 0.03 : 0, 0, 0, 0, 1, 1, 0.86), K.coat, 1, 0.2);
  // belt
  const beltR = K.waistR * (kind === 'sancho' ? 1.05 : 1.08);
  b.add(new THREE.CylinderGeometry(beltR, beltR, kind === 'sancho' ? 0.07 : 0.04, 12, 1, true), M(0, 0.1 * h, kind === 'sancho' ? 0.03 : 0, 0, 0, 0, 1, 1, 0.88), 0x2c2018, 2, 0.2);
  b.add(new THREE.BoxGeometry(0.06, 0.06, 0.02), M(0, 0.1 * h, beltR * 0.88 + (kind === 'sancho' ? 0.03 : 0)), BRASS, 0, 0.2);
  return b.build(mats);
}

function buildChest(K, kind, mats) {
  const b = new Builder(), h = K.h, R = K.chestR, W = K.waistR;
  if (kind === 'sancho') {
    b.add(lathe([[W * 1.02, -0.1], [R * 1.05, 0.0], [R, 0.1], [R * 0.8, 0.17], [0.07, 0.215]], 12), M(0, 0, 0.01, 0, 0, 0, 1, 1, 0.9), K.coat, 1, 0.22);
    b.add(lathe([[0.075, 0.2], [0.1, 0.19], [0.11, 0.165]], 10), M(), 0xb9a98a, 1, 0.15);          // shirt collar
    for (const s of [1, -1]) b.add(sph(0.075, 8, 6), M(s * K.sw, 0.19 * h + 0.02, 0, 0, 0, 0, 1, 0.8, 1), 0xb9a98a, 1, 0.15);
  } else {
    const steel = kind === 'whiteMoon';
    // cuirass with a keeled breast; the White Moon wears a white surcoat over it
    const cu = keel(lathe([[W * 1.06, -0.13], [W * 1.1, -0.05], [R, 0.07], [R * 1.02, 0.14], [R * 0.82, 0.21], [0.075, 0.255]], 12), steel ? 0.02 : 0.035, R * 0.7);
    if (steel) b.add(cu, M(0, 0, 0, 0, 0, 0, 1, 1, 0.84), K.coat, 1, 0.1);
    else b.add(cu, M(0, 0, 0, 0, 0, 0, 1, 1, 0.8), K.steel, 0, 0.2, K.rustC);
    // gorget
    b.add(lathe([[0.06, 0.3], [0.066, 0.25], [0.1, 0.225], [0.115, 0.2]], 10), M(), K.steel, 0, 0.16, K.rustC);
    // pauldrons: two overlapping lames per shoulder (Quixote's are mismatched in size)
    for (const s of [1, -1]) {
      const k = kind === 'quixote' ? (s > 0 ? 1.12 : 0.92) : 1.15;
      b.add(dome(0.088 * k, 9, 4), M(s * (K.sw + 0.012), 0.2 * h, 0, 0, 0, -s * 0.35, 1.1, 0.8, 1.2), K.steel, 0, 0.2, K.rustC);
      b.add(dome(0.1 * k, 9, 3), M(s * (K.sw + 0.035), 0.155 * h, 0, 0, 0, -s * 0.75, 1.0, 0.7, 1.15), K.steel, 0, 0.2, K.rustC);
    }
    if (kind === 'quixote') {
      // cloak collar bunched round the neck with a brass clasp
      b.add(new THREE.TorusGeometry(0.1, 0.03, 5, 10), M(0, 0.235, -0.015, Math.PI / 2, 0, 0, 1.1, 1, 1), CLOAK_RED, 1, 0.3);
      b.add(sph(0.018, 6, 4), M(0.05, 0.22, 0.1), BRASS, 0);
    }
  }
  b.add(new THREE.CylinderGeometry(0.043, 0.05, K.neck - 0.14, 8), M(0, 0.21 + (K.neck - 0.14) / 2, 0.005), K.skin, 1, 0.1);
  return b.build(mats);
}

function buildHead(K, kind, mats) {
  const b = new Builder();
  const eye = (x, y, z) => { b.add(sph(0.011, 6, 4), M(x, y, z), 0x15100c, 1, 0); b.add(sph(0.011, 6, 4), M(-x, y, z), 0x15100c, 1, 0); };
  if (kind === 'quixote') {
    b.add(sph(0.085, 10, 8), M(0, 0.105, 0, 0, 0, 0, 0.8, 1.16, 0.95), K.skin, 1, 0.14);              // long gaunt skull
    b.add(new THREE.ConeGeometry(0.017, 0.075, 5), M(0, 0.1, 0.085, 1.95, 0, 0), K.skin, 1, 0.1);        // hawk nose
    eye(0.03, 0.128, 0.068);
    for (const s of [1, -1]) {
      b.add(new THREE.BoxGeometry(0.04, 0.012, 0.02), M(s * 0.032, 0.146, 0.07, 0, 0, s * 0.3), BEARD, 1, 0.1);            // bushy brows
      b.add(new THREE.ConeGeometry(0.012, 0.11, 5), M(s * 0.05, 0.078, 0.078, 0.1, 0, -s * 1.1), BEARD, 1, 0.1);           // upswept moustache
    }
    b.add(new THREE.ConeGeometry(0.04, 0.19, 6), M(0, -0.012, 0.058, Math.PI - 0.3, 0, 0, 1, 1, 0.7), BEARD, 1, 0.14);    // pointed beard
    b.add(sph(0.086, 8, 6), M(0, 0.085, -0.03, 0, 0, 0, 0.84, 0.95, 0.75), 0xcfcabd, 1, 0.2);            // lank white hair
    // the helmet of Mambrino: a barber's brass basin — shallow bowl, broad rim with the neck notch (at the back)
    const tilt = M(0, 0.135, -0.005, -0.1, 0, 0.05);
    b.add(lathe([[0.001, 0.098], [0.05, 0.09], [0.086, 0.06], [0.1, 0.018]], 12), tilt, BRASS, 0, 0.22, [0x6e5a2a, 0.5]);
    b.add(lathe([[0.1, 0.02], [0.168, 0.004], [0.172, 0.012], [0.1, 0.03]], 14, Math.PI + 0.33, TAU - 0.66), tilt, BRASS, 0, 0.22, [0x6e5a2a, 0.5]);
  } else if (kind === 'whiteMoon') {
    // closed armet with a sparrow-beak visor and sight slit
    b.add(lathe([[0.001, 0.245], [0.06, 0.23], [0.098, 0.175], [0.106, 0.1], [0.098, 0.03], [0.082, -0.02], [0.098, -0.05]], 12), M(0, 0, -0.005, 0, 0, 0, 1, 1, 1.1), K.steel, 0, 0.08);
    b.add(new THREE.ConeGeometry(0.082, 0.15, 6), M(0, 0.09, 0.095, Math.PI / 2 - 0.1, 0, 0, 1, 1, 0.85), K.steel, 0, 0.08);
    b.add(new THREE.BoxGeometry(0.13, 0.012, 0.03), M(0, 0.135, 0.092), 0x0c0c0e, 1, 0);
    b.add(new THREE.BoxGeometry(0.014, 0.03, 0.2), M(0, 0.235, -0.01, -0.15, 0, 0), K.steel, 0, 0.08);
  } else {
    b.add(sph(0.098, 10, 8), M(0, 0.1, 0, 0, 0, 0, 1, 0.96, 0.98), K.skin, 1, 0.12);                    // round ruddy face
    b.add(sph(0.024, 6, 5), M(0, 0.095, 0.095), 0xb06f52, 1, 0.1);
    eye(0.036, 0.125, 0.082);
    b.add(sph(0.1, 10, 6), M(0, 0.065, 0.004, 0, 0, 0, 1.02, 0.72, 1.0), 0x3a2a1f, 1, 0.25);            // short dark beard
    b.add(lathe([[0.001, 0.215], [0.07, 0.205], [0.098, 0.155], [0.103, 0.135], [0.2, 0.118], [0.21, 0.126]], 12), M(0, 0, 0, -0.08, 0, 0), 0xc2a25c, 2, 0.25);  // straw hat
    b.add(new THREE.CylinderGeometry(0.104, 0.104, 0.022, 12, 1, true), M(0, 0.142, 0, -0.08, 0, 0), 0x3a2a1f, 2, 0.1);
  }
  return b.build(mats);
}

function buildUpperArm(K, kind, side, mats) {
  const b = new Builder(), r = K.armR, L = K.arm[0];
  if (kind === 'sancho') {
    b.add(cyl(r * 1.25, r * 1.05, L, 8), null, 0xb9a98a, 1, 0.18);
  } else {
    b.add(cyl(r * 1.05, r * 0.95, L, 8), null, kind === 'quixote' ? K.coat : K.breech, 1, 0.2);
    b.add(cyl(r * 1.25, r * 1.12, L * 0.5, 8), M(0, -L * 0.34, 0), K.steel, 0, 0.18, K.rustC);            // rerebrace
    b.add(sph(r * 1.4, 8, 6), M(0, -L, -r * 0.2, 0, 0, 0, 1, 1, 1.15), K.steel, 0, 0.18, K.rustC);        // couter
  }
  return b.build(mats);
}

function buildForearm(K, kind, side, mats) {
  const b = new Builder(), r = K.armR, L = K.arm[1];
  if (kind === 'sancho') {
    b.add(cyl(r * 1.05, r * 0.8, L, 8), null, 0xb9a98a, 1, 0.18);
    b.add(sph(0.043, 7, 5), M(0, -L - 0.015, 0, 0, 0, 0, 0.85, 1.1, 1), K.skin, 1, 0.1);
  } else {
    b.add(cyl(r * 1.12, r * 0.86, L * 0.92, 8), null, K.steel, 0, 0.18, K.rustC);                          // vambrace
    b.add(cyl(r * 1.5, r * 0.98, 0.075, 8), M(0, -L * 0.66, 0), kind === 'quixote' ? LEATHER : K.steel, kind === 'quixote' ? 1 : 0, 0.2);  // gauntlet cuff
    b.add(sph(0.046, 7, 5), M(0, -L - 0.012, 0, 0, 0, 0, 0.85, 1.12, 1.05), kind === 'quixote' ? 0x4a3524 : K.steel, kind === 'quixote' ? 1 : 0, 0.2);
  }
  return b.build(mats);
}

function buildThigh(K, kind, side, mats) {
  const b = new Builder(), r = K.legR, L = K.leg[0];
  b.add(cyl(r * 1.3, r * 1.02, L, 8), null, K.breech, 1, 0.2);
  if (kind !== 'sancho') {
    b.add(new THREE.CylinderGeometry(r * 1.38, r * 1.16, L * 0.62, 6, 1, true, -1.5, 3.0).translate(0, -L * 0.62, 0), null, K.steel, 0, 0.18, K.rustC);  // cuisse
    b.add(sph(r * 1.28, 8, 6), M(0, -L, r * 0.25), K.steel, 0, 0.18, K.rustC);                            // poleyn
  }
  return b.build(mats);
}

function buildShin(K, kind, side, mats) {
  const b = new Builder(), r = K.legR, L = K.leg[1];
  if (kind === 'sancho') {
    b.add(cyl(r * 1.0, r * 0.7, L, 8), null, 0x8a7d66, 1, 0.25);                                          // wrapped stockings
  } else if (kind === 'quixote') {
    b.add(cyl(r * 1.0, r * 0.74, L, 8), null, K.boot, 1, 0.25);                                           // long riding boot
    b.add(cyl(r * 1.3, r * 1.08, 0.09, 8), M(0, 0.01, 0), K.boot, 1, 0.3);                                // turned-down boot top
    b.add(new THREE.CylinderGeometry(r * 1.12, r * 0.86, L * 0.78, 5, 1, true, -1.25, 2.5).translate(0, -L * 0.52, 0), null, K.steel, 0, 0.2, K.rustC);  // greave
  } else {
    b.add(cyl(r * 1.08, r * 0.74, L, 8), null, K.steel, 0, 0.1);
  }
  return b.build(mats);
}

function buildFoot(K, kind, side, mats) {
  const b = new Builder(), metal = kind === 'whiteMoon';
  b.add(sph(0.052, 8, 6), M(0, -0.025, 0.05, 0, 0, 0, 0.85, 0.62, 2.0), metal ? K.steel : K.boot, metal ? 0 : 1, 0.2);
  b.add(new THREE.BoxGeometry(0.07, 0.03, 0.05), M(0, -0.045, -0.035), metal ? K.steel : 0x241a12, metal ? 0 : 1, 0.2);
  // stirrup iron
  b.add(new THREE.TorusGeometry(0.062, 0.008, 4, 10), M(0, 0.0, 0.055, 0, 0, 0, 1, 1.15, 1), 0x3c3a38, 0, 0.2);
  if (kind !== 'sancho') b.add(new THREE.ConeGeometry(0.01, 0.07, 4), M(0, -0.02, -0.085, -Math.PI / 2, 0, 0), kind === 'quixote' ? 0x5a4a3a : K.steel, 0, 0.1);  // spur
  return b.build(mats);
}

function buildShield(K, kind, mats, group) {
  if (kind === 'sancho') return;
  const b = new Builder();
  if (kind === 'quixote') {
    // the adarga: an old oval leather-covered shield with an iron boss
    const face = M(0, 0, 0, Math.PI / 2, 0, 0, 0.84, 1, 1.02);
    b.add(lathe([[0.001, 0.05], [0.09, 0.044], [0.21, 0.022], [0.3, 0.0]], 16), face, 0x6e4c2f, 2, 0.35, [0x3d2a1b, 0.7]);
    b.add(new THREE.TorusGeometry(0.3, 0.012, 4, 18), M(0, 0, 0.002, 0, 0, 0, 0.84, 1.02, 1), 0x2e2118, 1, 0.2);
    b.add(dome(0.055, 8, 4), M(0, 0, 0.04, Math.PI / 2, 0, 0), K.steel, 0, 0.2, K.rustC);
    for (let i = 0; i < 6; i++) b.add(sph(0.011, 5, 3), M(Math.sin(i * TAU / 6) * 0.16, Math.cos(i * TAU / 6) * 0.19, 0.035), BRASS, 0, 0.2);
    b.add(new THREE.BoxGeometry(0.03, 0.2, 0.012), M(0, 0.02, -0.035), 0x2e2118, 1, 0.2);                 // enarme strap
  } else {
    // heater shield: extruded body with a silver rim, textured face carrying the crescent moon
    const s = new THREE.Shape();
    s.moveTo(-0.25, 0.3); s.lineTo(0.25, 0.3); s.lineTo(0.25, 0.05);
    s.quadraticCurveTo(0.23, -0.22, 0, -0.38); s.quadraticCurveTo(-0.23, -0.22, -0.25, 0.05); s.closePath();
    b.add(new THREE.ExtrudeGeometry(s, { depth: 0.022, bevelEnabled: true, bevelSize: 0.012, bevelThickness: 0.01, bevelSegments: 1, curveSegments: 6 }), M(0, 0, -0.012), 0xaab0b8, 0, 0.08);
    const fg = new THREE.ShapeGeometry(s, 6), uv = fg.attributes.uv, p = fg.attributes.position;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, (p.getX(i) + 0.25) / 0.5, (p.getY(i) + 0.38) / 0.68);
    fg.scale(0.94, 0.94, 1).translate(0, 0, 0.0215);
    const face = new THREE.Mesh(fg, ensureMaterials().moon);
    face.userData.tris = fg.index ? fg.index.count / 3 : p.count / 3;
    group.add(face);
  }
  group.add(b.build(mats));
}

function buildLance(K, kind, mats, inst) {
  const lance = inst.lance, r = K.lanceR;
  if (!r) return;
  const white = kind === 'whiteMoon', wood = white ? 0xe7e4db : ASH;
  const rAt = (z) => lerp(0.025, 0.012, clamp01((z + GRIP_BACK) / LANCE_LEN)) * r;
  const shaft = (z0, z1, seg) => new THREE.CylinderGeometry(rAt(z1), rAt(z0), z1 - z0, seg, 1).translate(0, (z0 + z1) / 2, 0);
  const toZ = M(0, 0, 0, Math.PI / 2, 0, 0);                              // cylinder +Y -> lance +Z
  // butt + grip + vamplate (always visible)
  const a = new Builder();
  a.add(shaft(-GRIP_BACK, STUMP_Z, 7), toZ, wood, 1, 0.22);
  a.add(lathe([[0.02 * r, 0.14], [0.05 * r, 0.1], [0.115 * r, 0.02], [0.12 * r, 0.0]], 10), M(0, 0, 0.09, Math.PI / 2, 0, 0), white ? K.steel : 0x6d655c, 0, 0.2, white ? null : [0x4f3524, 0.5]);
  a.add(new THREE.CylinderGeometry(0.03 * r, 0.026 * r, 0.05, 7), M(0, 0, -GRIP_BACK + 0.025, Math.PI / 2, 0, 0), white ? K.steel : 0x4b4038, 0, 0.2);
  if (white) for (const z of [-0.35, 0.45]) a.add(new THREE.CylinderGeometry(rAt(z) * 1.25, rAt(z) * 1.25, 0.06, 7), M(0, 0, z, Math.PI / 2, 0, 0), K.steel, 0, 0.1);
  lance.add(a.build(mats));
  // fore shaft + steel point (hidden when shattered)
  const f = new Builder();
  f.add(shaft(STUMP_Z, TIP_Z - 0.15, 6), toZ, wood, 1, 0.22);
  f.add(new THREE.CylinderGeometry(0.016 * r, 0.02 * r, 0.09, 6), M(0, 0, TIP_Z - 0.2, Math.PI / 2, 0, 0), POINT, 0, 0.1);
  f.add(new THREE.ConeGeometry(0.024 * r, 0.17, 4), M(0, 0, TIP_Z - 0.085, Math.PI / 2, 0, 0, 1, 1, 0.55), POINT, 0, 0.1);
  if (white) for (const z of [1.3, 2.1]) f.add(new THREE.CylinderGeometry(rAt(z) * 1.3, rAt(z) * 1.3, 0.06, 6), M(0, 0, z, Math.PI / 2, 0, 0), K.steel, 0, 0.1);
  inst.lanceFore = f.build(mats);
  lance.add(inst.lanceFore);
  // splintered end of the stump
  const s = new Builder();
  for (let i = 0; i < 4; i++) {
    const an = i * 1.7, rr = rAt(STUMP_Z) * 0.55;
    s.add(new THREE.ConeGeometry(rr * 0.8, 0.1 + i * 0.045, 3), M(Math.cos(an) * rr, Math.sin(an) * rr, STUMP_Z + 0.04 + i * 0.02, Math.PI / 2 + Math.sin(an) * 0.12, 0, Math.cos(an) * 0.12), 0xc9b48a, 1, 0.3);
  }
  inst.lanceStump = s.build(mats);
  inst.lanceStump.visible = false;
  lance.add(inst.lanceStump);
  // swallow-tail pennon (vertices animated every frame)
  const n = PEN_COLS * PEN_ROWS, pos = new Float32Array(n * 3), col = new Float32Array(n * 3), idx = [];
  _col.set(white ? 0xe9e6de : 0x8a2e22);
  for (let i = 0; i < n; i++) { const k = 1 - 0.25 * ((i * 7) % 5) / 5; col[i * 3] = _col.r * k; col[i * 3 + 1] = _col.g * k; col[i * 3 + 2] = _col.b * k; }
  for (let c = 0; c < PEN_COLS - 1; c++) for (let rw = 0; rw < PEN_ROWS - 1; rw++) {
    const i0 = c * PEN_ROWS + rw, i1 = i0 + PEN_ROWS;
    idx.push(i0, i1, i0 + 1, i1, i1 + 1, i0 + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(idx);
  inst.pennon = new THREE.Mesh(g, mats[2]);
  inst.pennon.frustumCulled = false;
  inst.pennon.userData.tris = idx.length / 3;
  lance.add(inst.pennon);
}

function buildCloak(inst, mats) {
  const rows = CLOAK_SEG + 1, n = rows * CLOAK_COLS;
  const col = new Float32Array(n * 3), idx = [];
  _col.set(CLOAK_RED); _col2.set(0x4a2a1e);
  for (let r = 0; r < rows; r++) for (let c = 0; c < CLOAK_COLS; c++) {
    const i = r * CLOAK_COLS + c, t = clamp01(r / CLOAK_SEG * 0.7 + 0.25 * noise2(c * 3.3, r * 1.7));   // dirtier toward the hem
    col[i * 3] = lerp(_col.r, _col2.r, t); col[i * 3 + 1] = lerp(_col.g, _col2.g, t); col[i * 3 + 2] = lerp(_col.b, _col2.b, t);
  }
  for (let r = 0; r < rows - 1; r++) for (let c = 0; c < CLOAK_COLS - 1; c++) {
    const i0 = r * CLOAK_COLS + c, i1 = i0 + CLOAK_COLS;
    idx.push(i0, i1, i0 + 1, i1, i1 + 1, i0 + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(idx);
  const mesh = new THREE.Mesh(g, mats[2]);
  mesh.castShadow = true; mesh.frustumCulled = false;
  mesh.userData.tris = idx.length / 3;
  inst.cloak = { mesh, a: new Float32Array(CLOAK_SEG).fill(0.2), v: new Float32Array(CLOAK_SEG), s: 0, sv: 0 };
  inst.torso.add(mesh);
}

function buildPlume(inst, mats) {
  const b = new Builder();
  // a tall ostrich plume: overlapping drooping fronds, built leaning back so a single rotation streams it
  for (let i = 0; i < 5; i++) {
    const t = i / 4;
    b.add(sph(0.05, 6, 5), M((i % 2 ? 0.02 : -0.02) * t, 0.06 + t * 0.26, -t * t * 0.2, -0.3 - t * 0.9, 0, 0, 0.75 - t * 0.2, 2.1, 0.6), 0xf1eee6, 2, 0.12);
  }
  inst.plume = new THREE.Group();
  inst.plume.position.set(0, 0.235, -0.02);
  inst.plume.add(b.build(mats));
  inst.head.add(inst.plume);
}

// ----------------------------------------------------------------------------- per-frame secondary motion
function updateCloak(inst, dt, sp, lean, turn) {
  const ck = inst.cloak, K = inst.K, t = inst.t;
  for (let i = 0; i < CLOAK_SEG; i++) {
    const u = (i + 1) / CLOAK_SEG;
    const flutter = Math.sin(t * (4 + sp * 9) - i * 0.9) * (0.02 + sp * 0.13) * u;
    // segment angle from vertical (0 = hanging, PI/2 = streaming straight back); leaning forward opens it
    const target = clamp(lean * 0.8 + (i === 0 ? 0.3 : 0.05) + sp * (0.5 + 0.8 * u) + flutter, -0.2, 1.5);
    ck.v[i] += ((target - ck.a[i]) * (70 - i * 6) - ck.v[i] * 8) * dt;
    ck.a[i] += ck.v[i] * dt;
  }
  ck.sv += ((turn * 0.5 - ck.s) * 30 - ck.sv * 6) * dt;      // hem swings to the outside of a turn
  ck.s += ck.sv * dt;
  const pos = ck.mesh.geometry.attributes.position;
  let x = 0, y = 0.54 * K.h, z = -K.chestR * 0.8 - 0.02, px = x, py = y, pz = z;
  for (let r = 0; r <= CLOAK_SEG; r++) {
    if (r > 0) {
      const a = ck.a[r - 1];
      px = x; py = y; pz = z;
      x += ck.s * CLOAK_L * (r / CLOAK_SEG);
      y -= Math.cos(a) * CLOAK_L; z -= Math.sin(a) * CLOAK_L;
      const floor = 0.07 - Math.max(0, -z - 0.6) * 0.9;        // drape over the horse's croup instead of through it
      if (y < floor) { y = Math.max(floor, py - CLOAK_L); const dy = y - py; z = pz - Math.sqrt(Math.max(CLOAK_L * CLOAK_L - dy * dy, 0.0004)); }
    }
    const w = K.sw * 1.75 + r * 0.03, wrap = Math.max(0, 1 - r / 3) * 0.1;
    for (let c = 0; c < CLOAK_COLS; c++) {
      const u = c / (CLOAK_COLS - 1), e = (2 * u - 1) * (2 * u - 1);
      const k = r === CLOAK_SEG ? TATTER[c] : 1;                // ragged hem
      pos.setXYZ(r * CLOAK_COLS + c,
        lerp(px, x, k) + (u - 0.5) * w,
        lerp(py, y, k) + Math.sin(t * 6 + c * 1.9 + r) * 0.012 * sp * r / CLOAK_SEG,
        lerp(pz, z, k) + e * wrap + Math.sin(t * 7.3 + c * 1.7 + r * 0.8) * 0.02 * sp * r / CLOAK_SEG);
    }
  }
  pos.needsUpdate = true;
  ck.mesh.geometry.computeVertexNormals();
}

function updatePennon(inst, sp) {
  const t = inst.t, pos = inst.pennon.geometry.attributes.position;
  // stream direction (gravity + headwind) expressed in lance space; flatten the along-shaft part so it stays a flag
  _q2.copy(inst.lance.quaternion).invert();
  _f.set(0.12 * Math.sin(t * 1.3), -(0.3 + (1 - sp) * 0.9), -(0.25 + sp * 1.5)).applyQuaternion(_q2);
  _f.z *= 0.4;
  if (_f.lengthSq() < 1e-4) _f.set(0, -1, 0);
  _f.normalize();
  _n.crossVectors(_f, Z_AXIS);
  if (_n.lengthSq() < 1e-4) _n.set(1, 0, 0);
  _n.normalize();
  for (let c = 0; c < PEN_COLS; c++) {
    const k = c / (PEN_COLS - 1);
    for (let r = 0; r < PEN_ROWS; r++) {
      let len = c * 0.11;
      if (c === PEN_COLS - 1 && r === 1) len -= 0.14;                          // swallow-tail notch
      const wave = Math.sin(t * (8 + sp * 12) - c * 1.4 + r * 0.5) * 0.04 * k * (0.35 + sp);
      pos.setXYZ(c * PEN_ROWS + r, _f.x * len + _n.x * wave, _f.y * len + _n.y * wave, PEN_Z + r * 0.085 * (1 - k * 0.15) + _f.z * len + _n.z * wave);
    }
  }
  pos.needsUpdate = true;
  inst.pennon.geometry.computeVertexNormals();
}

// ----------------------------------------------------------------------------- the factory
function createKnight(opts = {}, game = null) {
  const kind = KINDS[opts.kind] ? opts.kind : 'quixote';
  const K = KINDS[kind], h = K.h;
  const MM = ensureMaterials();
  const mats = [MM[K.metal], MM.cloth, MM.clothDS];
  const G = () => new THREE.Group();
  const inst = {
    kind, K, group: G(), lanceTip: new THREE.Object3D(), lanceBase: new THREE.Object3D(),
    t: (opts.seed || 0) * 1.37, phase: 0, warned: false,
    couch: 0, shield: 0, speed: 0, turn: 0, recoil: 0, dead: 0,
    update: null, dispose: null,
  };
  const root = inst.group;
  root.name = 'knight:' + kind;
  // Quixote is a tall, gaunt man: helmet top ~2.6 m when mounted on Rocinante (seat 1.55 m)
  const SC = kind === 'quixote' ? 1.13 : kind === 'whiteMoon' ? 1.08 : 1;
  root.scale.setScalar(SC);

  // --- skeleton
  const torso = inst.torso = G(); torso.position.set(0, 0.02, 0); root.add(torso);
  const spine = inst.spine = G(); spine.position.set(0, 0.12 * h, 0); torso.add(spine);
  const chest = inst.chest = G(); chest.position.set(0, 0.2 * h, 0); spine.add(chest);
  const head = inst.head = G(); head.position.set(0, K.neck, 0.01); chest.add(head);
  const limb = (parent, x, y, z, l1, l2) => {
    const up = G(), lo = G(), end = G();
    up.position.set(x, y, z); lo.position.set(0, -l1, 0); end.position.set(0, -l2, 0);
    parent.add(up); up.add(lo); lo.add(end);
    return { up, lo, end };
  };
  const armL = inst.armL = limb(chest, K.sw, 0.2 * h, 0, K.arm[0], K.arm[1]);
  const armR = inst.armR = limb(chest, -K.sw, 0.2 * h, 0, K.arm[0], K.arm[1]);
  const legL = inst.legL = limb(root, 0.12, 0.0, 0.0, K.leg[0], K.leg[1]);
  const legR = inst.legR = limb(root, -0.12, 0.0, 0.0, K.leg[0], K.leg[1]);

  // --- meshes
  root.add(buildPelvis(K, kind, mats));
  torso.add(buildAbdomen(K, kind, mats));
  chest.add(buildChest(K, kind, mats));
  head.add(buildHead(K, kind, mats));
  for (const [a, s] of [[armL, 1], [armR, -1]]) { a.up.add(buildUpperArm(K, kind, s, mats)); a.lo.add(buildForearm(K, kind, s, mats)); }
  for (const [l, s] of [[legL, 1], [legR, -1]]) { l.up.add(buildThigh(K, kind, s, mats)); l.lo.add(buildShin(K, kind, s, mats)); l.end.add(buildFoot(K, kind, s, mats)); }
  // legs hang against the horse's barrel, so their shadow falls inside the horse's own: skip them in the
  // shadow pass (6 multi-material meshes = 12 draw calls per rider, three riders on a phone)
  for (const l of [legL, legR]) l.up.traverse((o) => { if (o.isMesh) o.castShadow = false; });

  const shield = inst.shieldGroup = G(); chest.add(shield);
  buildShield(K, kind, mats, shield);
  const lance = inst.lance = G(); root.add(lance);
  lance.scale.setScalar(1 / SC);          // the lance keeps its true 3.6 m length whatever the rider's build
  buildLance(K, kind, mats, inst);
  lance.add(inst.lanceBase, inst.lanceTip);
  inst.lanceTip.position.set(0, 0, K.lanceR ? TIP_Z : 0.3);
  if (kind === 'quixote') buildCloak(inst, mats);
  if (kind === 'whiteMoon') buildPlume(inst, mats);

  // --- key poses
  // lance (ROOT space): upright with the butt by the right stirrup -> levelled under the right armpit
  const g0 = new THREE.Vector3(-0.45, 0.2, 0.07), g1 = new THREE.Vector3(-0.27, 0.25, 0.36);
  const q0 = new THREE.Quaternion().setFromUnitVectors(Z_AXIS, new THREE.Vector3(-0.05, 1, -0.11).normalize());
  const tipGoal = new THREE.Vector3(-0.2, 0.04, 3.0); // shaft runs parallel, right of the horse's neck/head                        // ~3.2 m ahead, ~0.2 m above the seat
  const q1 = new THREE.Quaternion().setFromUnitVectors(Z_AXIS, tipGoal.sub(g1).normalize());
  if (kind === 'sancho') { g0.set(-0.13, 0.17, 0.27); g1.copy(g0); q0.identity(); q1.identity(); }
  // shield (CHEST space): hanging at the left side -> raised across torso and face
  const s0 = new THREE.Vector3(K.sw + 0.17, -0.06 * h, 0.08), s1 = new THREE.Vector3(0.05, 0.13 * h, 0.36);
  const sq0 = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.06, Math.PI / 2 - 0.3, 0.1, 'YXZ'));
  const sq1 = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.12, 0.16, 0.08, 'YXZ'));
  if (kind === 'sancho') { s0.set(0.15, -0.1, 0.27); s1.set(0.06, 0.24, 0.3); sq0.identity(); sq1.identity(); }
  const footL = new THREE.Vector3(0.36 / SC, K.footY, 0.17), footR = new THREE.Vector3(-0.36 / SC, K.footY, 0.17);

  inst.update = (dt, st) => {
    try {
      st = st || DEFAULT_STATE;
      // input smoothing may take one big "settle" step (player.js snaps a reset with dt = 1; exp damping is
      // stable for any dt) — otherwise a retry starts with the rider still slumped dead / lance still couched
      const sdt = clamp(dt || 0, 0, 2);
      dt = clamp(dt || 0, 0, 0.05);
      inst.t += dt;
      const t = inst.t;
      // smooth the inputs a touch so abrupt gameplay flags still read as weighted motion
      const couch = inst.couch = damp(inst.couch, clamp01(st.couch || 0), 14, sdt);
      const sh = inst.shield = damp(inst.shield, clamp01(st.shield || 0), 14, sdt);
      const speed = inst.speed = damp(inst.speed, Math.abs(st.speed || 0), 6, sdt);
      const turn = inst.turn = damp(inst.turn, clamp(st.turn || 0, -1, 1), 7, sdt);
      const recoil = inst.recoil = damp(inst.recoil, clamp01(st.recoil || 0), 22, sdt);
      const dead = inst.dead = damp(inst.dead, st.dead ? 1 : 0, 3.5, sdt);
      const c = couch * couch * (3 - 2 * couch);
      const sp = clamp01(speed / 15);
      inst.phase += dt * (1.1 + speed * 0.42) * TAU * (speed > 0.3 ? 1 : 0.12);
      const bob = Math.sin(inst.phase), bob2 = Math.cos(inst.phase);
      const breathe = Math.sin(t * 1.6) * 0.008;

      // torso: posting bob, lean with speed / couch, lean into turns, rock back on impact, slump when dead
      const lean = -0.05 * (1 - c) + c * 0.27 + sp * 0.1 + bob2 * 0.035 * sp - recoil * 0.5 + dead * 0.85;
      torso.position.y = 0.02 + bob * 0.035 * sp - dead * 0.03;
      torso.rotation.set(lean, -c * 0.1 + turn * -0.08, turn * 0.2 + dead * 0.38);
      spine.rotation.set(c * 0.1 + breathe - recoil * 0.12 + dead * 0.25, 0, 0);
      chest.rotation.set(c * 0.08 - bob2 * 0.02 * sp - recoil * 0.1 + dead * 0.2, -c * 0.14 + sh * 0.22, 0);
      // head stays level and looks into the turn; tucked down behind the lance when couched
      head.rotation.set(-lean * 0.72 + c * 0.2 - recoil * 0.25 + dead * 0.75 - bob2 * 0.02 * sp, -turn * 0.3 + c * 0.1 - sh * 0.12, dead * 0.25);

      // legs: heels down in the stirrups, knees absorb the gait
      _t.copy(footL); _t.y += bob * 0.012 * sp; _t.z += turn * 0.02 - dead * 0.05;
      solveLimb(legL.up, legL.lo, _t, K.leg[0], K.leg[1], POLE_LEG_L);
      legL.end.quaternion.copy(legL.up.quaternion).multiply(legL.lo.quaternion).invert();
      _t.copy(footR); _t.y += bob * 0.012 * sp; _t.z -= turn * 0.02 + dead * 0.05;
      solveLimb(legR.up, legR.lo, _t, K.leg[0], K.leg[1], POLE_LEG_R);
      legR.end.quaternion.copy(legR.up.quaternion).multiply(legR.lo.quaternion).invert();

      // lance arc in root space (grip rises slightly mid-swing), then impact kick / death droop about X
      lance.position.lerpVectors(g0, g1, c);
      lance.position.y += Math.sin(c * Math.PI) * 0.1 + bob * 0.03 * sp + recoil * 0.05 - dead * 0.12;
      lance.position.z -= recoil * 0.14;
      lance.quaternion.slerpQuaternions(q0, q1, c);
      const kick = -recoil * 0.5 * (0.3 + 0.7 * c) + dead * 0.45 * c + bob2 * 0.012 * sp * (0.4 + c) + Math.sin(t * 2.1) * 0.006;
      _q.setFromAxisAngle(X_AXIS, kick);
      lance.quaternion.premultiply(_q);
      if (inst.lanceFore) { const intact = st.lanceIntact !== false; inst.lanceFore.visible = intact; inst.pennon.visible = intact; inst.lanceStump.visible = !intact; }

      // right arm reaches the grip: root-space target -> chest space
      torso.updateMatrix(); spine.updateMatrix(); chest.updateMatrix();
      _m2.multiplyMatrices(torso.matrix, spine.matrix).multiply(chest.matrix).invert();
      _t.copy(lance.position).applyMatrix4(_m2);
      solveLimb(armR.up, armR.lo, _t, K.arm[0], K.arm[1], POLE_ARM_R);

      // shield arc in chest space; left hand follows the enarme behind it
      const s = sh * sh * (3 - 2 * sh);
      shield.position.lerpVectors(s0, s1, s);
      shield.position.y += Math.sin(s * Math.PI) * 0.05 + bob2 * 0.012 * sp;
      shield.position.x += dead * 0.06; shield.position.y -= dead * 0.1;
      shield.quaternion.slerpQuaternions(sq0, sq1, s);
      _t.set(0, 0.02, -0.075).applyQuaternion(shield.quaternion).add(shield.position);
      solveLimb(armL.up, armL.lo, _t, K.arm[0], K.arm[1], POLE_ARM_L);

      if (inst.cloak) updateCloak(inst, dt, sp, lean, turn);
      if (inst.pennon && inst.pennon.visible) updatePennon(inst, sp);
      if (inst.plume) inst.plume.rotation.set(-(0.1 + sp * 0.75) + lean * -0.5 + Math.sin(t * (3 + sp * 9)) * (0.03 + sp * 0.07), 0, turn * 0.3 + Math.sin(t * 2.3) * 0.04);
    } catch (err) {
      if (!inst.warned) { inst.warned = true; console.warn('[module:knight] update degraded:', err); }
    }
  };

  inst.dispose = () => {
    if (root.parent) root.parent.remove(root);
    root.traverse((o) => { if (o.isMesh) o.geometry.dispose(); });
  };

  inst.update(0, DEFAULT_STATE);
  if (game && game.quality && game.quality.shadowSize === 0) root.traverse((o) => { if (o.isMesh) o.castShadow = false; });
  return inst;
}

// ----------------------------------------------------------------------------- module
let demo = null;
const _fwd = new THREE.Vector3();

export default {
  name: 'knight',
  init(game) {
    ensureMaterials();
    game.factories.knight = (opts) => createKnight(opts, game);

    /** Visual test hook: frames a rider (on a horse if that factory exists) in front of the camera. */
    game.debug.showKnight = (kind = 'quixote', couch = 0, extra = {}) => {
      if (demo) { demo.knight.dispose(); if (demo.horse) demo.horse.dispose(); game.scene.remove(demo.rig); demo = null; }
      if (kind === null) return null;
      const rig = new THREE.Group(), knight = createKnight({ kind }, game);
      let horse = null;
      try { if (game.factories.horse && !extra.noHorse) horse = game.factories.horse({ kind: kind === 'sancho' ? 'donkey' : kind === 'whiteMoon' ? 'charger' : 'rocinante' }); } catch (err) { horse = null; }
      if (horse && horse.saddle) { rig.add(horse.group); horse.saddle.add(knight.group); }
      else {
        const block = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.5, 1.9), new THREE.MeshStandardMaterial({ color: 0x5a4636, roughness: 0.9 }));
        block.position.y = 1.3; rig.add(block);
        knight.group.position.y = 1.55; rig.add(knight.group);
      }
      game.scene.add(rig);
      demo = { rig, knight, horse, state: Object.assign({ couch, shield: 0, speed: 0, turn: 0, recoil: 0, lanceIntact: true, dead: false }, extra), dist: extra.dist || 5.5, yaw: extra.yaw === undefined ? 2.2 : extra.yaw };
      return demo;
    };
  },
  update(dt, game) {
    if (!demo) return;
    // keep the demo rig framed in front of whatever the camera is doing
    const cam = game.camera;
    cam.getWorldDirection(_fwd);
    demo.rig.position.copy(cam.position).addScaledVector(_fwd, demo.dist);
    demo.rig.position.y -= 1.7;
    demo.rig.rotation.y = Math.atan2(_fwd.x, _fwd.z) + demo.yaw;
    if (demo.horse) demo.horse.update(dt, { speed: demo.state.speed, turn: demo.state.turn, rear: 0, dead: false });
    demo.knight.update(dt, demo.state);
  },
};
