// VEGETATION — the living ground cover of La Mancha.
//   1) Ground cover: one instanced draw of 3-blade tufts streamed on a toroidal cell grid around the
//      rider; wind, horse wake, distance fade and golden-hour backlight all live in the shader.
//   2) Scatter: holm oaks / olives (near + far LOD), cypresses, broom shrubs, lichen boulders placed by
//      hashed 60 m cells out to ~450 m; one InstancedMesh per type (5 draw calls).
//   3) Solid trunks / boulders near the rider are published in game.world.obstacles (owner 'vegetation').
import * as THREE from './three.js';
import { TAU, clamp, clamp01, lerp, smoothstep, noise2, GLSL_NOISE } from './util.js';

// ---------------------------------------------------------------- ground cover layout
const G_N = 14;                 // cells per side (toroidal)
const G_S = 9;                  // cell size, metres  -> 126 m window, 54 m guaranteed radius
const G_CELLS = G_N * G_N;
const G_PER_CELL = [40, 100, 190];      // instances per cell by quality tier (7.8k / 19.6k / 37k tufts)
const G_MAX = G_PER_CELL[2];
const G_FADE_NEAR = 30, G_FADE_FAR = 52;
const G_CELLS_PER_FRAME = 3;    // amortised streaming budget

// ---------------------------------------------------------------- scatter layout
const SC = 60;                  // scatter cell, metres
const SC_R = 7;                 // cells each side of the rider
const SC_RANGE = 450;
const NEAR_R = 115;             // hi-poly oaks inside this range
const SHRUB_R = 230, BOULDER_R = 270, OBSTACLE_R = 150;
const CAP = { oakNear: 24, oakFar: 360, cypress: 96, shrub: 220, boulder: 90 };

// ---------------------------------------------------------------- module state (no per-frame allocation)
const S = {
  ready: false, tier: -1, perCell: 0,
  grass: null, gGeo: null, gMat: null, aPos: null, aData: null, aCol: null,
  cellX: new Int32Array(G_CELLS), cellZ: new Int32Array(G_CELLS),
  meshes: null, scatterMat: null, rockMat: null,
  lastX: Infinity, lastZ: Infinity,
  gridX: 0, gridZ: 0,
  obsPool: [], obsUsed: 0,
  sunI: 0.72, tintOk: true,
};
const _c = new THREE.Color(), _tint = new THREE.Color(), _c2 = new THREE.Color();
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3();
const _Y = new THREE.Vector3(0, 1, 0);
const _amb = new THREE.Color(0.3, 0.27, 0.24);

const PAL = {
  stubble: new THREE.Color(0xc4a25c), wheat: new THREE.Color(0xd2b160), esparto: new THREE.Color(0xd6c592),
  scrub: new THREE.Color(0x85875a), dry: new THREE.Color(0x94744a),
  holm: new THREE.Color(0.86, 0.9, 0.8), olive: new THREE.Color(1.16, 1.2, 1.12),
};

// Deterministic per-cell PRNG (mulberry32 with module-scope state: no closures allocated while streaming).
let _seed = 1;
function seedCell(cx, cz, salt) { _seed = (Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663) ^ Math.imul(salt | 0, 83492791)) | 0; }
function rnd() {
  _seed = (_seed + 0x6d2b79f5) | 0;
  let t = Math.imul(_seed ^ (_seed >>> 15), 1 | _seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const mod = (a, n) => ((a % n) + n) % n;

// ================================================================ GRASS
const GRASS_VERT = /* glsl */ `
attribute vec3 aPos;      // world root
attribute vec4 aData;     // height, yaw, random, flower (0 none, 1 poppy, 2 thistle)
attribute vec3 aCol;
uniform float uTime, uMad, uFadeNear, uFadeFar, uHorseR;
uniform vec2 uWind, uCenter;
uniform vec4 uHorse;      // xz of the horse, xz of the tail of its wake
varying vec3 vCol; varying vec3 vWorld; varying vec3 vInfo;   // t, flower, random
#include <fog_pars_vertex>
${GLSL_NOISE}
void main(){
  float t = position.y, rnd = aData.z;
  float dist = length(aPos.xz - uCenter);
  // staggered shrink-to-zero: tufts never pop, the carpet just thins out toward the fade ring
  float fade = 1.0 - smoothstep(uFadeNear, uFadeFar, dist + rnd * 9.0);
  float h = aData.x * fade;
  float c = cos(aData.y), s = sin(aData.y);
  // far tufts widen to hold coverage; at the fade ring the width goes with the height, so a vanishing tuft
  // collapses to nothing instead of lingering as a flat, edge-on sliver
  float wide = (0.65 + 0.55 * aData.x) * (1.0 + dist * 0.03) * smoothstep(0.0, 0.3, fade);
  vec2 lp = vec2(position.x * c - position.z * s, position.x * s + position.z * c) * wide;
  // wind: big gust fronts travelling downwind + per-tuft flutter
  float ws = length(uWind); vec2 wd = uWind / max(ws, 1e-3);
  float gust = dqNoise(aPos.xz * 0.045 - wd * uTime * 1.1) * 0.7 + dqNoise(aPos.xz * 0.16 - wd * uTime * 2.3) * 0.3;
  float flutter = sin(dot(aPos.xz, wd) * 0.9 - uTime * (3.0 + rnd) + rnd * 6.283);
  vec2 bend = wd * (gust * 0.95 - 0.18 + flutter * 0.11) * ws * (0.55 + 0.5 * uMad);
  // horse wake: blades are shoved away from the capsule between the horse and the tail of its wake
  vec2 seg = uHorse.zw - uHorse.xy, rel = aPos.xz - uHorse.xy;
  float k = clamp(dot(rel, seg) / max(dot(seg, seg), 1e-4), 0.0, 1.0);
  vec2 away = rel - seg * k; float r = length(away);
  float push = (1.0 - smoothstep(0.35, uHorseR, r)) * (1.0 - 0.65 * k);
  bend += away / max(r, 0.05) * push * 1.25;
  float bl = min(length(bend), 1.25);
  bend = bend / max(length(bend), 1e-4) * bl;
  vec3 world = aPos;
  world.xz += lp + bend * t * t * h;
  world.y += t * h * (1.0 - 0.42 * bl * bl * t);          // keep blade length roughly constant when bent
  vWorld = world; vCol = aCol; vInfo = vec3(t, aData.w, rnd + gust * 0.4);
  vec4 mvPosition = viewMatrix * vec4(world, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;
const GRASS_FRAG = /* glsl */ `
uniform vec3 uSunDir, uSunColor, uAmbient;
uniform float uSunI, uMad, uTime;
varying vec3 vCol; varying vec3 vWorld; varying vec3 vInfo;
#include <fog_pars_fragment>
void main(){
  // MSAA shades partly covered pixels at a centre that can lie far outside a sub-pixel blade, where the
  // interpolated bend weight runs way past 0..1 and its powers turn into black/white sparkles: clamp it.
  float t = clamp(vInfo.x, 0.0, 1.0);
  vec3 alb = vCol * mix(0.42, 1.0, smoothstep(0.0, 0.55, t));        // root occlusion
  alb *= 1.0 + 0.3 * t * t;                                         // sun-bleached tips
  float head = smoothstep(0.52, 0.66, t);
  if (vInfo.y > 1.5) alb = mix(alb, vec3(0.2, 0.1, 0.27), head);     // thistle
  else if (vInfo.y > 0.5) alb = mix(alb, vec3(0.5, 0.03, 0.02), head); // poppy
  // madness: parched, darker, embers licking the tips
  alb = mix(alb, alb * vec3(0.55, 0.4, 0.34), uMad * 0.75);
  vec3 V = normalize(vWorld - cameraPosition);
  float wrap = clamp(uSunDir.y * 0.5 + 0.42, 0.12, 1.0);
  vec3 lit = alb * (uAmbient + uSunColor * uSunI * wrap);
  // translucent backlight: blades glow when the camera looks into the low sun
  float back = pow(max(dot(V, uSunDir), 0.0), 3.0);
  lit += alb * uSunColor * uSunI * back * (0.25 + 1.5 * t) * (1.0 - 0.4 * uMad);
  float ember = uMad * t * t * t * (0.5 + 0.5 * sin(uTime * 5.0 + vInfo.z * 40.0));
  lit += vec3(1.0, 0.24, 0.04) * ember * 0.35;
  gl_FragColor = vec4(lit, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

/** A tuft = three tapered blades fanned out from one root (3 triangles). y carries the 0..1 bend weight. */
function buildTuftGeometry() {
  const pos = [];
  const heights = [1.0, 0.8, 0.62];
  for (let k = 0; k < 3; k++) {
    const a = k * 2.2 + 0.4, ca = Math.cos(a), sa = Math.sin(a);
    const bx = ca * 0.06, bz = sa * 0.06;          // root offset from the tuft centre
    const wx = -sa * 0.055, wz = ca * 0.055;       // half width, perpendicular to the lean
    pos.push(bx - wx, 0, bz - wz, bx + wx, 0, bz + wz, bx + ca * 0.16, heights[k], bz + sa * 0.16);
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  return geo;
}

function buildGrass(game) {
  const geo = buildTuftGeometry();
  const n = G_CELLS * G_MAX;
  S.aPos = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
  S.aData = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
  S.aCol = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
  S.aPos.setUsage(THREE.DynamicDrawUsage); S.aData.setUsage(THREE.DynamicDrawUsage); S.aCol.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('aPos', S.aPos); geo.setAttribute('aData', S.aData); geo.setAttribute('aCol', S.aCol);
  const w = game.world;
  const mat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
      uTime: { value: 0 }, uMad: { value: 0 }, uFadeNear: { value: G_FADE_NEAR }, uFadeFar: { value: G_FADE_FAR },
      uHorseR: { value: 1.5 }, uWind: { value: new THREE.Vector2(0.8, 0.35) }, uCenter: { value: new THREE.Vector2() },
      uHorse: { value: new THREE.Vector4() }, uSunDir: { value: w.sunDir.clone() }, uSunColor: { value: w.sunColor.clone() },
      uAmbient: { value: _amb.clone() }, uSunI: { value: S.sunI },
    }]),
    vertexShader: GRASS_VERT, fragmentShader: GRASS_FRAG, side: THREE.DoubleSide, fog: true,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'vegetation:grass';
  mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
  game.scene.add(mesh);
  S.grass = mesh; S.gGeo = geo; S.gMat = mat;
  S.cellX.fill(0x7fffffff); S.cellZ.fill(0x7fffffff);
}

/** Rewrites the instance range owned by one grid slot for world cell (cx, cz). */
function fillCell(slot, cx, cz, game) {
  const w = game.world, P = S.perCell, base = slot * P;
  const pa = S.aPos.array, da = S.aData.array, ca = S.aCol.array;
  let tinted = false;
  if (S.tintOk && w.groundColorAt) {
    try { w.groundColorAt((cx + 0.5) * G_S, (cz + 0.5) * G_S, _tint); tinted = true; } catch (e) { S.tintOk = false; }
  }
  seedCell(cx, cz, w.seed);
  for (let k = 0; k < P; k++) {
    const i = base + k;
    const x = (cx + rnd()) * G_S, z = (cz + rnd()) * G_S;
    const r1 = rnd(), r2 = rnd(), r3 = rnd();
    const field = noise2(x * 0.013 + 3.1, z * 0.013 - 7.7) + (r1 - 0.5) * 0.18;   // crop patches, ragged edges
    let h, flower = 0;
    if (field > 0.42) { h = 0.72 + r2 * 0.34; _c.copy(PAL.wheat); }               // standing wheat
    else if (field > 0.12) { h = 0.24 + r2 * 0.24; _c.copy(PAL.stubble); }        // cut stubble
    else if (field < -0.22) { h = 0.32 + r2 * 0.4; _c.copy(PAL.scrub); }          // grey-green scrub
    else { h = 0.45 + r2 * 0.5; _c.copy(PAL.esparto); }                           // bleached esparto
    if (r3 < 0.011) { flower = 1; h = 0.4 + r2 * 0.15; _c.copy(PAL.scrub); }
    else if (r3 < 0.028) { flower = 2; h = 0.6 + r2 * 0.25; _c.copy(PAL.scrub); }
    _c.lerp(PAL.dry, r1 * 0.4);
    if (tinted) _c.lerp(_tint, 0.32);
    _c.multiplyScalar(0.8 + r3 * 0.38);
    // keep the road clear; trampled and sparse along its verges
    const rd = Math.abs(x - w.roadX(z));
    if (rd < 3.2) h = 0;
    else if (rd < 5) { const t = (rd - 3.2) / 1.8; h = r2 < t ? h * (0.4 + 0.4 * t) : 0; }
    pa[i * 3] = x; pa[i * 3 + 1] = h > 0 ? w.heightAt(x, z) - 0.03 : 0; pa[i * 3 + 2] = z;
    da[i * 4] = h; da[i * 4 + 1] = r1 * TAU; da[i * 4 + 2] = r2; da[i * 4 + 3] = flower;
    ca[i * 3] = _c.r; ca[i * 3 + 1] = _c.g; ca[i * 3 + 2] = _c.b;
  }
  S.cellX[slot] = cx; S.cellZ[slot] = cz;
  S.aPos.addUpdateRange(base * 3, P * 3); S.aData.addUpdateRange(base * 4, P * 4); S.aCol.addUpdateRange(base * 3, P * 3);
  S.aPos.needsUpdate = true; S.aData.needsUpdate = true; S.aCol.needsUpdate = true;
}

/** Streams the toroidal grid: at most `budget` wrapped cells are rewritten per call. */
function streamGrass(game, budget) {
  const p = game.player.pos;
  const bx = Math.floor(p.x / G_S) - (G_N >> 1), bz = Math.floor(p.z / G_S) - (G_N >> 1);
  for (let j = 0; j < G_N && budget > 0; j++) {
    const cz = bz + j, sj = mod(cz, G_N) * G_N;
    for (let i = 0; i < G_N && budget > 0; i++) {
      const cx = bx + i, slot = sj + mod(cx, G_N);
      if (S.cellX[slot] !== cx || S.cellZ[slot] !== cz) { fillCell(slot, cx, cz, game); budget--; }
    }
  }
}

function setGrassTier(game) {
  S.perCell = G_PER_CELL[clamp(game.quality.tier | 0, 0, 2)];
  S.gGeo.instanceCount = G_CELLS * S.perCell;
  S.cellX.fill(0x7fffffff); S.cellZ.fill(0x7fffffff);
  S.aPos.clearUpdateRanges(); S.aData.clearUpdateRanges(); S.aCol.clearUpdateRanges();
  streamGrass(game, G_CELLS);
}

// ================================================================ SCATTER GEOMETRY
function newBuf() { return { pos: [], nor: [], col: [] }; }
function toGeometry(b) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(b.nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(b.col, 3));
  return g;
}

/** Noise-deformed icosphere blob (foliage clump / rock). Smooth pseudo-normals, darker underside. */
function addBlob(b, detail, cx, cy, cz, sx, sy, sz, top, bottom, seed, amp, flat) {
  const src = new THREE.IcosahedronGeometry(1, detail).attributes.position;
  const start = b.pos.length;
  for (let i = 0; i < src.count; i++) {
    const dx = src.getX(i), dy = src.getY(i), dz = src.getZ(i);
    const n = noise2(dx * 1.9 + dy * 1.3 + seed, dz * 1.9 - dy * 1.1 - seed * 0.7);
    const n2 = noise2(dx * 4.3 - seed, dz * 4.3 + dy * 3.1 + seed);
    const k = 1 + amp * n + amp * 0.4 * n2;
    b.pos.push(cx + dx * k * sx, cy + dy * k * sy, cz + dz * k * sz);
    const nx = dx / sx, ny = dy / sy, nz = dz / sz, nl = Math.hypot(nx, ny, nz) || 1;
    b.nor.push(nx / nl, ny / nl, nz / nl);
    _c.copy(bottom).lerp(top, smoothstep(-0.55, 0.65, dy + n2 * 0.25)).multiplyScalar(0.86 + 0.28 * (n * 0.5 + 0.5));
    b.col.push(_c.r, _c.g, _c.b);
  }
  if (flat) {                                   // faceted rock: true face normals
    for (let i = start; i < b.pos.length; i += 9) {
      const p = b.pos;
      const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2];
      const vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
      for (let v = 0; v < 3; v++) {             // blend toward the smooth normal so facets stay soft
        const o = i + v * 3;
        const mx = nx * 0.7 + b.nor[o] * 0.3, my = ny * 0.7 + b.nor[o + 1] * 0.3, mz = nz * 0.7 + b.nor[o + 2] * 0.3;
        const ml = Math.hypot(mx, my, mz) || 1;
        b.nor[o] = mx / ml; b.nor[o + 1] = my / ml; b.nor[o + 2] = mz / ml;
      }
    }
  }
}

/** Swept tube through rings [{x,y,z,r}] with twist + gnarl; used for trunks, boughs and cypress flames. */
function addTube(b, rings, radial, twist, gnarl, colA, colB, seed) {
  const ringVert = (i, j, out) => {
    const R = rings[i], jm = j % radial;
    const a = (jm / radial) * TAU + twist * i;
    const rr = R.r * (1 + gnarl * noise2(jm * 1.7 + i * 0.9 + seed, i * 1.3 - seed));
    out[0] = R.x + Math.cos(a) * rr; out[1] = R.y; out[2] = R.z + Math.sin(a) * rr;
    out[3] = Math.cos(a); out[4] = 0.25; out[5] = Math.sin(a);
    const t = i / (rings.length - 1);
    _c.copy(colA).lerp(colB, t).multiplyScalar(0.8 + 0.4 * (noise2(jm * 2.3 + seed, i * 2.1) * 0.5 + 0.5));
    out[6] = _c.r; out[7] = _c.g; out[8] = _c.b;
  };
  const v = [new Float32Array(9), new Float32Array(9), new Float32Array(9), new Float32Array(9)];
  const put = (o) => { b.pos.push(o[0], o[1], o[2]); const l = Math.hypot(o[3], o[4], o[5]); b.nor.push(o[3] / l, o[4] / l, o[5] / l); b.col.push(o[6], o[7], o[8]); };
  for (let i = 0; i < rings.length - 1; i++) {
    for (let j = 0; j < radial; j++) {
      ringVert(i, j, v[0]); ringVert(i, j + 1, v[1]); ringVert(i + 1, j, v[2]); ringVert(i + 1, j + 1, v[3]);
      put(v[0]); put(v[2]); put(v[1]);
      if (rings[i + 1].r > 0.001) { put(v[1]); put(v[2]); put(v[3]); }
    }
  }
}

function buildOak(hi) {
  const b = newBuf();
  const barkA = new THREE.Color(0x3d3229), barkB = new THREE.Color(0x574a3c);
  const top = new THREE.Color(0x7c8750), bottom = new THREE.Color(0x3b4629);
  if (hi) {
    // gnarled, leaning, twisted bole with a flared root collar
    addTube(b, [
      { x: 0, y: -0.2, z: 0, r: 0.62 }, { x: 0.03, y: 0.25, z: 0.02, r: 0.44 }, { x: 0.14, y: 0.8, z: -0.05, r: 0.36 },
      { x: 0.05, y: 1.4, z: 0.12, r: 0.33 }, { x: -0.16, y: 2.0, z: 0.1, r: 0.29 }, { x: -0.1, y: 2.7, z: -0.06, r: 0.22 },
      { x: 0.0, y: 3.5, z: 0.0, r: 0.0 },
    ], 7, 0.5, 0.22, barkA, barkB, 3.1);
    // two heavy boughs reaching into the crown
    addTube(b, [{ x: -0.08, y: 1.7, z: 0.1, r: 0.2 }, { x: 0.8, y: 2.5, z: 0.6, r: 0.15 }, { x: 1.7, y: 3.3, z: 0.9, r: 0.0 }], 5, 0.4, 0.2, barkA, barkB, 7.7);
    addTube(b, [{ x: -0.1, y: 1.9, z: 0.0, r: 0.19 }, { x: -0.9, y: 2.7, z: -0.5, r: 0.14 }, { x: -1.8, y: 3.4, z: -0.8, r: 0.0 }], 5, -0.4, 0.2, barkA, barkB, 9.2);
    addBlob(b, 1, 0.1, 4.3, 0.0, 2.2, 1.9, 2.1, top, bottom, 1.3, 0.2);
    addBlob(b, 1, 1.6, 3.5, 0.9, 1.7, 1.5, 1.6, top, bottom, 4.1, 0.22);
    addBlob(b, 1, -1.7, 3.6, -0.7, 1.75, 1.55, 1.7, top, bottom, 6.6, 0.22);
    addBlob(b, 1, -0.3, 3.3, 1.6, 1.5, 1.35, 1.45, top, bottom, 8.9, 0.24);
    addBlob(b, 1, 0.5, 3.4, -1.6, 1.55, 1.4, 1.5, top, bottom, 2.7, 0.24);
  } else {
    addTube(b, [{ x: 0, y: -0.2, z: 0, r: 0.62 }, { x: 0.1, y: 1.3, z: 0.05, r: 0.42 }, { x: -0.1, y: 3.0, z: 0, r: 0.3 }], 4, 0.4, 0.1, barkA, barkB, 3.1);
    addBlob(b, 0, 0.5, 3.9, 0.3, 2.6, 2.3, 2.5, top, bottom, 1.3, 0.16);
    addBlob(b, 0, -1.2, 3.3, -0.5, 2.2, 1.9, 2.3, top, bottom, 6.6, 0.16);
  }
  return toGeometry(b);
}

function buildCypress() {
  const b = newBuf();
  addTube(b, [{ x: 0, y: -0.2, z: 0, r: 0.2 }, { x: 0, y: 0.7, z: 0, r: 0.16 }], 5, 0, 0.1, new THREE.Color(0x3a3027), new THREE.Color(0x4a3f33), 1.0);
  // slender flame: bulges low, tapers to a wind-combed tip
  addTube(b, [
    { x: 0, y: 0.55, z: 0, r: 0.35 }, { x: 0.02, y: 1.5, z: 0, r: 0.92 }, { x: -0.03, y: 3.2, z: 0.03, r: 1.0 },
    { x: 0.04, y: 5.4, z: -0.02, r: 0.8 }, { x: 0.0, y: 7.4, z: 0.04, r: 0.48 }, { x: 0.12, y: 9.3, z: 0.05, r: 0.0 },
  ], 7, 0.45, 0.2, new THREE.Color(0x131b12), new THREE.Color(0x34452a), 5.5);
  return toGeometry(b);
}

function buildShrub() {
  const b = newBuf();
  const top = new THREE.Color(0x7f7a44), bottom = new THREE.Color(0x2e2f1c);
  addBlob(b, 0, 0.0, 0.45, 0.0, 0.9, 0.62, 0.85, top, bottom, 2.2, 0.28);
  addBlob(b, 0, 0.6, 0.32, 0.35, 0.6, 0.45, 0.62, top, bottom, 5.9, 0.28);
  return toGeometry(b);
}

function buildBoulder() {
  const b = newBuf();
  // weathered limestone with ochre lichen on the shoulders, damp dark foot
  addBlob(b, 1, 0, 0.32, 0, 1.0, 0.62, 0.82, new THREE.Color(0xb3ab90), new THREE.Color(0x6d665a), 3.7, 0.3, true);
  return toGeometry(b);
}

function buildScatter(game) {
  S.scatterMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  // backlit foliage: a little warm sun transmission so crowns seen against the low sun read as olive, not black
  S.scatterMat.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
#if NUM_DIR_LIGHTS > 0
  totalEmissiveRadiance += diffuseColor.rgb * directionalLights[0].color * (0.045 + 0.11 * max(dot(-normal, directionalLights[0].direction), 0.0));
#else
  totalEmissiveRadiance += diffuseColor.rgb * 0.3;
#endif`);
  };
  S.rockMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.97, metalness: 0 });
  const make = (name, geo, mat, cap) => {
    const m = new THREE.InstancedMesh(geo, mat, cap);
    m.name = 'vegetation:' + name;
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.setColorAt(0, _c.setRGB(1, 1, 1));           // allocate instanceColor up front
    m.count = 0; m.frustumCulled = false; m.castShadow = false; m.receiveShadow = false;
    game.scene.add(m);
    return m;
  };
  S.meshes = {
    oakNear: make('oakNear', buildOak(true), S.scatterMat, CAP.oakNear),
    oakFar: make('oakFar', buildOak(false), S.scatterMat, CAP.oakFar),
    cypress: make('cypress', buildCypress(), S.scatterMat, CAP.cypress),
    shrub: make('shrub', buildShrub(), S.scatterMat, CAP.shrub),
    boulder: make('boulder', buildBoulder(), S.rockMat, CAP.boulder),
  };
}

// ================================================================ SCATTER PLACEMENT
function placeable(w, x, z, roadClear) {
  if (Math.abs(x - w.roadX(z)) < roadClear) return false;
  if (x * x + z * z < 1600) return false;                      // keep the start clean (40 m)
  const sites = w.windmillSites;
  if (sites) {
    for (let i = 0; i < sites.length; i++) {
      const sp = sites[i] && sites[i].pos;
      if (sp && (sp.x - x) * (sp.x - x) + (sp.z - z) * (sp.z - z) < 324) return false;
    }
  }
  return true;
}
function put(mesh, cap, x, y, z, yaw, sx, sy, color) {
  const i = mesh.count;
  if (i >= cap) return false;
  _q.setFromAxisAngle(_Y, yaw);
  _m.compose(_p.set(x, y, z), _q, _s.set(sx, sy, sx));
  mesh.setMatrixAt(i, _m); mesh.setColorAt(i, color);
  mesh.count = i + 1;
  return true;
}
function addObstacle(game, x, z, r) {
  let o = S.obsPool[S.obsUsed];
  if (!o) { o = { x: 0, z: 0, r: 0, owner: 'vegetation' }; S.obsPool.push(o); }
  o.x = x; o.z = z; o.r = r;
  S.obsUsed++;
  game.world.obstacles.push(o);
}
function clearObstacles(game) {
  const list = game.world.obstacles;
  let n = 0;
  for (let i = 0; i < list.length; i++) if (list[i] && list[i].owner !== 'vegetation') list[n++] = list[i];
  list.length = n;
  S.obsUsed = 0;
}

/** Re-derives every scatter instance around the rider from the cell hashes (runs only every ~30 m travelled). */
function rebuildScatter(game) {
  const w = game.world, pp = game.player.pos, M = S.meshes;
  const ccx = Math.floor(pp.x / SC), ccz = Math.floor(pp.z / SC);
  M.oakNear.count = M.oakFar.count = M.cypress.count = M.shrub.count = M.boulder.count = 0;
  clearObstacles(game);
  for (let dz = -SC_R; dz <= SC_R; dz++) {
    for (let dx = -SC_R; dx <= SC_R; dx++) {
      const cx = ccx + dx, cz = ccz + dz;
      seedCell(cx, cz, w.seed + 977);
      const grove = noise2(cx * 0.37 + 11.3, cz * 0.37 - 4.7);
      // ---- oaks & olives: groves where the noise peaks, lone trees elsewhere
      const inGrove = grove > 0.34;
      const nTrees = inGrove ? 3 + Math.floor(rnd() * 4) : (rnd() < 0.3 ? 1 : 0);
      const gx = (cx + 0.25 + 0.5 * rnd()) * SC, gz = (cz + 0.25 + 0.5 * rnd()) * SC;
      for (let t = 0; t < nTrees; t++) {
        const a = rnd() * TAU, rr = (inGrove ? 4 + 20 * Math.sqrt(rnd()) : 24 * rnd());
        const x = gx + Math.cos(a) * rr, z = gz + Math.sin(a) * rr;
        const olive = rnd() < 0.4, sc = (olive ? 0.72 : 0.95) + rnd() * 0.55, yaw = rnd() * TAU, tint = rnd();
        if (!placeable(w, x, z, 7)) continue;
        const d = Math.hypot(x - pp.x, z - pp.z);
        if (d > SC_RANGE) continue;
        _c2.copy(olive ? PAL.olive : PAL.holm).multiplyScalar(0.85 + tint * 0.3);
        const y = w.heightAt(x, z) - 0.05, sy = sc * (olive ? 0.88 : 1.0) * (0.9 + tint * 0.2);
        if (!(d < NEAR_R && put(M.oakNear, CAP.oakNear, x, y, z, yaw, sc, sy, _c2))) put(M.oakFar, CAP.oakFar, x, y, z, yaw, sc, sy, _c2);
        if (d < OBSTACLE_R) addObstacle(game, x, z, 0.5 * sc);
      }
      // ---- cypress rows marking a field edge
      if (rnd() < 0.13) {
        const n = 2 + Math.floor(rnd() * 3), a = rnd() * TAU;
        const x0 = (cx + rnd()) * SC, z0 = (cz + rnd()) * SC;
        for (let t = 0; t < n; t++) {
          const x = x0 + Math.cos(a) * t * 5.5, z = z0 + Math.sin(a) * t * 5.5;
          const sc = 0.8 + rnd() * 0.5, tint = rnd();
          if (!placeable(w, x, z, 7) || Math.hypot(x - pp.x, z - pp.z) > SC_RANGE) continue;
          _c2.setRGB(0.9 + tint * 0.25, 0.92 + tint * 0.25, 0.9 + tint * 0.2);
          put(M.cypress, CAP.cypress, x, w.heightAt(x, z) - 0.05, z, tint * TAU, sc, sc * (0.9 + tint * 0.3), _c2);
          if (Math.hypot(x - pp.x, z - pp.z) < OBSTACLE_R) addObstacle(game, x, z, 0.45 * sc);
        }
      }
      // ---- broom / rockrose
      const nShrub = 1 + Math.floor(rnd() * 4);
      for (let t = 0; t < nShrub; t++) {
        const x = (cx + rnd()) * SC, z = (cz + rnd()) * SC, sc = 0.7 + rnd() * 0.9, tint = rnd();
        if (!placeable(w, x, z, 5) || Math.hypot(x - pp.x, z - pp.z) > SHRUB_R) continue;
        _c2.setRGB(0.8 + tint * 0.4, 0.82 + tint * 0.3, 0.75 + tint * 0.2);
        put(M.shrub, CAP.shrub, x, w.heightAt(x, z) - 0.04, z, tint * TAU, sc, sc * (0.8 + tint * 0.4), _c2);
      }
      // ---- boulders, sometimes in pairs
      if (rnd() < 0.34) {
        const n = 1 + Math.floor(rnd() * 2.4);
        const x0 = (cx + rnd()) * SC, z0 = (cz + rnd()) * SC;
        for (let t = 0; t < n; t++) {
          const x = x0 + (rnd() - 0.5) * 5 * t, z = z0 + (rnd() - 0.5) * 5 * t;
          const sc = (t === 0 ? 0.65 : 0.4) + rnd() * 0.7, tint = rnd();
          const d = Math.hypot(x - pp.x, z - pp.z);
          if (!placeable(w, x, z, 7.5) || d > BOULDER_R) continue;
          _c2.setRGB(0.85 + tint * 0.3, 0.84 + tint * 0.28, 0.8 + tint * 0.25);
          put(M.boulder, CAP.boulder, x, w.heightAt(x, z) - 0.08 * sc, z, tint * TAU, sc, sc * (0.75 + tint * 0.5), _c2);
          if (d < OBSTACLE_R) addObstacle(game, x, z, 0.8 * sc);
        }
      }
    }
  }
  for (const k in M) {
    const m = M[k];
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }
  S.lastX = pp.x; S.lastZ = pp.z;
}

function applyTier(game) {
  const tier = clamp(game.quality.tier | 0, 0, 2);
  S.tier = tier;
  setGrassTier(game);
  S.meshes.oakNear.castShadow = tier === 2 && game.quality.shadowSize > 0;
}

/** Reads the scene's sun / sky light strength so the unlit-by-three grass sits in the same exposure. */
function sampleLights(game) {
  const ch = game.scene.children;
  let amb = false;
  for (let i = 0; i < ch.length; i++) {
    const l = ch[i];
    if (l.isDirectionalLight) S.sunI = clamp(l.intensity / Math.PI, 0.15, 1.6);
    else if (l.isHemisphereLight && !amb) { _amb.copy(l.groundColor).lerp(l.color, 0.7).multiplyScalar(l.intensity / Math.PI); amb = true; }
    else if (l.isAmbientLight && !amb) { _amb.copy(l.color).multiplyScalar(l.intensity / Math.PI); amb = true; }
  }
}

export default {
  name: 'vegetation',

  init(game) {
    buildGrass(game);
    buildScatter(game);
    applyTier(game);
    rebuildScatter(game);
    game.events.on('run:start', () => { S.lastX = Infinity; });
    game.events.on('quality', () => { if (S.ready) { applyTier(game); S.lastX = Infinity; } });
    S.ready = true;
  },

  update(dt, game) {
    if (!S.ready) return;
    const w = game.world, pl = game.player, p = pl.pos, u = S.gMat.uniforms;
    // ---- streaming: a teleport (run reset) refills everything at once, normal riding trickles cells in
    const gx = Math.floor(p.x / G_S), gz = Math.floor(p.z / G_S);
    const jumped = Math.abs(gx - S.gridX) > 2 || Math.abs(gz - S.gridZ) > 2;
    S.gridX = gx; S.gridZ = gz;
    streamGrass(game, jumped ? G_CELLS : G_CELLS_PER_FRAME);
    const ddx = p.x - S.lastX, ddz = p.z - S.lastZ;
    if (!(ddx * ddx + ddz * ddz < 900)) rebuildScatter(game);

    // ---- shader state
    if ((game.frame & 63) === 1) sampleLights(game);
    const mad = clamp01(w.madness || 0);
    u.uTime.value = game.time;
    u.uMad.value = mad;
    u.uWind.value.copy(w.wind);
    u.uCenter.value.set(p.x, p.z);
    const sp = Math.abs(pl.speed || 0), tail = Math.min(sp * 0.22, 4.5);
    u.uHorse.value.set(p.x, p.z, p.x - Math.sin(pl.yaw) * tail, p.z - Math.cos(pl.yaw) * tail);
    u.uHorseR.value = 1.35 + sp * 0.075;
    u.uSunDir.value.copy(w.sunDir);
    u.uSunColor.value.copy(w.sunColor);
    u.uSunI.value = S.sunI;
    u.uAmbient.value.copy(_amb);
    // trees and rocks dry out and darken toward ember as the vision takes hold
    S.scatterMat.color.setRGB(lerp(1, 0.6, mad), lerp(1, 0.43, mad), lerp(1, 0.36, mad));
    S.rockMat.color.setRGB(lerp(1, 0.72, mad), lerp(1, 0.5, mad), lerp(1, 0.44, mad));
  },
};
