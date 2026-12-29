// HORSE MODEL FACTORY — game.factories.horse({ kind: 'rocinante' | 'charger' | 'donkey', scale })
// Procedural equines: bodies are swept elliptical cross-sections along spine curves, legs are
// 3-segment rigid chains posed by 2-bone IK so planted hooves travel at true ground speed.
// Geometry is built once per kind and shared between instances (only the reins are per-instance).
import * as THREE from './three.js';
import { clamp, clamp01, lerp, damp, smoothstep, hash1, TAU } from './util.js';

// --------------------------------------------------------------------------- breed tables
const KINDS = {
  rocinante: {
    size: 1.0, girth: 0.96, depth: 0.97, neckLen: 1.04, neckThick: 0.9, head: 1.0, ear: 0.17, leg: 0.92,
    rough: 0.8, hips: 1.08, tailR: [0.03, 0.045, 0.055, 0.055, 0.045, 0.03, 0.008], tailLen: 0.155,
    coat: 0x9a9184, dorsal: 0x7d7468, belly: 0xb9b0a0, legs: 0x3a332d, muzzle: 0x4a423b, hair: 0x4b443d,
    hoof: 0x1c1915, leather: 0x4a2e1b, leatherDark: 0x2a1a10, blanket: 0x6e2f22, trim: 0xb89a55, metal: 0x8f8a80,
  },
  charger: {
    size: 1.07, girth: 1.17, depth: 1.08, neckLen: 0.98, neckThick: 1.3, head: 1.0, ear: 0.15, leg: 1.2,
    rough: 0.38, hips: 1.16, tailR: [0.04, 0.06, 0.075, 0.075, 0.06, 0.04, 0.01], tailLen: 0.165,
    coat: 0x16151a, dorsal: 0x0e0d11, belly: 0x1d1b20, legs: 0x0c0b0e, muzzle: 0x100f12, hair: 0x09090b,
    hoof: 0x0a0a0a, leather: 0x1d1a1a, leatherDark: 0x111010, blanket: 0xe9e6dc, trim: 0x9fa6b4, metal: 0xc9ccd2,
  },
  donkey: {
    size: 0.7, girth: 1.1, depth: 1.04, neckLen: 0.84, neckThick: 1.05, head: 1.24, ear: 0.31, leg: 1.02,
    rough: 0.88, hips: 1.0, tailR: [0.02, 0.018, 0.017, 0.02, 0.045, 0.03, 0.006], tailLen: 0.12,
    coat: 0x777069, dorsal: 0x4f4943, belly: 0xc9c1b1, legs: 0x8b847a, muzzle: 0xd6cfc0, hair: 0x36312c,
    hoof: 0x1e1b18, leather: 0x5a3d24, leatherDark: 0x33241a, blanket: 0x8a6a3c, trim: 0x5c4a2e, metal: 0x6b6258,
  },
};

// Cross-section rings: [y, z, rx (half width), ry (half depth), topNarrow, bottomNarrow]
const TORSO = [
  [1.27, -0.97, 0.04, 0.07, 0, 0], [1.275, -0.88, 0.19, 0.22, 0.25, 0.1], [1.255, -0.68, 0.275, 0.31, 0.22, 0.18],
  [1.225, -0.42, 0.27, 0.3, 0.3, 0.25], [1.2, -0.15, 0.255, 0.285, 0.36, 0.3], [1.17, 0.1, 0.28, 0.33, 0.4, 0.22],
  [1.155, 0.35, 0.285, 0.375, 0.46, 0.2], [1.18, 0.56, 0.255, 0.385, 0.58, 0.22], [1.175, 0.73, 0.225, 0.34, 0.5, 0.25],
  [1.15, 0.87, 0.16, 0.25, 0.3, 0.2], [1.14, 0.95, 0.05, 0.09, 0, 0],
];
const NECK = [
  [-0.14, -0.13, 0.19, 0.31, 0.55, 0.2], [0.09, 0.1, 0.15, 0.245, 0.6, 0.2], [0.3, 0.29, 0.11, 0.185, 0.6, 0.15],
  [0.5, 0.45, 0.088, 0.148, 0.55, 0.1], [0.65, 0.555, 0.08, 0.122, 0.4, 0.1], [0.71, 0.6, 0.05, 0.07, 0, 0],
];
const HEAD = [
  [0.0, -0.11, 0.07, 0.085, 0, 0], [-0.015, 0.02, 0.112, 0.15, 0.3, 0.45], [-0.03, 0.16, 0.108, 0.146, 0.35, 0.5],
  [-0.03, 0.32, 0.084, 0.106, 0.3, 0.4], [-0.04, 0.46, 0.066, 0.08, 0.2, 0.3], [-0.05, 0.56, 0.07, 0.078, 0.1, 0.25],
  [-0.058, 0.625, 0.045, 0.05, 0, 0],
];
const FORE_UP = [
  [0.13, -0.03, 0.06, 0.11, 0, 0], [0.0, -0.01, 0.095, 0.175, 0, 0], [-0.15, 0.01, 0.085, 0.14, 0, 0],
  [-0.3, 0.0, 0.064, 0.1, 0, 0], [-0.47, 0.0, 0.047, 0.062, 0, 0], [-0.59, 0.0, 0.05, 0.056, 0, 0], [-0.63, 0.0, 0.036, 0.04, 0, 0],
];
const FORE_LO = [
  [0.035, 0.0, 0.04, 0.044, 0, 0], [-0.02, 0.005, 0.045, 0.05, 0, 0], [-0.12, 0.0, 0.03, 0.036, 0, 0],
  [-0.29, 0.0, 0.028, 0.034, 0, 0], [-0.365, 0.0, 0.038, 0.043, 0, 0], [-0.4, 0.0, 0.028, 0.03, 0, 0],
];
const HIND_UP = [
  [0.2, -0.07, 0.07, 0.14, 0, 0], [0.05, -0.05, 0.11, 0.225, 0, 0], [-0.1, -0.015, 0.09, 0.155, 0, 0],
  [-0.25, 0.0, 0.064, 0.1, 0, 0], [-0.4, 0.0, 0.045, 0.066, 0, 0], [-0.495, -0.01, 0.045, 0.06, 0, 0], [-0.535, -0.015, 0.034, 0.04, 0, 0],
];
const HIND_LO = [
  [0.04, -0.025, 0.04, 0.055, 0, 0], [-0.04, -0.005, 0.038, 0.05, 0, 0], [-0.14, 0.0, 0.03, 0.038, 0, 0],
  [-0.34, 0.0, 0.029, 0.036, 0, 0], [-0.405, 0.0, 0.038, 0.043, 0, 0], [-0.44, 0.0, 0.028, 0.03, 0, 0],
];
const FOOT = [
  [0.02, -0.005, 0.03, 0.032, 0, 0], [-0.04, 0.025, 0.031, 0.034, 0, 0], [-0.085, 0.052, 0.04, 0.045, 0, 0],
  [-0.15, 0.072, 0.055, 0.064, 0, 0], [-0.155, 0.072, 0.03, 0.04, 0, 0],
];

// Rig constants (unit horse, 1.56 m at the withers before breed scaling)
const FETLOCK_H = 0.155;
const HIP_Y = 1.0, HIP_Z = -0.55;                 // body pitch / rearing pivot
const LEG_X = 0.185;
const FORE = { y: 1.1, z: 0.6, l1: 0.6, l2: 0.37, bend: 1, restZ: 0.6 };
const HIND = { y: 0.98, z: -0.5, l1: 0.5, l2: 0.41, bend: -1, restZ: -0.73 };
const SADDLE_Y = 1.5, SADDLE_Z = 0.12;
const TAIL_SEGS = 6;
const REIN_PTS = 8;
// Footfall offsets per leg [LF, RF, LH, RH] as a fraction of the stride, and duty factors
const G_WALK = [0.25, 0.75, 0.0, 0.5], G_TROT = [0.5, 1.0, 0.0, 0.5];
const G_CANTER = [0.27, 0.52, 0.0, 0.27], G_GALLOP = [0.4, 0.5, 0.0, 0.1];
const MAX_STANCE = 1.12;                          // metres a planted hoof can sweep under the body

// --------------------------------------------------------------------------- geometry builder
const _r = new Float32Array(6), _ra = new Float32Array(6), _rb = new Float32Array(6);
const _p = new THREE.Vector3();
const _col = new THREE.Color();

function ringAt(rings, s, out) {                  // Catmull-Rom through the ring table
  const n = rings.length - 1;
  s = clamp(s, 0, n);
  const i = Math.min(n - 1, Math.floor(s)), t = s - i;
  const a = rings[Math.max(0, i - 1)], b = rings[i], c = rings[i + 1], d = rings[Math.min(n, i + 2)];
  const t2 = t * t, t3 = t2 * t;
  for (let k = 0; k < 6; k++) {
    out[k] = 0.5 * (2 * b[k] + (c[k] - a[k]) * t + (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * t2 + (3 * b[k] - 3 * c[k] + d[k] - a[k]) * t3);
  }
  if (out[2] < 0.004) out[2] = 0.004;
  if (out[3] < 0.004) out[3] = 0.004;
  return out;
}

function makeBuilder() {
  const pos = [], col = [], idx = [];
  const B = {
    /** Swept tube (or open shell when a0/a1 given) along a ring table lying in the YZ plane. */
    tube(rings, o = {}) {
      const { seg = 10, sub = 3, paint = null, color = 0xffffff, x = 0, mx = 1, my = 1, inflate = 0, m = null } = o;
      const s0 = o.s0 ?? 0, s1 = o.s1 ?? rings.length - 1;
      const open = o.a0 !== undefined;
      const n = Math.max(1, Math.ceil((s1 - s0) * sub));
      const cols = open ? seg + 1 : seg;
      const base = pos.length / 3;
      for (let i = 0; i <= n; i++) {
        const s = s0 + ((s1 - s0) * i) / n;
        ringAt(rings, s, _r); ringAt(rings, s - 0.02, _ra); ringAt(rings, s + 0.02, _rb);
        let ty = _rb[0] - _ra[0], tz = _rb[1] - _ra[1];
        const tl = Math.hypot(ty, tz) || 1; ty /= tl; tz /= tl;
        const uy = tz, uz = -ty;                  // in-plane normal ("top" of the section)
        for (let j = 0; j < cols; j++) {
          const a = open ? o.a0 + ((o.a1 - o.a0) * j) / seg : (j / seg) * TAU;
          const ca = Math.cos(a), sa = Math.sin(a);
          const nar = 1 - (sa > 0 ? _r[4] : _r[5]) * sa * sa;   // egg-shaped section
          const d = (_r[3] * my + inflate) * sa;
          _p.set(x + (_r[2] * mx + inflate) * ca * nar, _r[0] + uy * d, _r[1] + uz * d);
          if (m) _p.applyMatrix4(m);
          pos.push(_p.x, _p.y, _p.z);
          if (paint) paint(i / n, sa, _col, s); else _col.setHex(color);
          col.push(_col.r, _col.g, _col.b);
        }
      }
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < seg; j++) {
          const j2 = open ? j + 1 : (j + 1) % seg;
          const A = base + i * cols + j, Bv = base + i * cols + j2, C = A + cols, D = Bv + cols;
          idx.push(A, Bv, C, Bv, D, C);
        }
      }
      return B;
    },
    /** Merge a THREE geometry with a flat colour. */
    geom(geo, m, color) {
      const base = pos.length / 3, p = geo.attributes.position;
      _col.setHex(color);
      for (let i = 0; i < p.count; i++) {
        _p.fromBufferAttribute(p, i); if (m) _p.applyMatrix4(m);
        pos.push(_p.x, _p.y, _p.z); col.push(_col.r, _col.g, _col.b);
      }
      const ix = geo.index;
      if (ix) for (let i = 0; i < ix.count; i++) idx.push(base + ix.getX(i));
      else for (let i = 0; i < p.count; i++) idx.push(base + i);
      geo.dispose();
      return B;
    },
    build() {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      g.computeBoundingSphere();
      return g;
    },
  };
  return B;
}

const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _s = new THREE.Vector3(1, 1, 1);
const mat = (x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx) =>
  _m.compose(_p.set(x, y, z).clone(), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(sx, sy, sz)).clone();

// --------------------------------------------------------------------------- per-kind geometry kit
const kits = {};
const mats = {};
const C = (hex) => new THREE.Color(hex);

function buildKit(kind) {
  const K = KINDS[kind];
  const coat = C(K.coat), dorsal = C(K.dorsal), belly = C(K.belly), legs = C(K.legs), muzzle = C(K.muzzle);
  const hair = C(K.hair), hoof = C(K.hoof);
  let seed = kind.length * 17;
  // flea-bitten speckle / coat breakup
  const speck = (c, amt = 0.1) => { const k = 1 + (hash1(seed++) - 0.5) * amt * 2; c.r *= k; c.g *= k; c.b *= k * 0.985; };
  const kit = { K };

  // ---- torso + static tack
  {
    const B = makeBuilder();
    const rings = TORSO.map((r) => [r[0], r[1], r[2], r[3], r[4], r[5]]);
    rings[2][2] *= K.hips; rings[3][2] *= K.hips; rings[1][2] *= K.hips;
    const o = { mx: K.girth, my: K.depth };
    B.tube(rings, {
      ...o, seg: 16, sub: 3,
      paint(t, sa, c) {
        c.copy(coat);
        if (sa > 0.55) c.lerp(dorsal, (sa - 0.55) * 1.6);
        if (sa < -0.35) c.lerp(belly, Math.min(1, (-sa - 0.35) * 1.7));
        speck(c, kind === 'charger' ? 0.25 : 0.12);
      },
    });
    const L = K.leather, LD = K.leatherDark;
    if (kind === 'donkey') {
      // pack saddle: blanket, wooden cross-trees, two wicker panniers
      B.tube(rings, { ...o, s0: 3.6, s1: 6.9, a0: -0.25, a1: Math.PI + 0.25, seg: 12, sub: 3, inflate: 0.014, color: K.blanket });
      B.tube(rings, { ...o, s0: 5.9, s1: 6.25, seg: 16, sub: 3, inflate: 0.02, color: LD });
      for (const sx of [1, -1]) {
        const pan = [[1.2, -0.34, 0.02, 0.06, 0, 0], [1.2, -0.28, 0.13, 0.21, 0.5, 0.1], [1.2, 0.0, 0.15, 0.23, 0.55, 0.1], [1.2, 0.3, 0.13, 0.21, 0.5, 0.1], [1.2, 0.36, 0.02, 0.06, 0, 0]];
        B.tube(pan, { x: sx * 0.42, seg: 9, sub: 2, paint(t, sa, c) { c.setHex(0x8f7648); speck(c, 0.3); } });
        B.tube([[1.47, 0.02, 0.015, 0.02, 0, 0], [1.5, 0.02, 0.015, 0.02, 0, 0]], { x: sx * 0.2, seg: 5, color: LD });
      }
      B.geom(new THREE.CylinderGeometry(0.022, 0.022, 0.62, 6), mat(0, 1.53, -0.2, 0, 0, Math.PI / 2), 0x5b4329);
      B.geom(new THREE.CylinderGeometry(0.022, 0.022, 0.62, 6), mat(0, 1.53, 0.22, 0, 0, Math.PI / 2), 0x5b4329);
    } else {
      const big = kind === 'charger';
      // saddle blanket / caparison with a trim band along its lower edge
      const sA = big ? 2.3 : 3.75, sB = big ? 7.35 : 6.75, drop = big ? 0.62 : 0.3;
      B.tube(rings, { ...o, s0: sA, s1: sB, a0: -drop, a1: Math.PI + drop, seg: 14, sub: 3, inflate: 0.014,
        paint(t, sa, c) { c.setHex(sa < -Math.sin(drop) + 0.12 || t < 0.04 || t > 0.96 ? K.trim : K.blanket); speck(c, 0.06); } });
      // saddle: high cantle, dipped seat, high pommel
      const seat = [[1.5, -0.3, 0.05, 0.02, 0, 0], [1.6, -0.24, 0.17, 0.085, 0.3, 0], [1.535, -0.1, 0.2, 0.05, 0.2, 0],
        [1.525, 0.1, 0.18, 0.045, 0.2, 0], [1.56, 0.27, 0.13, 0.06, 0.5, 0], [1.66, 0.345, 0.075, 0.075, 0.5, 0], [1.6, 0.39, 0.03, 0.03, 0, 0]];
      B.tube(seat, { seg: 10, sub: 3, paint(t, sa, c) { c.setHex(sa > 0.2 ? L : LD); speck(c, 0.16); } });
      // flaps, girth, breast strap
      for (const sx of [0, 1]) {
        B.tube(rings, { ...o, s0: 4.75, s1: 6.2, a0: sx ? Math.PI * 0.62 : Math.PI * 0.38, a1: sx ? Math.PI * 1.07 : -0.07 * Math.PI, seg: 6, sub: 3, inflate: 0.026, color: L });
      }
      B.tube(rings, { ...o, s0: 5.75, s1: 6.05, seg: 16, sub: 4, inflate: 0.02, color: LD });
      B.tube(rings, { ...o, s0: 8.25, s1: 8.5, a0: -1.25, a1: Math.PI + 1.25, seg: 12, sub: 6, inflate: 0.012, color: big ? K.blanket : LD });
      // stirrup leathers + irons
      for (const sx of [1, -1]) {
        const x = sx * (0.3 * K.girth + 0.03);
        B.tube([[1.44, 0.16, 0.006, 0.016, 0, 0], [0.92, 0.17, 0.006, 0.016, 0, 0]], { x, seg: 4, sub: 1, color: LD });
        B.geom(new THREE.TorusGeometry(0.062, 0.011, 5, 10), mat(x, 0.86, 0.17, 0, Math.PI / 2, 0, 1, 1.15, 1), K.metal);
      }
    }
    kit.torso = B.build();
  }

  // ---- neck
  {
    const B = makeBuilder();
    const nl = K.neckLen;
    const rings = NECK.map((r) => [r[0] * nl, r[1] * nl, r[2], r[3], r[4], r[5]]);
    kit.neckRings = rings;
    B.tube(rings, { seg: 12, sub: 3, mx: K.neckThick, my: lerp(1, K.neckThick, 0.75),
      paint(t, sa, c) { c.copy(coat); if (sa > 0.6) c.lerp(dorsal, (sa - 0.6) * 1.5); if (sa < -0.5) c.lerp(belly, (-sa - 0.5) * 0.8); speck(c, 0.12); } });
    kit.neck = B.build();
    kit.headPivot = [rings[4][0] + 0.03 * nl, rings[4][1] + 0.0];
    // mane: overlapping tapered locks along the crest (upright bristle for the donkey)
    const M = makeBuilder();
    const upright = kind === 'donkey';
    const N = upright ? 14 : 17;
    const crestAt = (s, out) => {
      ringAt(rings, s, _r); ringAt(rings, s - 0.02, _ra); ringAt(rings, s + 0.02, _rb);
      let ty = _rb[0] - _ra[0], tz = _rb[1] - _ra[1]; const tl = Math.hypot(ty, tz) || 1; ty /= tl; tz /= tl;
      const d = _r[3] * lerp(1, K.neckThick, 0.75) * 0.97;
      return out.set(0, _r[0] + tz * d, _r[1] - ty * d);
    };
    kit.manePivot = crestAt(2.4, new THREE.Vector3());
    const cp = new THREE.Vector3();
    for (let i = 0; i < N; i++) {
      const s = 0.55 + (i / (N - 1)) * 3.75;
      crestAt(s, cp).sub(kit.manePivot);
      const len = upright ? 0.085 : 0.24 + 0.1 * Math.sin((i / (N - 1)) * Math.PI) + hash1(i * 7 + 3) * 0.06;
      const lock = [[0.02, 0, 0.011, 0.06, 0, 0], [-len * 0.45, 0, 0.012, 0.072, 0, 0], [-len * 0.85, 0.012, 0.008, 0.045, 0, 0], [-len, 0.02, 0.004, 0.01, 0, 0]];
      const m = upright
        ? mat(cp.x, cp.y, cp.z, -0.85 + Math.PI, 0, (hash1(i) - 0.5) * 0.2)
        : mat(cp.x - 0.02, cp.y - 0.005, cp.z, -0.55, 0, -0.56 - hash1(i * 3) * 0.14);
      M.tube(lock, { seg: 5, sub: 2, m, paint(t, sa, c) { c.copy(hair); speck(c, 0.3); } });
    }
    kit.mane = M.build();
  }

  // ---- head (+ bridle, eyes, nostrils, forelock)
  {
    const B = makeBuilder();
    const hs = K.head;
    const rings = HEAD.map((r) => [r[0] * hs, r[1] * hs, r[2] * hs, r[3] * hs, r[4], r[5]]);
    B.tube(rings, { seg: 12, sub: 3,
      paint(t, sa, c) { c.copy(coat); c.lerp(muzzle, smoothstep(0.62, 0.9, t)); if (sa > 0.7 && t < 0.6) c.lerp(dorsal, 0.3); speck(c, 0.1); } });
    const eye = new THREE.SphereGeometry(0.021 * hs, 8, 6);
    for (const sx of [1, -1]) {
      B.geom(eye.clone(), mat(sx * 0.094 * hs, 0.035 * hs, 0.15 * hs), 0x0a0706);
      B.geom(new THREE.SphereGeometry(0.014 * hs, 6, 4), mat(sx * 0.04 * hs, -0.03 * hs, 0.6 * hs, 0, 0, 0, 1, 1.3, 0.8), 0x120d0b);
    }
    eye.dispose();
    const LD = K.leatherDark;
    // bridle: headstall, browband, noseband, cheek pieces, bit rings
    B.tube(rings, { s0: 0.72, s1: 0.9, seg: 12, sub: 8, inflate: 0.008, color: LD });
    B.tube(rings, { s0: 3.25, s1: 3.5, seg: 12, sub: 8, inflate: 0.007, color: LD });
    for (const sx of [1, -1]) {
      B.tube([[0.03 * hs, 0.0, 0.005, 0.012, 0, 0], [-0.045 * hs, 0.37 * hs, 0.005, 0.012, 0, 0]], { x: sx * 0.108 * hs, seg: 4, sub: 1, color: LD,
        m: mat(0, 0, 0, 0, sx * -0.07, 0) });
      B.geom(new THREE.TorusGeometry(0.022, 0.005, 4, 8), mat(sx * 0.07 * hs, -0.085 * hs, 0.47 * hs, 0, Math.PI / 2, 0), K.metal);
    }
    if (kind !== 'donkey') {
      B.tube([[0.0, 0, 0.012, 0.05, 0, 0], [-0.09, 0.0, 0.01, 0.04, 0, 0], [-0.17, 0.01, 0.004, 0.01, 0, 0]],
        { seg: 5, sub: 2, m: mat(0, 0.125 * hs, 0.0, -1.25, 0, 0), paint(t, sa, c) { c.copy(hair); speck(c, 0.3); } });
    }
    kit.head = B.build();
    kit.bit = [0.072 * hs, -0.085 * hs, 0.47 * hs];
    kit.earPos = [0.062 * hs, 0.105 * hs, -0.03 * hs];
    const E = makeBuilder();
    const el = K.ear;
    E.tube([[0, -0.01, 0.022, 0.02, 0, 0], [0.012, el * 0.3, 0.034, 0.02, 0, 0.3], [0.02, el * 0.7, 0.028, 0.014, 0, 0.3], [0.02, el, 0.004, 0.004, 0, 0]],
      { seg: 6, sub: 2, m: mat(0, 0, 0, -Math.PI / 2 + 0.15, 0, 0), paint(t, sa, c) { c.copy(coat).lerp(dorsal, 0.4 + t * 0.6); } });
    kit.ear = E.build();
  }

  // ---- legs
  const lk = K.leg;
  const legPaint = (dark0) => (t, sa, c) => { c.copy(coat).lerp(legs, clamp01(dark0 + t * (1 - dark0) * 1.2)); speck(c, 0.1); };
  const seg = (rings, paint, sg = 8) => makeBuilder().tube(rings, { seg: sg, sub: 2, mx: lk, my: lerp(1, lk, 0.7), paint }).build();
  const upPaint = (t, sa, c) => { c.copy(coat).lerp(legs, smoothstep(0.45, 1, t) * 0.85); speck(c, 0.12); };
  kit.foreUp = seg(FORE_UP, upPaint, 9);
  kit.foreLo = seg(FORE_LO, legPaint(0.85));
  kit.hindUp = seg(HIND_UP, upPaint, 9);
  kit.hindLo = seg(HIND_LO, legPaint(0.85));
  kit.foot = seg(FOOT, (t, sa, c) => { c.copy(t > 0.5 ? hoof : legs); speck(c, 0.15); });

  // ---- tail segments
  kit.tail = [];
  for (let i = 0; i < TAIL_SEGS; i++) {
    const r0 = K.tailR[i], r1 = K.tailR[i + 1], l = K.tailLen;
    kit.tail.push(makeBuilder().tube([[0.03, 0, r0 * 0.8, r0, 0, 0], [-l * 0.5, 0, (r0 + r1) * 0.55, (r0 + r1) * 0.5, 0, 0], [-l - 0.03, 0, r1 * 0.9, r1, 0, 0]],
      { seg: 6, sub: 2, paint(t, sa, c) { c.copy(hair); speck(c, 0.3); } }).build());
  }
  return kit;
}

function getKit(kind) { return kits[kind] || (kits[kind] = buildKit(kind)); }

function ensureMaterials() {
  if (mats.rein) return;
  for (const kind in KINDS) {
    mats[kind] = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: KINDS[kind].rough, metalness: kind === 'charger' ? 0.08 : 0.0 });
  }
  mats.hair = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  mats.rein = new THREE.MeshStandardMaterial({ color: 0x2a1a10, roughness: 0.85, metalness: 0 });
}

// --------------------------------------------------------------------------- instance
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3();
const _ik = { a1: 0, a2: 0 };

/** 2-bone IK in the sagittal plane. ty<0 is down, tz>0 is forward. Angles measured from straight down, + = forward. */
function solveLeg(ty, tz, l1, l2, bend) {
  let d = Math.hypot(ty, tz);
  const max = (l1 + l2) * 0.999, min = Math.abs(l1 - l2) + 0.08;
  if (d > max) { ty *= max / d; tz *= max / d; d = max; } else if (d < min) { const k = min / (d || 1); ty *= k; tz *= k; d = min; }
  const a0 = Math.atan2(tz, -ty);
  const A = Math.acos(clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1));
  const a1 = a0 + bend * A;
  const ky = -Math.cos(a1) * l1, kz = Math.sin(a1) * l1;
  _ik.a1 = a1;
  _ik.a2 = Math.atan2(tz - kz, -(ty - ky));
}

function createHorse(opts = {}) {
  ensureMaterials();
  const kind = KINDS[opts.kind] ? opts.kind : 'rocinante';
  const K = KINDS[kind], kit = getKit(kind), material = mats[kind];
  const size = K.size * (opts.scale || 1);
  const seed = Math.random() * 100;

  const group = new THREE.Group(); group.name = 'horse:' + kind;
  const rig = new THREE.Group(); rig.scale.setScalar(size); group.add(rig);          // roll / collapse
  const pitch = new THREE.Group(); pitch.position.set(0, HIP_Y, HIP_Z); rig.add(pitch); // pitch / rear / bob
  const body = new THREE.Group(); body.position.set(0, -HIP_Y, -HIP_Z); pitch.add(body);
  const mesh = (geo, parent, m = material, shadow = true) => { const o = new THREE.Mesh(geo, m); o.castShadow = shadow; parent.add(o); return o; };

  const torso = mesh(kit.torso, body); torso.receiveShadow = true;
  const neck = new THREE.Group(); neck.position.set(0, 1.3, 0.62); body.add(neck);
  mesh(kit.neck, neck);
  const mane = mesh(kit.mane, neck, mats.hair, false); mane.position.copy(kit.manePivot);
  const maneAxis = new THREE.Vector3(0, 0.75, 0.66).normalize();
  const head = new THREE.Group(); head.position.set(0, kit.headPivot[0], kit.headPivot[1]); neck.add(head);
  mesh(kit.head, head);
  const ears = [];
  for (let i = 0; i < 2; i++) {
    const ear = mesh(kit.ear, head, material, false);
    ear.position.set((i ? -1 : 1) * kit.earPos[0], kit.earPos[1], kit.earPos[2]);
    ears.push(ear);
  }
  const saddle = new THREE.Object3D(); saddle.name = 'saddle';
  saddle.position.set(0, kind === 'donkey' ? 1.5 : SADDLE_Y + 0.045, kind === 'donkey' ? 0.0 : SADDLE_Z);
  saddle.scale.setScalar(1 / size);   // riders keep their true size on every mount (donkey rig is 0.7x)
  body.add(saddle);

  // legs: 0 LF, 1 RF, 2 LH, 3 RH   (left is +X)
  const legs = [];
  for (let i = 0; i < 4; i++) {
    const fore = i < 2, D = fore ? FORE : HIND;
    const up = new THREE.Group(); up.position.set((i % 2 ? -1 : 1) * LEG_X * (fore ? 0.92 : 1) * K.girth, D.y, D.z); body.add(up);
    mesh(fore ? kit.foreUp : kit.hindUp, up);
    const lo = new THREE.Group(); lo.position.y = -D.l1; up.add(lo);
    mesh(fore ? kit.foreLo : kit.hindLo, lo);
    const foot = new THREE.Group(); foot.position.y = -D.l2; lo.add(foot);
    mesh(kit.foot, foot);
    legs.push({ D, up, lo, foot, lp: 0, x: up.position.x });
  }

  // tail chain
  const tail = [], tailA = new Float32Array(TAIL_SEGS), tailV = new Float32Array(TAIL_SEGS), tailS = new Float32Array(TAIL_SEGS);
  let tp = body;
  for (let i = 0; i < TAIL_SEGS; i++) {
    const t = new THREE.Group();
    if (i === 0) t.position.set(0, 1.44, -0.93); else t.position.y = -K.tailLen;
    tp.add(t); mesh(kit.tail[i], t, mats.hair, i < 4); tail.push(t); tp = t;
  }

  // reins: two thin triangular-section tubes from the bit rings to the rider's hands
  const reinGeo = new THREE.BufferGeometry();
  const reinPos = new Float32Array(2 * REIN_PTS * 3 * 3);
  {
    const ix = [];
    for (let r = 0; r < 2; r++) for (let i = 0; i < REIN_PTS - 1; i++) for (let j = 0; j < 3; j++) {
      const a = (r * REIN_PTS + i) * 3 + j, b = (r * REIN_PTS + i) * 3 + ((j + 1) % 3);
      ix.push(a, b, a + 3, b, b + 3, a + 3);
    }
    reinGeo.setAttribute('position', new THREE.BufferAttribute(reinPos, 3).setUsage(THREE.DynamicDrawUsage));
    reinGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(reinPos.length), 3));
    const nrm = reinGeo.attributes.normal.array;
    for (let i = 0; i < nrm.length / 9; i++) nrm.set([0, 1, 0, 0.87, -0.5, 0, -0.87, -0.5, 0], i * 9);
    reinGeo.setIndex(ix);
    reinGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 1.5, 0.8), 2);
  }
  const reins = new THREE.Mesh(reinGeo, mats.rein); reins.frustumCulled = false; body.add(reins);
  const handY = saddle.position.y + 0.3, handZ = saddle.position.z + 0.3;

  // animation state
  let vs = 0, phase = 0, deadT = 0, rearS = 0, turnS = 0, time = seed, bobPrev = 0, pitchPrev = 0;

  const inst = {
    group, saddle, kind, phase: 0, onFootfall: null,
    withersHeight: 1.565 * size,
    update(dt, st) {
      st = st || _idle;
      dt = Math.min(dt > 0 ? dt : 0, 0.1);
      time += dt;
      const dead = !!st.dead;
      deadT = clamp01(deadT + (dead ? dt / 0.85 : -dt * 3));
      const alive = 1 - deadT;
      const speed = dead ? 0 : Math.abs(st.speed || 0) / size;     // gait is computed for the unit horse
      vs = damp(vs, speed, dead ? 5 : 9, dt);
      rearS = damp(rearS, dead ? 0 : clamp01(st.rear || 0), 7, dt);
      turnS = damp(turnS, clamp(st.turn || 0, -1, 1), 6, dt);
      const v = vs;

      // ---- gait blend
      const t1 = smoothstep(1.6, 2.6, v), t2 = smoothstep(5.0, 6.2, v), t3 = smoothstep(9.5, 11.5, v);
      const move = smoothstep(0.05, 0.6, v) * alive;
      const idle = 1 - move;
      const stride = 1.6 + 0.251 * Math.max(0, v - 1.5);            // 1.6 m walk .. 6.5 m flat-out
      let duty = lerp(lerp(lerp(0.62, 0.42, t1), 0.34, t2), 0.24, t3);
      const stance = Math.min(stride * duty, MAX_STANCE) * move;
      duty = Math.max(0.12, Math.min(duty, MAX_STANCE / stride));   // planted hooves keep true ground speed
      phase += (v / stride) * dt;
      phase -= Math.floor(phase);
      inst.phase = phase;
      const ph = phase * TAU;

      // ---- body: bob, pitch rock, lean, rear, collapse
      const wWalk = (1 - t1) * move, wTrot = t1 * (1 - t2) * move, wRun = t2 * move;
      const rock = -Math.cos(ph - 0.3);                             // +1 when the forehand lands (nose down)
      let bob = wWalk * 0.012 * Math.cos(2 * ph) - wTrot * 0.032 * Math.cos(2 * (ph - 1.3)) - wRun * lerp(0.045, 0.055, t3) * Math.cos(ph - 1.9);
      bob += -0.02 * t2 - 0.05 * t3;                                // body lowers and stretches at speed
      const breath = Math.sin(time * 1.7) * 0.5 + 0.5;
      bob += idle * alive * breath * 0.006;
      const rearE = rearS * rearS * (3 - 2 * rearS);
      const pitchA = wRun * lerp(0.045, 0.062, t3) * rock - rearE * 0.82 + deadT * 0.04;
      pitch.rotation.x = pitchA;
      pitch.position.y = HIP_Y + bob - rearE * 0.1;
      const fall = deadT * deadT * (1 + 0.18 * Math.sin(deadT * Math.PI));   // accelerate, then settle
      rig.rotation.z = turnS * 0.2 * smoothstep(1, 12, v) * alive + idle * alive * Math.sin(time * 0.31 + seed) * 0.012 + fall * (Math.PI / 2 - 0.1);
      rig.position.y = (0.04 + fall * 0.25) * size;   // +4 cm: hoof soles sit on the ground instead of sinking
      torso.scale.x = 1 + breath * 0.012 * (0.4 + 0.6 * idle) + smoothstep(8, 20, v) * 0.008 * Math.sin(ph);

      // ---- neck & head: pump opposite the hindquarters' drive, nod at the walk, stretch at the gallop
      const toss = Math.pow(Math.max(0, Math.sin(time * 0.37 + seed)), 40) * idle * alive;
      const stretch = 0.14 * t2 + 0.3 * t3;
      const pump = wRun * lerp(0.07, 0.11, t3) * rock + wWalk * 0.035 * Math.sin(2 * ph) + wTrot * 0.012 * Math.cos(2 * ph);
      neck.rotation.x = stretch + pump - toss * 0.3 + rearE * 0.3 + deadT * 0.75 + idle * Math.sin(time * 0.23 + seed * 2) * 0.03;
      neck.rotation.y = -turnS * 0.22 * alive + idle * Math.sin(time * 0.17 + seed) * 0.08;
      neck.rotation.z = turnS * 0.05;
      head.rotation.x = 0.98 - stretch * 0.75 - pump * 0.6 + toss * 0.35 + rearE * 0.25 - deadT * 0.3;
      head.rotation.y = -turnS * 0.12 * alive;
      for (let i = 0; i < 2; i++) {
        const flick = Math.pow(Math.max(0, Math.sin(time * (0.9 + i * 0.23) + seed * (i + 1))), 14);
        ears[i].rotation.x = -0.25 * t3 - flick * 0.5 * alive - toss * 0.4 + rearE * -0.5;
        ears[i].rotation.z = (i ? 1 : -1) * (0.22 + flick * 0.25 + deadT * 0.5);
      }
      // mane lifts and flutters with speed, swings out through turns
      const maneA = smoothstep(2, 18, v) * 0.5 + Math.sin(ph * 2 + 1) * 0.06 * move + Math.sin(time * 5.3 + seed) * 0.035 * (0.3 + t2) - turnS * 0.15 + bobPrev * 0.4;
      mane.quaternion.setFromAxisAngle(maneAxis, kind === 'donkey' ? maneA * 0.1 : -maneA);

      // ---- legs: stance (planted, sweeping back at ground speed) / swing (fold and reach), then IK
      const c = Math.cos(pitchA), s = Math.sin(pitchA);
      const py = pitch.position.y;
      const lift = lerp(0.07, 0.34, smoothstep(1, 14, v)) * move;
      for (let i = 0; i < 4; i++) {
        const L = legs[i], D = L.D, fore = i < 2;
        const off = lerp(lerp(lerp(G_WALK[i], G_TROT[i], t1), G_CANTER[i], t2), G_GALLOP[i], t3);
        let lp = phase - off; lp -= Math.floor(lp);
        let gz, gy = FETLOCK_H, toe = 0;
        if (lp < duty) {
          const u = lp / duty;
          gz = stance * (0.5 - u);
          gy -= Math.sin(u * Math.PI) * 0.018 * (t2 + t3);          // fetlock sinks under load
          toe = smoothstep(0.75, 1, u) * 0.5 * move;                // heel-off before the hoof leaves
        } else {
          const u = (lp - duty) / (1 - duty);
          const e = u * u * (3 - 2 * u);
          gz = stance * (e - 0.5) + Math.sin(u * Math.PI) * 0.05 * t3 * (fore ? 1 : -0.5);
          const h = Math.sin(Math.min(1, u * 1.15) * Math.PI);
          gy += lift * (fore ? 1 : 0.8) * h * (1 - 0.25 * u);
          toe = Math.sin(Math.pow(u, 0.7) * Math.PI) * (0.5 + 0.9 * smoothstep(1, 10, v)) * move;
        }
        // a real strike wraps lp by ~1; small backward drifts come from the gait-offset blend and are not strikes
        if (move > 0.02 && L.lp - lp > 0.5 && alive > 0.5 && rearS < 0.5 && inst.onFootfall) {
          _v.set(L.x, 0, D.restZ + stance * 0.5).applyMatrix4(rig.matrixWorld);
          inst.onFootfall(i, _v, clamp(0.25 + v / 16, 0, 1));
        }
        L.lp = lp;
        gz += D.restZ + (fore ? 0.07 : 0.04) * t3 + (fore ? -0.02 : 0.03) * idle * Math.sin(time * 0.2 + i * 2 + seed);
        // ground frame -> body frame (undo pitch about the hip pivot), then relative to the leg root
        const dy = gy - py, dz = gz - HIP_Z;
        let ty = HIP_Y + dy * c + dz * s - D.y;
        let tz = HIP_Z - dy * s + dz * c - D.z;
        if (fore && rearE > 0.001) {                                // pawing the air
          const k = time * 7.5 + i * Math.PI;
          ty = lerp(ty, -0.52 + 0.13 * Math.sin(k), rearE);
          tz = lerp(tz, 0.34 + 0.16 * Math.cos(k), rearE);
          toe = lerp(toe, 1.1 + 0.3 * Math.sin(k), rearE);
        }
        if (deadT > 0) {                                            // limp, half-folded
          ty = lerp(ty, fore ? -0.74 : -0.7, deadT);
          tz = lerp(tz, fore ? 0.3 + i * 0.12 : 0.12 + (i - 2) * 0.14, deadT);
          toe = lerp(toe, 0.7, deadT);
        }
        solveLeg(ty, tz, D.l1, D.l2, D.bend);
        L.up.rotation.x = -_ik.a1;
        L.lo.rotation.x = -(_ik.a2 - _ik.a1);
        L.foot.rotation.x = _ik.a2 + pitchA * (1 - rearE) + toe;    // hoof stays level in stance, flips back in swing
        L.up.rotation.z = (i % 2 ? -1 : 1) * (deadT * 0.06);
      }

      // ---- tail: spring chain with follow-through
      const bobV = dt > 0 ? (bob - bobPrev) / dt : 0, pitchV = dt > 0 ? (pitchA - pitchPrev) / dt : 0;
      bobPrev = bob; pitchPrev = pitchA;
      const tailLift = 0.5 + smoothstep(2, 16, v) * 0.75 - rearE * 0.4 - deadT * 0.3;
      const swish = Math.pow(Math.max(0, Math.sin(time * 0.6 + seed * 3)), 6) * idle * alive;
      for (let i = 0; i < TAIL_SEGS; i++) {
        const target = i === 0 ? tailLift : (0.5 - tailLift) * 0.3 - 0.02;
        const k = 60 - i * 6, damping = 7 - i * 0.5;
        tailV[i] += ((target - tailA[i]) * k - tailV[i] * damping + (bobV * 2.2 - pitchV * 3) * (0.4 + i * 0.25)) * dt;
        tailA[i] = clamp(tailA[i] + tailV[i] * dt, -1.2, 1.9);
        tail[i].rotation.x = tailA[i];
        const sideT = Math.sin(time * 6 - i * 0.7) * swish * 0.22 + turnS * 0.1 * smoothstep(2, 12, v) + Math.sin(ph - i * 0.6) * 0.03 * move;
        tailS[i] = damp(tailS[i], sideT, 10 - i, dt);
        tail[i].rotation.z = tailS[i];
      }

      // ---- reins: bit rings (head space) -> hands (body space), with slack that tightens at speed
      neck.updateMatrix(); head.updateMatrix();
      const sag = 0.1 - 0.05 * t3 + 0.04 * idle;
      for (let r = 0; r < 2; r++) {
        const sx = r ? -1 : 1;
        _v.set(sx * kit.bit[0], kit.bit[1], kit.bit[2]).applyMatrix4(head.matrix).applyMatrix4(neck.matrix);
        _v2.set(sx * 0.09, handY, handZ);
        for (let i = 0; i < REIN_PTS; i++) {
          const u = i / (REIN_PTS - 1), o = (r * REIN_PTS + i) * 9;
          const x = lerp(_v.x, _v2.x, u) + sx * Math.sin(u * Math.PI) * 0.1;
          const y = lerp(_v.y, _v2.y, u) - Math.sin(u * Math.PI) * sag;
          const z = lerp(_v.z, _v2.z, u);
          reinPos[o] = x; reinPos[o + 1] = y + 0.009; reinPos[o + 2] = z;
          reinPos[o + 3] = x + 0.008; reinPos[o + 4] = y - 0.005; reinPos[o + 5] = z;
          reinPos[o + 6] = x - 0.008; reinPos[o + 7] = y - 0.005; reinPos[o + 8] = z;
        }
      }
      reinGeo.attributes.position.needsUpdate = true;
    },
    dispose() {
      if (group.parent) group.parent.remove(group);
      reinGeo.dispose();
      inst.onFootfall = null;
    },
  };
  tailA[0] = 0.5;
  inst.update(0, _idle);
  return inst;
}
const _idle = { speed: 0, turn: 0, rear: 0, dead: false };

// --------------------------------------------------------------------------- module
const debugHorses = [];

export default {
  name: 'horse',
  init(game) {
    ensureMaterials();
    game.factories.horse = createHorse;
    /** Test hook: park a horse 5 m in front of the camera, side-on. Returns the instance. */
    game.debug.showHorse = (kind = 'rocinante', state = {}) => {
      const h = createHorse({ kind });
      const cam = game.camera;
      if (cam) {
        cam.getWorldDirection(_v); _v.y = 0; _v.normalize();
        h.group.position.copy(cam.position).addScaledVector(_v, 5);
        h.group.position.y = game.world.heightAt(h.group.position.x, h.group.position.z);
        h.group.rotation.y = Math.atan2(_v.x, _v.z) + Math.PI / 2;
      }
      game.scene.add(h.group);
      debugHorses.push({ h, state: Object.assign({ speed: 0, turn: 0, rear: 0, dead: false }, state) });
      return h;
    };
    game.debug.clearHorses = () => { for (const d of debugHorses) d.h.dispose(); debugHorses.length = 0; };
  },
  update(dt) {
    for (let i = 0; i < debugHorses.length; i++) debugHorses[i].h.update(dt, debugHorses[i].state);
  },
};
