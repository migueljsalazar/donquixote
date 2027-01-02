// THE GIANTS — windmills that Quixote's madness turns into colossal giants.
// Registers game.spawners.giant. Lifecycle: dormant mill -> awakening -> fight (sweep / slam / stomp)
// -> stagger (heart exposed) -> death (topples into a ruined mill). See the ENEMY CONTRACT in game.js.
import * as THREE from './three.js';
import { TAU, clamp, clamp01, lerp, damp, smoothstep, angleDiff, wrapAngle, easeOutBack, easeInCubic,
  easeInOutCubic, noise2, hash1, mulberry32 } from './util.js';

const NAMES = ['Briareus', 'Enceladus', 'Typhon', 'Caraculiambro'];
const MAX_ALIVE = 3;
const THIGH = 2.8, SHIN = 2.8, HIP_X = 1.7;       // rig units (rig is 15 m tall at scale 1)
const UPPER = 4.2, FORE = 5.8;
const AWAKEN_T = 3.6, AWAKEN_PEAK = 2.3, DEATH_T = 4.6, DEATH_CRASH = 2.5;

// ---------------------------------------------------------------- module scratch (no per-frame allocations)
const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _v4 = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _colA = new THREE.Color(), _colB = new THREE.Color();
const _burst = { count: 30, speed: 4, scale: 1, spread: 1, dir: _up };
const _millArgs = { sailSpeed: 0.5 };
const _evStep = { pos: new THREE.Vector3(), strength: 1 };
const _evSlam = { pos: new THREE.Vector3(), radius: 9 };
const POSE_KEYS = ['py', 'px', 'tp', 'ty', 'tr', 'hd', 'axL', 'azL', 'aeL', 'axR', 'azR', 'aeR', 'hxL', 'knL', 'hxR', 'knR', 'wing'];
const T = {};                                      // target pose, rewritten every frame
for (const k of POSE_KEYS) T[k] = 0;

let G = null;                                      // game
let A = null;                                      // shared assets (geometries, materials, textures)
const giants = [];                                 // every record of this run (alive, dying or ruined)
let warned = false;

// ---------------------------------------------------------------- geometry helpers (init time only)
function M(x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  return new THREE.Matrix4().compose(new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)), new THREE.Vector3(sx, sy, sz));
}
/** Push vertices along their normals with value noise (same offset for coincident vertices). */
function rough(geo, amp, freq = 0.9) {
  const p = geo.attributes.position, n = geo.attributes.normal;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const d = noise2(x * freq + z * freq * 0.7 + 3.1, y * freq - z * freq * 0.6) * amp;
    p.setXYZ(i, x + n.getX(i) * d, y + n.getY(i) * d, z + n.getZ(i) * d);
  }
  geo.computeVertexNormals();
  return geo;
}
/** Non-indexed copy with a matrix applied and per-triangle jittered vertex colour. */
function bake(geo, color, m, jitter = 0.1, rnd = Math.random) {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  if (m) g.applyMatrix4(m);
  const n = g.attributes.position.count;
  const col = new Float32Array(n * 3);
  const c = new THREE.Color(color);
  for (let i = 0; i < n; i += 3) {
    const k = 1 + (rnd() * 2 - 1) * jitter;
    for (let j = 0; j < 3 && i + j < n; j++) {
      col[(i + j) * 3] = c.r * k; col[(i + j) * 3 + 1] = c.g * k; col[(i + j) * 3 + 2] = c.b * k;
    }
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}
function merge(list) {
  let total = 0;
  for (const g of list) total += g.attributes.position.count;
  const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3), col = new Float32Array(total * 3), uv = new Float32Array(total * 2);
  let o = 0;
  for (const g of list) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array.subarray(0, n * 3), o * 3);
    if (g.attributes.normal) nor.set(g.attributes.normal.array.subarray(0, n * 3), o * 3);
    if (g.attributes.color) col.set(g.attributes.color.array.subarray(0, n * 3), o * 3); else col.fill(1, o * 3, (o + n) * 3);
    if (g.attributes.uv) uv.set(g.attributes.uv.array.subarray(0, n * 2), o * 2);
    o += n;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.computeBoundingSphere();
  return out;
}

const C_TIMBER = 0x4b3725, C_TIMBER_D = 0x2e2118, C_CANVAS = 0xbfae8a, C_STONE = 0x8c7f69, C_STONE_D = 0x5f5547, C_IRON = 0x2a2623;

/** A lattice sail hanging along -Y from the origin (stock, rails, rungs, tattered canvas, optional claws). */
function sailGeo(len, width, claws, seed) {
  const rnd = mulberry32(seed);
  const parts = [];
  const box = (w, h, d, m, c = C_TIMBER) => parts.push(bake(new THREE.BoxGeometry(w, h, d), c, m, 0.14, rnd));
  box(0.36, len, 0.3, M(0, -len / 2, 0));
  box(0.13, len * 0.84, 0.13, M(width, -len * 0.56, 0, 0, 0, 0.02));
  box(0.1, len * 0.82, 0.1, M(width * 0.5, -len * 0.56, 0.03));
  const rungs = 10;
  for (let i = 0; i < rungs; i++) {
    if (rnd() < 0.12) continue;                                   // broken rungs
    const y = -(0.15 + 0.82 * i / (rungs - 1)) * len;
    box(width + 0.3, 0.09, 0.1, M(width * 0.5, y, 0, 0, 0, (rnd() - 0.5) * 0.08), C_TIMBER_D);
  }
  // canvas: sagging sheet whose free edges are torn into hanging strips
  const cw = 4, ch = 10;
  const cv = new THREE.PlaneGeometry(width * 0.96, len * 0.8, cw, ch);
  const p = cv.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const ix = i % (cw + 1), iy = Math.floor(i / (cw + 1));
    let x = p.getX(i), y = p.getY(i);
    let z = -0.1 - Math.sin((ix / cw) * Math.PI) * 0.28 - Math.sin((iy / ch) * Math.PI * 3) * 0.06;
    if (iy === ch) y -= rnd() * 1.5;                              // ragged sleeve hanging past the frame
    if (iy === 0) y -= rnd() * 0.7;
    if (ix === cw) x -= rnd() * 0.55;
    p.setXYZ(i, x + width * 0.5, y - len * 0.56, z);
  }
  cv.computeVertexNormals();
  parts.push(bake(cv, C_CANVAS, null, 0.2, rnd));
  if (claws) {
    for (let i = 0; i < 4; i++) {
      const a = (i - 1.5) * 0.34;
      const cone = new THREE.ConeGeometry(0.2, 1.9, 5);
      cone.rotateX(Math.PI);                                      // tip toward -Y
      parts.push(bake(cone, C_TIMBER_D, M(Math.sin(a) * 0.9 + 0.1, -len - 0.7 * Math.cos(a), 0.15, -0.3, 0, a), 0.15, rnd));
    }
    parts.push(bake(rough(new THREE.IcosahedronGeometry(0.55, 1), 0.12, 2), C_IRON, M(0, -len + 0.1, 0), 0.1, rnd));
  }
  return merge(parts);
}

function canvasTex(size, draw, srgb) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function buildAssets() {
  const rnd = mulberry32(1605);
  // --- textures
  const masonry = canvasTex(256, (g, s) => {
    g.fillStyle = '#d6ccb6'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 900; i++) {                                // lime-wash blotches and grime
      const v = 150 + rnd() * 90;
      g.fillStyle = `rgba(${v},${v * 0.95},${v * 0.84},0.12)`;
      g.beginPath(); g.arc(rnd() * s, rnd() * s, 2 + rnd() * 14, 0, TAU); g.fill();
    }
    g.strokeStyle = 'rgba(90,74,56,0.33)'; g.lineWidth = 1.2;      // stone courses showing through
    for (let row = 0; row < 8; row++) {
      const y = row * 32 + 4;
      g.beginPath(); g.moveTo(0, y); g.lineTo(s, y + (rnd() - 0.5) * 3); g.stroke();
      for (let x = (row % 2) * 24; x < s; x += 48) { g.beginPath(); g.moveTo(x, y); g.lineTo(x + (rnd() - 0.5) * 4, y + 32); g.stroke(); }
    }
    for (let i = 0; i < 16; i++) {                                 // fallen plaster: bare ochre stone
      g.fillStyle = `rgba(${120 + rnd() * 30},${98 + rnd() * 20},${70 + rnd() * 16},0.7)`;
      g.beginPath(); g.ellipse(rnd() * s, rnd() * s, 6 + rnd() * 16, 4 + rnd() * 10, rnd() * 3, 0, TAU); g.fill();
    }
    const grd = g.createLinearGradient(0, 0, 0, s);                // rain streaks / dirt toward the base
    grd.addColorStop(0, 'rgba(60,45,30,0.0)'); grd.addColorStop(1, 'rgba(60,45,30,0.3)');
    g.fillStyle = grd; g.fillRect(0, 0, s, s);
  }, true);
  const cracks = canvasTex(256, (g, s) => {
    g.fillStyle = '#000'; g.fillRect(0, 0, s, s);
    g.lineCap = 'round'; g.shadowColor = '#ff5a10'; g.shadowBlur = 7;
    for (let i = 0; i < 13; i++) {
      let x = rnd() * s, y = rnd() * s;
      let ang = rnd() * TAU;
      g.strokeStyle = i % 3 ? '#ff7a26' : '#ffc070'; g.lineWidth = 1.2 + rnd() * 2.2;
      g.beginPath(); g.moveTo(x, y);
      const segs = 5 + Math.floor(rnd() * 7);
      for (let k = 0; k < segs; k++) {
        ang += (rnd() - 0.5) * 1.5;
        x += Math.cos(ang) * (8 + rnd() * 16); y += Math.sin(ang) * (8 + rnd() * 16) + 3;
        g.lineTo(x, y);
        if (rnd() < 0.3) { g.lineTo(x + (rnd() - 0.5) * 22, y + rnd() * 16); g.moveTo(x, y); }
      }
      g.stroke();
    }
  }, true);
  const heartTex = canvasTex(128, (g, s) => {
    const h = s / 2;
    g.fillStyle = '#000'; g.fillRect(0, 0, s, s);
    const grd = g.createRadialGradient(h, h, 4, h, h, h);
    grd.addColorStop(0, '#fff1c0'); grd.addColorStop(0.25, '#ff9a30'); grd.addColorStop(0.8, '#a82a06'); grd.addColorStop(1, '#3a0c02');
    g.fillStyle = grd; g.beginPath(); g.arc(h, h, h - 1, 0, TAU); g.fill();
    g.strokeStyle = 'rgba(30,8,2,0.8)'; g.lineWidth = 3;           // millstone furrows
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * TAU;
      g.beginPath(); g.moveTo(h + Math.cos(a) * 10, h + Math.sin(a) * 10);
      g.lineTo(h + Math.cos(a + 0.35) * (h - 4), h + Math.sin(a + 0.35) * (h - 4)); g.stroke();
    }
    g.fillStyle = '#120402'; g.beginPath(); g.arc(h, h, 7, 0, TAU); g.fill();
  }, true);

  const glowTex = canvasTex(128, (g, s) => {
    const h = s / 2;
    g.fillStyle = '#000'; g.fillRect(0, 0, s, s);
    const grd = g.createRadialGradient(h, h, 0, h, h, h);
    grd.addColorStop(0, '#ffffff'); grd.addColorStop(0.12, '#fff0b0'); grd.addColorStop(0.3, '#ff9a2a');
    grd.addColorStop(0.6, '#7a2406'); grd.addColorStop(1, '#000000');
    g.fillStyle = grd; g.fillRect(0, 0, s, s);
    g.globalCompositeOperation = 'lighter';                        // four-point star so it reads as a target, not a blob
    g.strokeStyle = 'rgba(255,220,150,0.55)'; g.lineWidth = 2;
    g.beginPath(); g.moveTo(h, 6); g.lineTo(h, s - 6); g.moveTo(6, h); g.lineTo(s - 6, h); g.stroke();
  }, true);
  glowTex.wrapS = glowTex.wrapT = THREE.ClampToEdgeWrapping;
  const matGlow = new THREE.SpriteMaterial({ map: glowTex, color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
  // --- materials (all created here so nothing compiles mid-fight)
  const matMasonry = new THREE.MeshStandardMaterial({ map: masonry, roughness: 0.93, metalness: 0, emissive: 0xff6a1a, emissiveMap: cracks, emissiveIntensity: 0 });
  const matRough = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.02, flatShading: true, side: THREE.DoubleSide });
  const matSeam = new THREE.MeshBasicMaterial({ map: cracks, color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
  const matHeart = new THREE.MeshBasicMaterial({ map: heartTex, color: 0xffffff, fog: false });
  const matEye = new THREE.MeshBasicMaterial({ color: 0xffa030, fog: false, side: THREE.DoubleSide });

  // --- torso: the masonry tower drum (lathed, slightly battered and bulged)
  const prof = [[2.5, 0], [2.62, 0.25], [2.5, 1.2], [2.36, 2.6], [2.22, 4.0], [2.08, 5.4], [2.02, 5.9], [2.24, 6.02], [2.24, 6.3], [0.01, 6.3]];
  const drum = new THREE.LatheGeometry(prof.map((p) => new THREE.Vector2(p[0], p[1])), 20);
  {
    const p = drum.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      const a = Math.atan2(x, z);
      const k = 1 + 0.035 * noise2(Math.cos(a) * 2.2 + y * 0.7, Math.sin(a) * 2.2 - y * 0.4);
      p.setXYZ(i, x * k, y, z * k);
    }
    drum.computeVertexNormals();
    const uv = drum.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 3, uv.getY(i) * 2);
  }
  // --- torso trim: door maw, iron hoops, shoulder yoke, pelvis rubble
  const trim = [];
  const arch = new THREE.Shape();
  arch.moveTo(-0.75, 0); arch.lineTo(-0.75, 1.3); arch.absarc(0, 1.3, 0.75, Math.PI, 0, true); arch.lineTo(0.75, 0); arch.lineTo(-0.75, 0);
  trim.push(bake(new THREE.ExtrudeGeometry(arch, { depth: 0.5, bevelEnabled: false, curveSegments: 6 }), 0x0b0706, M(0, 3.15, 1.92, -0.035), 0.05, rnd));
  for (let i = 0; i < 7; i++) {                                    // jagged lintel stones = teeth of the maw
    const a = (i / 6) * Math.PI;
    trim.push(bake(new THREE.ConeGeometry(0.2, 0.55, 4), C_STONE, M(Math.cos(a) * 0.86, 4.45 + Math.sin(a) * 0.86, 2.36, 0, 0, a + Math.PI / 2), 0.15, rnd));
  }
  for (const y of [1.0, 2.9, 5.2]) {
    const r = 2.6 - y * 0.085;
    const hoop = new THREE.TorusGeometry(r, 0.09, 4, 20); hoop.rotateX(Math.PI / 2);
    trim.push(bake(hoop, C_IRON, M(0, y, 0), 0.1, rnd));
  }
  trim.push(bake(new THREE.BoxGeometry(6.2, 0.6, 0.7), C_TIMBER, M(0, 5.3, 0.1, 0, 0, 0.02), 0.15, rnd));     // shoulder yoke beam
  for (let i = 0; i < 9; i++) {                                    // foundation rubble girdle
    const a = (i / 9) * TAU + rnd() * 0.3;
    trim.push(bake(rough(new THREE.IcosahedronGeometry(0.75 + rnd() * 0.45, 1), 0.2, 1.7), i % 3 ? C_STONE : C_STONE_D,
      M(Math.sin(a) * 2.35, -0.15 + rnd() * 0.5, Math.cos(a) * 2.2, rnd() * 3, rnd() * 3, 0, 1, 0.8, 1), 0.14, rnd));
  }
  const trimGeo = merge(trim);

  // --- head: conical timber cap with a ragged board rim
  const head = [];
  head.push(bake(rough(new THREE.ConeGeometry(2.45, 3.1, 12, 3), 0.12, 1.3), C_TIMBER_D, M(0, 1.55, 0), 0.2, rnd));
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * TAU;
    head.push(bake(new THREE.BoxGeometry(0.95, 0.12, 0.6 + rnd() * 0.5), C_TIMBER, M(Math.sin(a) * 2.45, 0.05 - rnd() * 0.15, Math.cos(a) * 2.45, 0.35, a, 0), 0.2, rnd));
  }
  head.push(bake(new THREE.CylinderGeometry(0.16, 0.2, 2.2, 5), C_TIMBER, M(0, 1.2, 2.0, Math.PI / 2 - 0.2, 0, 0), 0.1, rnd));   // broken wind-shaft = snout
  const headGeo = merge(head);
  const eyeL = new THREE.PlaneGeometry(0.85, 0.2);
  const eyes = merge([bake(eyeL, 0xffffff, M(0.75, 0.72, 1.92, -0.67, 0.25, 0.3), 0), bake(eyeL, 0xffffff, M(-0.75, 0.72, 1.92, -0.67, -0.25, -0.3), 0)]);

  // --- limbs
  const upper = merge([
    bake(rough(new THREE.CylinderGeometry(0.5, 0.4, UPPER, 7, 3), 0.07, 1.5), C_TIMBER, M(0, -UPPER / 2, 0), 0.15, rnd),
    bake(rough(new THREE.IcosahedronGeometry(1.0, 1), 0.2, 1.6), C_STONE, M(0, 0, 0), 0.12, rnd),
    bake(new THREE.TorusGeometry(0.5, 0.09, 4, 8).rotateX(Math.PI / 2), C_IRON, M(0, -1.6, 0), 0.1, rnd),
    bake(new THREE.TorusGeometry(0.46, 0.09, 4, 8).rotateX(Math.PI / 2), C_IRON, M(0, -3.2, 0), 0.1, rnd),
    bake(rough(new THREE.IcosahedronGeometry(0.72, 1), 0.15, 1.8), C_STONE_D, M(0, -UPPER, 0), 0.12, rnd),
  ]);
  const fore = sailGeo(FORE, 2.0, true, 77);
  const wing = sailGeo(6.6, 2.1, false, 91);
  const thigh = merge([
    bake(rough(new THREE.CylinderGeometry(0.98, 1.12, THIGH, 9, 3), 0.16, 1.2), C_STONE, M(0, -THIGH / 2, 0), 0.16, rnd),
    bake(new THREE.BoxGeometry(0.26, THIGH * 1.02, 0.26), C_TIMBER, M(0.95, -THIGH / 2, 0.45, 0, 0, 0.1), 0.15, rnd),
    bake(new THREE.BoxGeometry(0.26, THIGH * 1.02, 0.26), C_TIMBER, M(-0.95, -THIGH / 2, 0.45, 0, 0, -0.1), 0.15, rnd),
    bake(new THREE.BoxGeometry(2.3, 0.22, 0.24), C_TIMBER_D, M(0, -THIGH * 0.5, 1.0, 0, 0, 0.3), 0.15, rnd),
    bake(rough(new THREE.IcosahedronGeometry(1.25, 1), 0.22, 1.4), C_STONE_D, M(0, -THIGH, 0.15), 0.14, rnd),   // knee boulder
  ]);
  const shin = merge([
    bake(rough(new THREE.CylinderGeometry(1.0, 1.2, SHIN, 9, 3), 0.18, 1.1), C_STONE, M(0, -SHIN / 2, 0), 0.16, rnd),
    bake(rough(new THREE.BoxGeometry(2.7, 1.0, 3.7, 3, 2, 3), 0.2, 0.9), C_STONE_D, M(0, -SHIN + 0.5, 0.55), 0.16, rnd),   // broad foot
    bake(rough(new THREE.IcosahedronGeometry(0.8, 1), 0.2, 1.5), C_STONE, M(0.7, -SHIN + 0.75, 1.9), 0.14, rnd),
    bake(rough(new THREE.IcosahedronGeometry(0.7, 1), 0.2, 1.5), C_STONE, M(-0.75, -SHIN + 0.7, 1.8), 0.14, rnd),
    bake(new THREE.BoxGeometry(0.24, SHIN * 0.9, 0.24), C_TIMBER, M(0, -SHIN * 0.5, -1.05, 0.08, 0, 0), 0.15, rnd),
  ]);
  const seam = new THREE.CylinderGeometry(1.24, 1.3, 0.95, 12, 1, true);
  const heart = new THREE.CylinderGeometry(1.05, 1.05, 0.4, 18).rotateX(Math.PI / 2);
  const heartRim = bake(new THREE.TorusGeometry(1.1, 0.16, 5, 18), C_IRON, null, 0.1, rnd);
  const rubble = bake(rough(new THREE.IcosahedronGeometry(3.4, 2), 0.7, 0.55), C_STONE, M(0, 0, 0, 0, 0, 0, 1.25, 0.34, 1.1), 0.2, rnd);
  return { matMasonry, matRough, matSeam, matHeart, matEye, matGlow, drum, trimGeo, headGeo, eyes, upper, fore, wing, thigh, shin, seam, heart, heartRim, rubble };
}

function mesh(geo, mat, parent, shadow = true) {
  const m = new THREE.Mesh(geo, mat);
  m.castShadow = shadow; m.receiveShadow = false;
  if (parent) parent.add(m);
  return m;
}
function pivot(parent, x, y, z) {
  const o = new THREE.Object3D();
  o.position.set(x, y, z);
  parent.add(o);
  return o;
}

// ---------------------------------------------------------------- built-in fallbacks (no windmill.js)
function buildFallbackMill() {
  const group = new THREE.Group();
  const k = 1.3;
  const tower = mesh(A.drum, A.matMasonry, group); tower.scale.setScalar(k);
  const cap = mesh(A.headGeo, A.matRough, group); cap.position.y = 6.3 * k; cap.scale.setScalar(k * 0.98);
  const hub = pivot(group, 0, 6.9 * k, 2.9 * k);
  const sails = [];
  for (let i = 0; i < 4; i++) {
    const s = mesh(A.wing, A.matRough, hub);
    s.rotation.z = i * Math.PI / 2;
    sails.push(s);
  }
  return { group, hub, sails, tower, cap, height: 12.5, update(dt, o) { hub.rotation.z += (o && o.sailSpeed || 0) * dt; }, dispose() {} };
}
function buildFallbackRuin() {
  const group = new THREE.Group();
  const stump = mesh(A.drum, A.matMasonry, group); stump.scale.set(1.3, 0.42, 1.3); stump.rotation.z = 0.07;
  const mound = mesh(A.rubble, A.matRough, group); mound.position.set(0.6, 0.5, 1.5);
  const sail = mesh(A.wing, A.matRough, group); sail.position.set(-3.5, 0.5, 3.4); sail.rotation.set(Math.PI / 2 - 0.1, 0, 2.1);
  const cap = mesh(A.headGeo, A.matRough, group); cap.position.set(3.6, 0.4, -1.5); cap.rotation.set(0.3, 1, 1.25);
  return { group, update() {}, dispose() {} };
}

// ---------------------------------------------------------------- the rig
function buildRig(g) {
  const mats = g.mats = {
    masonry: A.matMasonry.clone(), heart: A.matHeart.clone(), eye: A.matEye.clone(),
    seamL: A.matSeam.clone(), seamR: A.matSeam.clone(),
  };
  const root = g.root = new THREE.Group();
  const tilt = g.tilt = pivot(root, 0, 0, 0);
  const body = g.body = pivot(tilt, 0, 0, 0);
  const pelvis = g.pelvis = pivot(body, 0, THIGH + SHIN, 0);
  const torso = g.torso = pivot(pelvis, 0, -0.5, 0);
  mesh(A.drum, mats.masonry, torso);
  mesh(A.trimGeo, A.matRough, torso);
  const heart = g.heart = mesh(A.heart, mats.heart, torso, false); heart.position.set(0, 1.55, 2.42); heart.rotation.x = -0.04;
  mesh(A.heartRim, A.matRough, heart, false);
  const head = g.head = pivot(torso, 0, 6.05, 0.45);
  mesh(A.headGeo, A.matRough, head);
  mesh(A.eyes, mats.eye, head, false);
  g.arm = []; g.elbow = []; g.hand = []; g.leg = []; g.knee = []; g.foot = []; g.ankle = []; g.seamMesh = [];
  for (let i = 0; i < 2; i++) {
    const sd = i === 0 ? 1 : -1;                                   // 0 = left (+X), 1 = right (-X)
    const sh = pivot(torso, sd * 3.0, 5.3, 0.15);
    mesh(A.upper, A.matRough, sh);
    const el = pivot(sh, 0, -UPPER, 0);
    const f = mesh(A.fore, A.matRough, el); f.scale.x = sd;        // lattice hangs to the outside
    g.arm.push(sh); g.elbow.push(el); g.hand.push(pivot(el, 0, -FORE - 0.6, 0));
    const hip = pivot(pelvis, sd * HIP_X, 0, 0);
    mesh(A.thigh, A.matRough, hip);
    const kn = pivot(hip, 0, -THIGH, 0);
    mesh(A.shin, A.matRough, kn);
    const ank = pivot(kn, 0, -SHIN + 1.7 / g.s, 0);
    const sm = mesh(A.seam, i === 0 ? mats.seamL : mats.seamR, ank, false);
    sm.rotation.y = i * 2.1;
    g.leg.push(hip); g.knee.push(kn); g.foot.push(pivot(kn, 0, -SHIN, 0.4)); g.ankle.push(ank); g.seamMesh.push(sm);
  }
  g.wings = [];
  for (let i = 0; i < 2; i++) {
    const sd = i === 0 ? 1 : -1;
    const w = pivot(torso, sd * 0.9, 4.6, -2.0);
    const m = mesh(A.wing, A.matRough, w); m.rotation.z = Math.PI; m.scale.x = sd;   // points up from the pivot
    g.wings.push(w);
  }
  root.visible = false;
  root.traverse((o) => { o.frustumCulled = false; });
  G.scene.add(root);
  // weak-point beacons: world-space glows that sit exactly on the hit spheres (ankleL, ankleR, heart)
  g.beacon = [];
  for (let i = 0; i < 3; i++) {
    const m = mats['glow' + i] = A.matGlow.clone();
    m.color.setRGB(0, 0, 0);
    const sp = new THREE.Sprite(m);
    sp.visible = false; sp.frustumCulled = false; sp.renderOrder = 5;
    G.scene.add(sp);
    g.beacon.push(sp);
  }
}

function restPose() {
  T.py = 0; T.px = 0; T.tp = 0.14; T.ty = 0; T.tr = 0; T.hd = 0.38;
  T.axL = -0.15; T.azL = 0.3; T.aeL = -0.4; T.axR = -0.15; T.azR = -0.3; T.aeR = -0.4;
  T.hxL = 0; T.knL = 0.06; T.hxR = 0; T.knR = 0.06; T.wing = 0;
}
function crouch(hx, kn) { T.hxL = T.hxR = hx; T.knL = T.knR = kn; }
function setArm(i, ax, az, ae) {
  if (i === 0) { T.axL = ax; T.azL = az; T.aeL = ae; } else { T.axR = ax; T.azR = -az; T.aeR = ae; }
}
function kneelPose() {
  T.py = 0.95; T.px = 0; T.tp = 0.75; T.ty = 0; T.tr = 0; T.hd = -0.1;
  T.axL = T.axR = -1.05; T.azL = 0.45; T.azR = -0.45; T.aeL = T.aeR = -0.85;
  crouch(-1.25, 2.6); T.wing = 0.5;
}

/** Ease the live pose toward T and write it into the joints. */
function applyPose(g, lam, dt) {
  const p = g.pose;
  const k = 1 - Math.exp(-lam * dt);
  for (let i = 0; i < POSE_KEYS.length; i++) { const key = POSE_KEYS[i]; p[key] += (T[key] - p[key]) * k; }
  const fl = g.flinch;
  // the pelvis rides on whichever leg is longer (the stance leg) so feet stay planted
  const eL = THIGH * Math.cos(p.hxL) + SHIN * Math.cos(p.hxL + p.knL);
  const eR = THIGH * Math.cos(p.hxR) + SHIN * Math.cos(p.hxR + p.knR);
  g.pelvis.position.set(p.px, Math.max(eL, eR, 1.2) + p.py, -fl * 0.25);
  g.pelvis.rotation.z = p.tr * 0.5;
  g.torso.rotation.set(p.tp - fl * 0.16, p.ty, p.tr + fl * 0.05 * g.flinchSide);
  g.head.rotation.set(p.hd + fl * 0.2, p.ty * 0.5, 0);
  g.arm[0].rotation.set(p.axL, 0, p.azL); g.elbow[0].rotation.x = p.aeL;
  g.arm[1].rotation.set(p.axR, 0, p.azR); g.elbow[1].rotation.x = p.aeR;
  g.leg[0].rotation.x = p.hxL; g.knee[0].rotation.x = p.knL;
  g.leg[1].rotation.x = p.hxR; g.knee[1].rotation.x = p.knR;
  const flex = Math.sin(G.time * 1.3 + g.seed) * 0.05 + p.wing;
  g.wings[0].rotation.set(-0.55 - flex * 0.5 + p.tp * 0.4, 0, -0.62 - flex);
  g.wings[1].rotation.set(-0.55 - flex * 0.5 + p.tp * 0.4, 0, 0.62 + flex);
}

function worldPos(obj, out) { return out.setFromMatrixPosition(obj.matrixWorld); }
function groundY(x, z) { return G.world.heightAt(x, z); }
function burst(kind, pos, count, scale = 1, speed = 4) {
  _burst.count = Math.max(4, Math.round(count * (0.5 + 0.5 * G.quality.density)));
  _burst.scale = scale; _burst.speed = speed;
  G.fx.burst(kind, pos, _burst);
}

// ---------------------------------------------------------------- spawn
function spawnGiant(opts = {}) {
  let alive = 0;
  for (const o of giants) if (o.enemy.alive) alive++;
  if (alive >= MAX_ALIVE) {
    if (!warned) { warned = true; console.warn('[giants] spawn refused: 3 giants already alive'); }
    return null;
  }
  const tier = clamp(Math.round(opts.tier || 0), 0, 3);
  const site = opts.site || null;
  const pos = new THREE.Vector3();
  if (site && site.pos) pos.copy(site.pos);
  else if (opts.pos) pos.set(opts.pos.x, 0, opts.pos.z);
  else pos.set(G.player.pos.x + Math.sin(G.player.yaw) * 120, 0, G.player.pos.z + Math.cos(G.player.yaw) * 120);
  pos.y = groundY(pos.x, pos.z);
  const s = (15 + tier * 1.34) / 15;
  const ankleHp = 60 + 25 * tier;
  const g = {
    tier, s, site, seed: giants.length * 2.3 + tier, phase: 'dormant', t: 0,
    yaw: Math.atan2(G.player.pos.x - pos.x, G.player.pos.z - pos.z),
    walk: Math.PI / 2, stepIdx: 0, speed: 0, moveSpeed: 2.6 + (4.2 - 2.6) * tier / 3,
    action: 'none', actT: 0, actArm: 0, aim: 0, aimBend: 0, swingDone: false, cooldown: 1.6, armToggle: 0, impactDone: false, shockT: 0, linger: 0,
    ankleHp, ankle: null, ankleLeft: [ankleHp, ankleHp], ankleCum: 0, staggerT: 0, staggerDur: tier >= 3 ? 6.5 : tier >= 1 ? 9 : 11,   // long enough to wheel the horse round on a phone slamDone: false,
    flinch: 0, flinchSide: 1, hits: 0, dustT: 1, glow: 0, peakDone: false, crashDone: false,
    mill: null, millOwned: false, millBase: new THREE.Vector3(), ruin: null, disposed: false, obstacle: null,
    pose: {},
  };
  for (const k of POSE_KEYS) g.pose[k] = 0;
  buildRig(g);

  // dormant visual: the mill on the hill IS the giant
  if (site) {
    site.claimed = true;
    if (site.mill && site.mill.group) g.mill = site.mill;
  }
  if (!g.mill) {
    let m = null;
    try { m = G.factories.windmill ? G.factories.windmill({ seed: 100 + giants.length }) : null; } catch (err) { m = null; }
    if (!m || !m.group) m = buildFallbackMill();
    m.group.position.copy(pos);
    m.group.rotation.y = g.yaw;
    G.scene.add(m.group);
    g.mill = m; g.millOwned = true;
  }
  g.millBase.copy(g.mill.group.position);

  const mkWeak = (id, radius, mult) => ({ id, pos: new THREE.Vector3().copy(pos), radius, mult, active: false });
  const mkHaz = (id, radius, damage, knock, kind) => ({ id, a: new THREE.Vector3().copy(pos), b: new THREE.Vector3().copy(pos), radius, damage, knock, active: false, kind });
  const enemy = g.enemy = {
    type: 'giant', name: opts.name || NAMES[tier], isBoss: false, tier,
    alive: true, hp: 300 + 140 * tier, maxHp: 300 + 140 * tier,
    pos, radius: 3.2 * s, height: 15 * s, madness: 0, staggered: false, state: 'dormant',
    vel: new THREE.Vector3(),
    weakPoints: [mkWeak('ankleL', 1.35, 1), mkWeak('ankleR', 1.35, 1), mkWeak('heart', 1.6, 3)],
    hazards: [mkHaz('sweep', 1.3, 26 + 4 * tier, 9, 'swing'), mkHaz('slam', 1.9, 34 + 5 * tier, 11, 'slam'),
      mkHaz('shock', 6, 14, 6, 'slam'), mkHaz('stomp', 2.7, 22, 8, 'stomp')],
    wake() { if (g.phase === 'dormant') beginAwaken(g); },
    takeHit(hit) { return takeHit(g, hit || {}); },
    dispose() { disposeGiant(g); },
  };
  giants.push(g);
  G.addEnemy(enemy);
  if (opts.awake) beginAwaken(g);
  return enemy;
}

function beginAwaken(g) {
  g.phase = 'awakening'; g.t = 0; g.peakDone = false;
  g.enemy.state = 'awakening'; g.enemy.isBoss = true;
  g.yaw = Math.atan2(G.player.pos.x - g.enemy.pos.x, G.player.pos.z - g.enemy.pos.z);
  kneelPose();
  for (const k of POSE_KEYS) g.pose[k] = T[k];
  G.events.emit('giant:transform', { enemy: g.enemy, pos: g.enemy.pos });
  G.audio.play('transform', { pos: g.enemy.pos });
  G.fx.shake(0.25, 1.2);
}

// ---------------------------------------------------------------- damage
function takeHit(g, hit) {
  const e = g.enemy;
  if (!e.alive || (g.phase !== 'fight' && g.phase !== 'stagger')) return { damage: 0, killed: false, shatter: false };
  const wp = hit.weakPoint || null;
  const dmgIn = Math.max(0, hit.damage || 0);
  const speed = hit.speed === undefined ? 10 : hit.speed;
  const point = hit.point || (wp ? wp.pos : e.pos);
  g.hits++;
  let dealt = 0;
  if (wp && wp.id === 'heart' && wp.active) {
    dealt = dmgIn;
    burst('embers', point, 40, 1.4, 7);
  } else if (wp && (wp.id === 'ankleL' || wp.id === 'ankleR') && wp.active) {
    const i = wp.id === 'ankleL' ? 0 : 1;
    dealt = dmgIn * 0.4;
    g.ankleLeft[i] -= dmgIn; g.ankleCum += dmgIn;
    g.flinchSide = i === 0 ? 1 : -1;
    if (g.ankleLeft[i] <= 0) {                                      // the seam gives way and goes dark
      wp.active = false;
      burst('stone', wp.pos, 46, 1.5, 8);
      burst('dust', wp.pos, 30, 2, 3);
      G.fx.shake(0.4, 0.35);
    }
    if ((g.ankleLeft[0] <= 0 && g.ankleLeft[1] <= 0) || g.ankleCum >= 1.6 * g.ankleHp) beginStagger(g);
  } else {
    dealt = dmgIn * 0.15;                                           // glancing blow on bare masonry
  }
  e.hp -= dealt;
  g.flinch = 1;
  burst('stone', point, 16 + Math.min(30, dmgIn * 0.4), 1, 6);
  burst('embers', point, 10, 1, 5);
  const jam = speed < 7;
  const snap = (!wp || wp.id !== 'heart') && dmgIn > 45 && hash1(g.hits * 13 + g.tier * 7 + 3) < 0.3;
  let killed = false;
  if (e.hp <= 0) { killed = true; beginDeath(g); }
  return { damage: dealt, killed, shatter: jam || snap };
}

function beginStagger(g) {
  if (g.phase !== 'fight') return;
  const e = g.enemy;
  g.phase = 'stagger'; g.staggerT = 0; g.slamDone = false; g.action = 'none';
  e.state = 'stagger'; e.staggered = true;
  e.vel.set(0, 0, 0);                                               // kneeling: no stale walk velocity in combat's closing speed
  e.weakPoints[0].active = false; e.weakPoints[1].active = false;
  for (let i = 0; i < e.hazards.length; i++) e.hazards[i].active = false;
  G.audio.play('giantRoar', { pos: e.pos, pitch: 0.8, volume: 0.8 });
  G.fx.shake(0.5, 0.6);
}

function beginDeath(g) {
  const e = g.enemy;
  g.phase = 'dying'; g.t = 0; g.crashDone = false;
  e.state = 'dying'; e.staggered = false;
  for (let i = 0; i < e.weakPoints.length; i++) e.weakPoints[i].active = false;
  for (let i = 0; i < e.hazards.length; i++) e.hazards[i].active = false;
  G.killEnemy(e);
  G.audio.play('giantFall', { pos: e.pos });
  G.fx.hitstop(0.12);
  G.fx.shake(0.6, 1.2);
  // build the ruin now (hidden) so the crash frame stays smooth
  let r = null;
  try { r = G.factories.windmill ? G.factories.windmill({ ruined: true, seed: 300 + giants.indexOf(g) }) : null; } catch (err) { r = null; }
  if (!r || !r.group) r = buildFallbackRuin();
  r.group.visible = false;
  G.scene.add(r.group);
  g.ruin = r;
}

function disposeGiant(g) {
  if (g.disposed) return;
  g.disposed = true;
  g.enemy.alive = false;
  if (g.root.parent) g.root.parent.remove(g.root);
  for (let i = 0; i < g.beacon.length; i++) if (g.beacon[i].parent) g.beacon[i].parent.remove(g.beacon[i]);
  for (const k in g.mats) g.mats[k].dispose();
  if (g.ruin) {
    if (g.ruin.group.parent) g.ruin.group.parent.remove(g.ruin.group);
    try { g.ruin.dispose && g.ruin.dispose(); } catch (err) { /* owner already cleaned up */ }
  }
  if (g.mill) {
    if (g.millOwned) {
      if (g.mill.group.parent) g.mill.group.parent.remove(g.mill.group);
      try { g.mill.dispose && g.mill.dispose(); } catch (err) { /* ignore */ }
    } else {                                                        // hand the site mill back as we found it
      g.mill.group.position.copy(g.millBase);
      g.mill.group.visible = true;
    }
  }
  if (g.site) { g.site.claimed = false; g.site.ruined = false; }
  if (g.obstacle) {
    const i = G.world.obstacles.indexOf(g.obstacle);
    if (i >= 0) G.world.obstacles.splice(i, 1);
    g.obstacle = null;
  }
}

// ---------------------------------------------------------------- per-state updates
function updateDormant(g, dt, playing) {
  if (!playing) return;
  const p = G.player.pos, e = g.enemy;
  const dx = p.x - e.pos.x, dz = p.z - e.pos.z;
  const wake = g.tier === 0 ? 95 : 115;
  if (dx * dx + dz * dz < wake * wake) beginAwaken(g);
}

function updateAwaken(g, dt) {
  const e = g.enemy;
  g.t += dt;
  const t = g.t, u = clamp01(t / AWAKEN_T);
  e.madness = smoothstep(0, 0.85, u);
  g.glow = smoothstep(0.1, 0.7, u) * 1.6;
  // the mill shudders harder and harder
  const mg = g.mill.group;
  if (!g.peakDone) {
    const amp = 0.02 + 0.3 * u * u;
    mg.position.set(g.millBase.x + noise2(t * 17, 1.3) * amp, g.millBase.y + Math.abs(noise2(t * 13, 7.7)) * amp * 0.5, g.millBase.z + noise2(t * 15, 4.1) * amp);
    g.dustT -= dt;
    if (g.dustT <= 0) {
      g.dustT = 0.22;
      const a = hash1(Math.floor(t * 31) + 5) * TAU;
      _v1.set(e.pos.x + Math.sin(a) * 3.4, e.pos.y + 0.4, e.pos.z + Math.cos(a) * 3.4);
      burst(u > 0.3 ? 'stone' : 'dust', _v1, 14 + 30 * u, 1 + u, 3 + 5 * u);
      _v1.y += 3 + hash1(Math.floor(t * 17)) * 6;
      burst('embers', _v1, 8 * u, 1, 4);
    }
  }
  if (t >= 1.5) {
    // the giant unfolds out of the tower: overshoot, then settle
    const k = easeOutBack((t - 1.5) / 1.8);
    g.root.visible = true;
    g.body.scale.setScalar(g.s * (0.3 + 0.7 * k));
    g.body.position.y = -(1 - clamp01(k)) * 3;
    const stand = smoothstep(2.1, 3.3, t);
    kneelPose();
    if (stand > 0) {
      const py = T.py, tp = T.tp, hx = T.hxL, kn = T.knL;
      restPose();
      T.py = lerp(py, 0, stand); T.tp = lerp(tp, -0.12, stand);
      crouch(lerp(hx, 0, stand), lerp(kn, 0.06, stand));
      setArm(0, lerp(-1.05, -0.5, stand), 0.45 + stand * 0.75, -0.6);     // arms flung wide in the roar
      setArm(1, lerp(-1.05, -0.5, stand), 0.45 + stand * 0.75, -0.6);
      T.hd = -0.25 * stand; T.wing = 0.5 - stand * 0.9;
    }
    applyPose(g, 3.2, dt);
  }
  if (!g.peakDone && t >= AWAKEN_PEAK) {
    g.peakDone = true;
    mg.visible = false;
    mg.position.copy(g.millBase);
    _v1.copy(e.pos); _v1.y += 1;
    burst('dust', _v1, 90, 4, 9);
    burst('stone', _v1, 60, 1.6, 12);
    _v1.y += 6; burst('dust', _v1, 60, 4, 7);
    G.fx.shockwave(e.pos, 14);
    G.fx.shake(0.9, 1.1);
    G.fx.impact(0.6);
    G.audio.play('giantRoar', { pos: e.pos });
  }
  if (t >= AWAKEN_T) {
    g.phase = 'fight'; e.state = 'fight'; e.madness = 1; g.glow = 1;
    g.body.scale.setScalar(g.s); g.body.position.y = 0;
    e.weakPoints[0].active = true; e.weakPoints[1].active = true;
    g.cooldown = 1.4; g.action = 'none';
  }
}

function footfall(g, i, strength) {
  worldPos(g.foot[i], _v1);
  _v1.y = groundY(_v1.x, _v1.z) + 0.15;
  _evStep.pos.copy(_v1); _evStep.strength = strength;
  G.events.emit('giant:step', _evStep);
  burst('dust', _v1, 30, 2.2, 3.5);
  G.audio.play('giantStep', { pos: _v1, volume: strength });
  const d = _v1.distanceTo(G.player.pos);
  G.fx.shake(clamp01(0.55 * strength * (1 - d / 70)), 0.35);
}

function startAction(g, kind, arm) {
  g.action = kind; g.actT = 0; g.actArm = arm; g.impactDone = false; g.swingDone = false;
}

function updateFight(g, dt, playing) {
  const e = g.enemy, pl = G.player, tier = g.tier;
  const dx = pl.pos.x - e.pos.x, dz = pl.pos.z - e.pos.z;
  const dist = Math.hypot(dx, dz);
  // lead the rider a little
  const lead = 0.55;
  const px = dx + Math.sin(pl.yaw) * pl.speed * lead, pz = dz + Math.cos(pl.yaw) * pl.speed * lead;
  const pdist = Math.hypot(px, pz);
  const rel = angleDiff(g.yaw, Math.atan2(px, pz));               // + = player to the giant's left
  const wind = lerp(0.95, 0.65, tier / 3);
  const hz = e.hazards;
  let lam = 5;
  restPose();
  e.vel.set(0, 0, 0);

  if (!playing) { applyPose(g, 3, dt); return; }
  if (g.shockT > 0) { g.shockT -= dt; if (g.shockT <= 0) hz[2].active = false; }

  if (g.action === 'none') {
    // ---- stride toward the rider: slow to turn, heavy to start and stop
    const turnRate = 0.36 + 0.045 * tier;
    g.yaw = wrapAngle(g.yaw + clamp(angleDiff(g.yaw, Math.atan2(dx, dz)), -turnRate * dt, turnRate * dt));
    const want = dist > 7.5 * g.s && Math.abs(rel) < 1.9 ? g.moveSpeed : dist > 5 ? g.moveSpeed * 0.35 : 0;
    g.speed = damp(g.speed, want, 1.1, dt);
    const stride = 8.6 * g.s;
    g.walk += (g.speed / stride) * TAU * dt;
    const ph = g.walk, sn = Math.sin(ph), cs = Math.cos(ph);
    // speed surges as the weight rolls over each planted foot
    const v = g.speed * (0.6 + 0.4 * Math.abs(cs));
    const fx = Math.sin(g.yaw), fz = Math.cos(g.yaw);
    e.pos.x += fx * v * dt; e.pos.z += fz * v * dt;
    e.pos.y = damp(e.pos.y, groundY(e.pos.x, e.pos.z), 4, dt);
    e.vel.set(fx * v, 0, fz * v);
    const amt = clamp01(g.speed / g.moveSpeed);
    T.hxL = -sn * 0.44 * amt; T.knL = 0.06 + Math.max(0, cs) * 0.85 * amt;
    T.hxR = sn * 0.44 * amt; T.knR = 0.06 + Math.max(0, -cs) * 0.85 * amt;
    T.px = -cs * 0.4 * amt; T.tr = cs * 0.07 * amt; T.ty = sn * 0.16 * amt + clamp(rel, -0.35, 0.35) * 0.5;
    T.tp = 0.14 + 0.06 * amt + Math.cos(ph * 2) * 0.03 * amt;
    T.axL = -0.15 + sn * 0.32 * amt; T.axR = -0.15 - sn * 0.32 * amt;
    T.aeL = -0.4 - Math.max(0, -sn) * 0.25 * amt; T.aeR = -0.4 - Math.max(0, sn) * 0.25 * amt;
    T.wing = Math.cos(ph * 2 + 0.6) * 0.06 * amt;
    // a foot plants each time the phase passes pi/2 (left) or 3pi/2 (right)
    const idx = Math.floor((ph - Math.PI / 2) / Math.PI);
    if (idx !== g.stepIdx) {
      g.stepIdx = idx;
      if (amt > 0.15) footfall(g, ((idx % 2) + 2) % 2, 0.6 + 0.4 * amt);
    }
    // ---- choose an attack
    g.cooldown -= dt;
    let nearFoot = -1;
    for (let i = 0; i < 2; i++) {
      worldPos(g.foot[i], _v1);
      if (Math.hypot(pl.pos.x - _v1.x, pl.pos.z - _v1.z) < 5) nearFoot = i;
    }
    g.linger = nearFoot >= 0 ? g.linger + dt : Math.max(0, g.linger - dt * 2);
    if (g.cooldown <= 0) {
      if (nearFoot >= 0 && g.linger > 0.7) startAction(g, 'stomp', nearFoot);
      else if (pdist > 6 && pdist < Math.max(13, 9.5 * g.s) && Math.abs(rel) < 1.31 && (Math.abs(rel) > 0.75 || !(g.armToggle & 1))) {
        // scythe with the arm on the far side so the sail crosses the rider's path
        startAction(g, 'sweep', rel > 0 ? 1 : 0);
      } else if (pdist < 13 * g.s && Math.abs(rel) < 0.95) startAction(g, 'slam', rel > 0 ? 0 : 1);
      if (g.action !== 'none') {
        g.armToggle++;
        g.aim = clamp(rel, -0.85, 0.85);
        g.aimBend = lerp(0.95, -0.05, clamp01((pdist / g.s - 6) / 4.5));   // bend the elbow to hammer closer targets
      }
    }
  } else {
    // ---- attack timeline: wind-up (telegraph) -> strike -> recover
    g.speed = damp(g.speed, 0, 3, dt);
    g.actT += dt;
    const a = g.actArm, sd = a === 0 ? 1 : -1, t = g.actT;
    const strike = g.action === 'sweep' ? 0.5 : g.action === 'slam' ? 0.3 : 0.24;
    const recover = 1.15;
    if (g.action === 'sweep') {
      crouch(-0.62, 1.24); T.tp = 0.5; T.hd = 0.1;
      if (t < wind) {                                               // twist away, arm cocked wide and back
        T.ty = sd * 0.95; setArm(a, 0.25, 1.15, -0.25); setArm(1 - a, -0.6, 0.5, -0.9); lam = 3.6; T.wing = 0.35;
      } else if (t < wind + strike) {                               // whip the torso through the front arc
        const k = easeInOutCubic((t - wind) / strike);
        T.ty = sd * lerp(0.95, -1.05, k); setArm(a, -0.95, 0.72, -0.12); setArm(1 - a, 0.2, 0.4, -0.6); lam = 15; T.wing = -0.3;
        T.tp = 0.62;
        hz[0].active = k > 0.08 && k < 0.95;
      } else {                                                      // follow-through, then haul back upright
        hz[0].active = false;
        const k = (t - wind - strike) / recover;
        T.ty = sd * lerp(-1.15, 0, smoothstep(0.25, 1, k)); setArm(a, -0.9, 0.5, -0.5); lam = 2.6;
        if (k > 0.4) { restPose(); T.ty = sd * -0.3 * (1 - k); }
      }
    } else if (g.action === 'slam') {
      if (t < wind * 0.7) {                                         // lead the rider: track where a straight line puts him at impact, then commit
        const tl = wind - t + strike, reach = 13 * g.s;
        let lx = dx + Math.sin(pl.yaw) * pl.speed * tl, lz = dz + Math.cos(pl.yaw) * pl.speed * tl;
        const ld = Math.min(Math.hypot(lx, lz), reach);
        g.aim = clamp(angleDiff(g.yaw, Math.atan2(lx, lz)), -0.85, 0.85);
        g.aimBend = lerp(0.95, -0.05, clamp01((ld / g.s - 6) / 4.5));
      }
      T.ty = g.aim;
      if (t < wind) {                                               // rear back, fist hauled high overhead
        T.tp = -0.22; T.hd = 0.05; setArm(a, -2.95, 0.22, -0.2); setArm(1 - a, 0.3, 0.5, -0.5); lam = 3.4; T.wing = -0.35;
      } else if (t < wind + strike) {                               // hammer down
        crouch(-0.55, 1.1); T.tp = 0.62; setArm(a, -1.18, 0.12, g.aimBend); lam = 17; T.wing = 0.5;
        hz[1].active = true;
      } else {
        crouch(-0.55, 1.1); T.tp = 0.62; setArm(a, -1.18, 0.12, g.aimBend); lam = 6;
        const k = (t - wind - strike) / recover;
        if (k > 0.45) { restPose(); lam = 2.4; }
      }
    } else {                                                        // stomp
      const lift = t < wind;
      if (a === 0) { T.hxL = lift ? -1.05 : -0.2; T.knL = lift ? 1.5 : 0.05; T.px = -0.7; T.tr = -0.1; }
      else { T.hxR = lift ? -1.05 : -0.2; T.knR = lift ? 1.5 : 0.05; T.px = 0.7; T.tr = 0.1; }
      T.tp = lift ? 0.05 : 0.3; lam = lift ? 3.6 : t < wind + strike ? 20 : 3;
      hz[3].active = t >= wind && t < wind + strike + 0.1;
    }
    if (!g.swingDone && t >= wind) {
      g.swingDone = true;
      G.audio.play('giantSwing', { pos: e.pos });
    }
    if (!g.impactDone && t >= wind + strike) {
      g.impactDone = true;
      if (g.action === 'slam') {
        hz[1].active = false;
        worldPos(g.hand[a], _v1);
        _v1.y = groundY(_v1.x, _v1.z);
        _evSlam.pos.copy(_v1); _evSlam.radius = 9;
        G.events.emit('giant:slam', _evSlam);
        G.fx.shockwave(_v1, 9);
        G.audio.play('giantSlam', { pos: _v1 });
        burst('dust', _v1, 70, 3.2, 8); burst('stone', _v1, 34, 1.4, 10);
        G.fx.shake(clamp01(1.1 - _v1.distanceTo(pl.pos) / 45), 0.6);
        hz[2].a.copy(_v1); hz[2].b.copy(_v1); hz[2].a.y += 0.6; hz[2].b.y += 1.4; hz[2].active = true; g.shockT = 0.25;
      } else if (g.action === 'stomp') {
        footfall(g, a, 1.5);
        worldPos(g.foot[a], _v1); _v1.y = groundY(_v1.x, _v1.z);
        G.fx.shockwave(_v1, 6);
        burst('stone', _v1, 24, 1.2, 8);
      }
    }
    if (t >= wind + strike + recover) {
      g.action = 'none'; hz[0].active = false; hz[1].active = false; hz[3].active = false;
      g.cooldown = Math.max(tier === 0 ? 2.4 : 1.3, lerp(4, 2.2, tier / 3) * (tier > 0 ? 0.8 : 1) * (0.85 + 0.3 * hash1(g.armToggle * 5 + 1)));
      g.linger = 0;
    }
  }
  applyPose(g, lam, dt);
}

function updateStagger(g, dt) {
  const e = g.enemy;
  g.staggerT += dt;
  const t = g.staggerT, rise = g.staggerDur;
  if (t < rise) {
    kneelPose();
    T.tp += Math.sin(G.time * 2.1) * 0.03;                          // laboured breathing
    applyPose(g, t < 0.9 ? 4.2 : 2, dt);
    e.radius = damp(e.radius, 1.6, 4, dt);
    if (!g.slamDone && t > 0.62) {                                  // knees and hands hit the ground
      g.slamDone = true;
      worldPos(g.hand[0], _v1); worldPos(g.hand[1], _v2);
      _v3.copy(_v1).add(_v2).multiplyScalar(0.5); _v3.y = groundY(_v3.x, _v3.z);
      _v1.y = groundY(_v1.x, _v1.z); _v2.y = groundY(_v2.x, _v2.z);
      _evSlam.pos.copy(_v3); _evSlam.radius = 9;
      G.events.emit('giant:slam', _evSlam);
      G.fx.shockwave(_v3, 9);
      G.audio.play('giantSlam', { pos: _v3 });
      burst('dust', _v1, 50, 3, 7); burst('dust', _v2, 50, 3, 7); burst('stone', e.pos, 40, 1.4, 8);
      G.fx.shake(0.8, 0.7);
      e.weakPoints[2].active = true;
    }
  } else {
    // heave back up
    e.weakPoints[2].active = false;
    restPose();
    T.tp = 0.3;
    applyPose(g, 1.9, dt);
    e.radius = damp(e.radius, 3.2 * g.s, 2.5, dt);
    if (t > rise + 1.5) {
      g.phase = 'fight'; e.state = 'fight'; e.staggered = false; e.radius = 3.2 * g.s;
      g.ankleCum = 0;
      for (let i = 0; i < 2; i++) { g.ankleLeft[i] = g.ankleHp * 0.6; e.weakPoints[i].active = true; }
      g.cooldown = 1.2; g.action = 'none';
      G.audio.play('giantRoar', { pos: e.pos, volume: 0.7 });
    }
  }
}

function updateDying(g, dt) {
  const e = g.enemy;
  g.t += dt;
  const t = g.t;
  restPose();
  if (t < 1.4) {                                                    // rears back, fissures blaze
    T.tp = -0.42; T.hd = -0.45; setArm(0, -0.4, 1.25, -0.9); setArm(1, -0.4, 1.25, -0.9); T.wing = -0.6;
    T.px = Math.sin(t * 9) * 0.15;
    g.glow = 1 + smoothstep(0, 1.2, t) * 3.2;
    g.dustT -= dt;
    if (g.dustT <= 0) {
      g.dustT = 0.12;
      worldPos(g.torso, _v1); _v1.y += hash1(Math.floor(t * 40)) * 6 * g.s;
      burst('embers', _v1, 14, 1.4, 7); burst('stone', _v1, 8, 1, 5);
    }
  } else {
    T.tp = 0.35; T.hd = 0.3; setArm(0, -1.9, 0.5, -0.5); setArm(1, -1.7, 0.6, -0.4); crouch(-0.3, 0.6);
  }
  applyPose(g, t < 1.4 ? 3 : 2.2, dt);
  // topples forward about its feet
  g.tilt.rotation.x = easeInCubic((t - 1.3) / (DEATH_CRASH - 1.3)) * 1.42;
  if (!g.crashDone && t >= DEATH_CRASH) {
    g.crashDone = true;
    const fx = Math.sin(g.yaw), fz = Math.cos(g.yaw);
    _v1.set(e.pos.x + fx * 8 * g.s, 0, e.pos.z + fz * 8 * g.s); _v1.y = groundY(_v1.x, _v1.z);
    _evSlam.pos.copy(_v1); _evSlam.radius = 16;
    G.events.emit('giant:slam', _evSlam);
    G.fx.shockwave(_v1, 16);
    G.fx.slowmo(0.35, 1.2);
    G.fx.shake(1, 1.4);
    G.fx.impact(1);
    G.audio.play('giantSlam', { pos: _v1, volume: 1.3, pitch: 0.7 });
    for (let i = 0; i < 5; i++) {                                    // dust wall along the fallen body
      _v2.set(e.pos.x + fx * i * 3.6 * g.s, 0, e.pos.z + fz * i * 3.6 * g.s); _v2.y = groundY(_v2.x, _v2.z) + 0.5;
      burst('dust', _v2, 60, 4.5, 9); burst('stone', _v2, 26, 1.6, 11);
    }
    if (g.ruin) {
      g.ruin.group.position.copy(g.millBase);
      g.ruin.group.rotation.y = g.yaw;
      g.ruin.group.visible = true;
      g.ruin.group.scale.set(1, 0.02, 1);
    }
    if (g.site) g.site.ruined = true;
    if (!g.obstacle && G.world.obstacles) {                         // the wreck is solid scenery from now on
      g.obstacle = { x: g.millBase.x, z: g.millBase.z, r: 3.9, owner: 'giants' };
      G.world.obstacles.push(g.obstacle);
    }
  }
  // the vision breaks
  e.madness = 1 - smoothstep(2.0, 4.5, t);
  if (t > DEATH_CRASH) {
    const k = smoothstep(DEATH_CRASH + 0.15, DEATH_T, t);
    g.glow = (1 - k) * 2.5;
    g.body.position.y = -k * 5.5 * g.s;                             // the body crumbles into the ground
    g.body.scale.setScalar(g.s * (1 - 0.35 * k));
    if (g.ruin) g.ruin.group.scale.y = Math.max(0.02, easeOutBack(k));
  }
  if (t >= DEATH_T) {
    g.phase = 'ruin'; e.state = 'ruin'; e.madness = 0;
    g.root.visible = false;
    if (g.ruin) g.ruin.group.scale.set(1, 1, 1);
    G.removeEnemy(e);
  }
}

/** Refresh WORLD positions of weak points and hazards from the posed rig, and drive the glow. */
function refreshWorld(g, dt) {
  const e = g.enemy;
  g.root.position.copy(e.pos);
  g.root.rotation.y = g.yaw;
  g.root.updateMatrixWorld(true);
  const fx = Math.sin(g.yaw), fz = Math.cos(g.yaw);
  for (let i = 0; i < 2; i++) {
    const wp = e.weakPoints[i];
    worldPos(g.ankle[i], wp.pos);
    const gy = groundY(wp.pos.x, wp.pos.z);
    wp.pos.y = clamp(wp.pos.y, gy + 1.5, gy + 1.9);
  }
  // heart: held where a charging rider can reach it without riding into the body
  const hw = e.weakPoints[2];
  if (hw.active) {
    const out = e.radius + 1.7;
    hw.pos.set(e.pos.x + fx * out, 0, e.pos.z + fz * out);
    hw.pos.y = groundY(hw.pos.x, hw.pos.z) + 1.9;
  } else worldPos(g.heart, hw.pos);
  const hz = e.hazards;
  if (hz[0].active) {                                               // sweep: capsule along the forearm sail
    const a = g.actArm;
    worldPos(g.elbow[a], hz[0].a); worldPos(g.hand[a], hz[0].b);
    const ga = groundY(hz[0].a.x, hz[0].a.z), gb = groundY(hz[0].b.x, hz[0].b.z);
    hz[0].a.y = Math.max(hz[0].a.y, ga + 1.2);
    hz[0].b.y = clamp(hz[0].b.y, gb + 1.2, gb + 2.4);
  }
  if (hz[1].active) { worldPos(g.hand[g.actArm], hz[1].a); hz[1].b.copy(hz[1].a); hz[1].b.y += 0.5; }
  if (hz[3].active) { worldPos(g.foot[g.actArm], hz[3].a); hz[3].b.copy(hz[3].a); hz[3].b.y += 1.2; }

  // ember glow follows the vision
  const m = e.madness, time = G.time;
  const pulse = 0.75 + 0.25 * Math.sin(time * 2.6 + g.seed);
  const mats = g.mats;
  mats.masonry.emissiveIntensity = m * g.glow * (1.5 + 0.7 * pulse);
  _colA.setRGB(1, 0.42, 0.1); _colB.setRGB(1, 0.85, 0.6);
  mats.masonry.emissive.copy(_colA).lerp(_colB, clamp01((g.glow - 1) / 2.5));
  const beat = 0.7 + 0.3 * Math.pow(0.5 + 0.5 * Math.sin(time * (e.staggered ? 7 : 3.4)), 3);
  mats.heart.color.setScalar(m * (e.staggered ? 2.6 : 1.1) * beat * Math.max(0.4, g.glow) + 0.05);
  mats.eye.color.setRGB(1.6 * m * pulse + 0.02, 0.62 * m * pulse + 0.01, 0.12 * m);
  for (let i = 0; i < 2; i++) {
    const on = e.weakPoints[i].active ? 0.35 + 0.65 * clamp01(g.ankleLeft[i] / g.ankleHp) : 0;
    const mat = i === 0 ? mats.seamL : mats.seamR;
    mat.color.setScalar(damp(mat.color.r, on * m * (2.6 + 1.0 * pulse), 6, dt));
    g.seamMesh[i].visible = mat.color.r > 0.02;
  }
  g.heart.scale.setScalar(e.staggered ? 1.12 + 0.08 * beat : 1);
  // beacons: pulled a little toward the camera so the leg / chest never hides the core of the glow
  const cam = G.camera.position;
  for (let i = 0; i < 3; i++) {
    const wp = e.weakPoints[i], sp = g.beacon[i], bm = sp.material;
    let want = 0;
    if (wp.active && e.alive) want = i === 2 ? 2.4 * beat : (0.55 + 0.45 * clamp01(g.ankleLeft[i] / g.ankleHp)) * (1.05 + 0.55 * pulse);
    const lvl = damp(bm.color.g / 0.62, want, 8, dt);
    bm.color.setRGB(lvl, lvl * 0.62, lvl * 0.26);
    sp.visible = lvl > 0.03;
    if (sp.visible) {
      _v4.set(cam.x - wp.pos.x, 0, cam.z - wp.pos.z);
      const l = _v4.length() || 1;
      const push = Math.min(i === 2 ? 0.6 : 1.5 * g.s, l * 0.5) / l;
      sp.position.set(wp.pos.x + _v4.x * push, wp.pos.y, wp.pos.z + _v4.z * push);
      sp.scale.setScalar(wp.radius * (i === 2 ? 3.4 + 0.5 * beat : 2.5 + 0.4 * pulse));
    }
  }

  // grit sifting from the joints
  if (g.phase === 'fight' || g.phase === 'stagger') {
    g.dustT -= dt;
    if (g.dustT <= 0) {
      g.dustT = 0.8 + hash1(Math.floor(time * 10) + g.hits) * 1.4;
      const j = Math.floor(hash1(Math.floor(time * 7) + 11) * 4);
      worldPos(j === 0 ? g.elbow[0] : j === 1 ? g.elbow[1] : j === 2 ? g.knee[0] : g.knee[1], _v4);
      burst('dust', _v4, 8, 1.2, 1.2);
    }
  }
  if (g.flinch > 0) g.flinch = Math.max(0, g.flinch - dt * 2.4);
}

// ---------------------------------------------------------------- module
function nearestFightingGiant() {
  let best = null, bd = Infinity;
  for (const g of giants) {
    if (!g.enemy.alive || (g.phase !== 'fight' && g.phase !== 'stagger')) continue;
    const d = g.enemy.pos.distanceToSquared(G.player.pos);
    if (d < bd) { bd = d; best = g; }
  }
  return best;
}

export default {
  name: 'giants',

  init(game) {
    G = game;
    A = buildAssets();
    game.spawners.giant = spawnGiant;
    game.events.on('run:start', () => {
      for (const g of giants) disposeGiant(g);
      giants.length = 0;
      warned = false;
    });
    game.debug.spawnGiant = (dist = 70, tier = 0) => {
      const p = game.player;
      return spawnGiant({ pos: { x: p.pos.x + Math.sin(p.yaw) * dist, z: p.pos.z + Math.cos(p.yaw) * dist }, tier, awake: true });
    };
    game.debug.staggerGiant = () => { const g = nearestFightingGiant(); if (g) beginStagger(g); return !!g; };
    game.debug.killGiant = () => { const g = nearestFightingGiant(); if (g) { g.enemy.hp = 0; beginDeath(g); } return !!g; };
    // warm the shader programs so the first awakening does not hitch
    try {
      const warm = new THREE.Group();
      for (const m of [A.matMasonry, A.matRough, A.matSeam, A.matHeart, A.matEye]) mesh(A.heart, m, warm, false);
      warm.add(new THREE.Sprite(A.matGlow));
      game.scene.add(warm);
      try { if (game.renderer.compile) game.renderer.compile(game.scene, game.camera); } catch (err) { /* compile on first use instead */ }
      game.scene.remove(warm);                                       // always: a failed compile must not leave the warm meshes at the origin
      // perf: lights, shadows and the HDR target do not exist yet at this point, so render.js compiles this group
      // again on its first frame against the real configuration (see prewarm() there).
      (game.prewarm || (game.prewarm = [])).push(warm);
    } catch (err) { /* compile on first use instead */ }
  },

  update(dt, game) {
    const playing = game.state === 'playing';
    for (let i = giants.length - 1; i >= 0; i--) {
      const g = giants[i];
      if (g.disposed || g.phase === 'ruin') continue;
      if (g.phase === 'dormant' || (g.phase === 'awakening' && !g.peakDone)) {
        _millArgs.sailSpeed = g.phase === 'dormant' ? 0.45 : 0.45 + g.t * 1.6;
        if (g.mill.update && g.mill.group.visible) g.mill.update(dt, _millArgs);
      }
      if (g.phase === 'dormant') { updateDormant(g, dt, playing); continue; }
      if (g.phase === 'awakening') updateAwaken(g, dt);
      else if (g.phase === 'fight') updateFight(g, dt, playing);
      else if (g.phase === 'stagger') updateStagger(g, dt);
      else if (g.phase === 'dying') updateDying(g, dt);
      refreshWorld(g, dt);
    }
  },
};
