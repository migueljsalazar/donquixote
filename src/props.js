/**
 * PROPS & AMBIENT LIFE — the human traces and small life of La Mancha.
 *
 * - Streamed, hashed cells of dry-stone walls, fences, haystacks, stooks, wells, ox-carts, roadside
 *   markers and the rare ruined venta. One InstancedMesh per kind, one shared material.
 * - A far horizon backdrop (village + bell tower, ridge with windmill silhouettes) that rides with the player.
 * - Birds (instanced, vertex-shader wing beat): wheeling flocks, perched crows that flush near the rider
 *   and circle above giants when madness is high.
 * - Tumbleweeds and a wandering dust devil.
 * - Registers solid props near the player in game.world.obstacles (owner: 'props').
 *
 * Public: game.debug.gotoProp(kind), game.debug.propKinds.
 */
import * as THREE from './three.js';
import { clamp, clamp01, damp, hash2, mulberry32, noise2, smoothstep, TAU } from './util.js';

const CELL = 110;            // m, streaming cell size
const RADIUS = 2;            // cells each side of the window centre (5x5 window)
const LOOKAHEAD = 90;        // m the window is pushed ahead of the rider
const SEG = 2.9;             // m, wall / fence segment pitch
const BACKDROP_R = 2500;     // m, nominal backdrop distance

const KINDS = ['wall', 'fence', 'haystack', 'stook', 'milestone', 'signpost', 'cross', 'well', 'cart', 'venta'];
const CAPS = { wall: 200, fence: 90, haystack: 24, stook: 60, milestone: 8, signpost: 4, cross: 4, well: 4, cart: 4, venta: 3 };
const SHADOW_KINDS = { wall: 1, haystack: 1, well: 1, cart: 1, venta: 1, cross: 1 };

// --------------------------------------------------------------------------- geometry helpers (init only)
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler();
const _v = new THREE.Vector3(), _s = new THREE.Vector3(), _c = new THREE.Color(), _c2 = new THREE.Color();

/** Transform a geometry in place (TRS). */
function xf(g, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  _m.compose(_v.set(px, py, pz), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(sx, sy, sz));
  return g.applyMatrix4(_m);
}
/** Push vertices around with value noise so nothing is a perfect primitive. */
function rough(g, amp, freq = 1.7, seed = 0) {
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    p.setXYZ(i,
      x + noise2(y * freq + seed, z * freq + 3.1) * amp,
      y + noise2(x * freq + 7.7, z * freq + seed) * amp * 0.6,
      z + noise2(x * freq + seed, y * freq + 5.3) * amp);
  }
  return g;
}
/** Bake vertex colours: base colour, noise mottling, optional second colour by noise, ground-contact darkening. */
function tint(g, hex, vary = 0.1, hex2 = null, ao = 0.25) {
  g = g.index ? g.toNonIndexed() : g;
  g.computeBoundingBox();
  const p = g.attributes.position, n = p.count, arr = new Float32Array(n * 3);
  const y0 = g.boundingBox.min.y, yh = Math.max(0.001, g.boundingBox.max.y - y0);
  _c.set(hex); if (hex2 !== null) _c2.set(hex2);
  for (let i = 0; i < n; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const k = noise2(x * 2.3 + y * 1.1, z * 2.3 - y * 0.7);
    let r = _c.r, gg = _c.g, b = _c.b;
    if (hex2 !== null) {
      const t = smoothstep(-0.15, 0.45, noise2(x * 0.9 + 11, z * 0.9 + y * 0.8));
      r += (_c2.r - r) * t; gg += (_c2.g - gg) * t; b += (_c2.b - b) * t;
    }
    const sh = (1 + k * vary) * (1 - ao * (1 - clamp01((y - y0) / yh * 2.2)));
    arr[i * 3] = r * sh; arr[i * 3 + 1] = gg * sh; arr[i * 3 + 2] = b * sh;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}
/** Merge non-indexed geometries carrying position / normal / color. */
function merge(parts) {
  let n = 0;
  for (const g of parts) n += g.attributes.position.count;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3);
  let o = 0;
  for (const g of parts) {
    if (!g.attributes.normal) g.computeVertexNormals();
    pos.set(g.attributes.position.array, o); nor.set(g.attributes.normal.array, o); col.set(g.attributes.color.array, o);
    o += g.attributes.position.count * 3;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return out;
}

const STONE = 0x9f9584, STONE_D = 0x7a7061, LICHEN = 0x9a9468, TIMBER = 0x8b7c69, TIMBER_D = 0x5e5145;
const STRAW = 0xdcbb6e, STRAW_D = 0xb39350, LIME = 0xe3dccb, ADOBE = 0xa98560, TILE = 0xa0553a, IRON = 0x3b3632;

/** A field stone: squashed, jittered icosahedron (facets read as split rock). */
function stone(rnd, x, y, z, sx, sy, sz, hex = STONE) {
  const g = rough(new THREE.IcosahedronGeometry(0.5, 0), 0.09, 2.5, rnd() * 50);
  xf(g, x, y, z, rnd() * 0.5 - 0.25, rnd() * TAU, rnd() * 0.5 - 0.25, sx, sy, sz);
  g.computeVertexNormals();
  return tint(g, hex, 0.16, rnd() < 0.4 ? LICHEN : STONE_D, 0.3);
}
/** A weathered timber: tapered, slightly bent pole from a to b. */
function pole(ax, ay, az, bx, by, bz, r0, r1 = r0, hex = TIMBER, sides = 5) {
  const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz);
  const g = new THREE.CylinderGeometry(r1, r0, len, sides, 2);
  rough(g, r0 * 0.25, 3.1, ax + az);
  _q.setFromUnitVectors(_v.set(0, 1, 0), _s.set(dx / len, dy / len, dz / len));
  _m.compose(_v.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, _s.set(1, 1, 1));
  g.applyMatrix4(_m);
  return tint(g, hex, 0.18, TIMBER_D, 0.15);
}
function plank(w, h, d, x, y, z, rx = 0, ry = 0, rz = 0, hex = TIMBER) {
  const g = rough(new THREE.BoxGeometry(w, h, d, 2, 1, 1), 0.012, 4, x * 3 + z);
  xf(g, x, y, z, rx, ry, rz);
  return tint(g, hex, 0.2, TIMBER_D, 0.1);
}

function buildWall() {
  const rnd = mulberry32(11), parts = [];
  for (let i = 0; i < 4; i++) parts.push(stone(rnd, -1.12 + i * 0.75 + rnd() * 0.1, 0.12, rnd() * 0.08 - 0.04, 0.86, 0.6, 0.62 + rnd() * 0.1));
  for (let i = 0; i < 3; i++) parts.push(stone(rnd, -0.76 + i * 0.76 + rnd() * 0.1, 0.52, rnd() * 0.08 - 0.04, 0.8, 0.46, 0.55));
  parts.push(stone(rnd, -0.35, 0.84, 0, 0.62, 0.3, 0.46), stone(rnd, 0.55, 0.82, 0.03, 0.7, 0.28, 0.44));
  return merge(parts);
}
function buildFence() {
  const parts = [
    pole(-1.45, -0.3, 0, -1.4, 1.2, 0.04, 0.085, 0.06),
    pole(0.02, -0.3, 0, 0.06, 1.12, -0.03, 0.08, 0.055),
    pole(-1.5, 0.95, 0.05, 1.5, 0.9, 0.04, 0.05, 0.04, TIMBER, 4),
    pole(-1.5, 0.5, 0.05, 1.5, 0.42, 0.05, 0.05, 0.045, TIMBER, 4),
  ];
  return merge(parts);
}
function buildHaystack() {
  const pts = [[0.001, 3.05], [0.3, 2.9], [0.85, 2.45], [1.45, 1.75], [1.78, 1.0], [1.72, 0.35], [1.5, -0.1]]
    .map((p) => new THREE.Vector2(p[0], p[1]));
  const g = rough(new THREE.LatheGeometry(pts, 11), 0.11, 1.3, 4);
  g.computeVertexNormals();
  return merge([tint(g, STRAW, 0.2, STRAW_D, 0.35), pole(0, 2.7, 0, 0.06, 3.7, 0.03, 0.05, 0.03)]);
}
function buildStook() {
  const parts = [];
  const pts = [[0.001, 1.5], [0.3, 1.46], [0.11, 1.05], [0.26, 0.5], [0.36, -0.05]].map((p) => new THREE.Vector2(p[0], p[1]));
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * TAU + 0.4, g = new THREE.LatheGeometry(pts, 5);
    // lean each sheaf inward so the heads meet
    xf(g, Math.sin(a) * 0.34, 0, Math.cos(a) * 0.34, -Math.cos(a) * 0.3, 0, Math.sin(a) * 0.3);
    parts.push(tint(g, STRAW, 0.22, STRAW_D, 0.3));
  }
  return merge(parts);
}
function buildMilestone() {
  const g = new THREE.BoxGeometry(0.46, 1.15, 0.3, 2, 3, 1);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    // round the head, flare the foot
    const y = p.getY(i), t = clamp01((y - 0.2) / 0.38);
    p.setX(i, p.getX(i) * (1 - t * t * 0.75) * (y < -0.3 ? 1.15 : 1));
  }
  rough(g, 0.02, 4, 2);
  xf(g, 0, 0.42, 0, 0.06, 0, 0.09);
  g.computeVertexNormals();
  const rnd = mulberry32(5);
  return merge([tint(g, 0x9a9080, 0.14, LICHEN, 0.3), stone(rnd, 0.3, 0.05, 0.15, 0.4, 0.22, 0.3)]);
}
function buildSignpost() {
  const board = (y, ry, w) => {
    const g = new THREE.BoxGeometry(w, 0.2, 0.035, 2, 1, 1), p = g.attributes.position;
    for (let i = 0; i < p.count; i++) if (p.getX(i) > w * 0.4) p.setY(i, p.getY(i) * 0.1);   // pointed end
    g.translate(w * 0.42, 0, 0.09);
    xf(g, 0.12, y, 0, 0, ry, 0.05);
    return tint(g, 0x9a8b76, 0.22, TIMBER_D, 0);
  };
  const rnd = mulberry32(8);
  return merge([
    pole(0, -0.3, 0, 0.3, 2.5, 0.08, 0.08, 0.055, TIMBER, 6),
    board(2.2, 0.2, 1.15), board(1.88, Math.PI * 0.86, 0.95),
    stone(rnd, 0.05, 0.05, 0.12, 0.45, 0.25, 0.4), stone(rnd, -0.15, 0.03, -0.1, 0.35, 0.2, 0.32),
  ]);
}
function buildCross() {
  const block = (w, h, d, y, hex = 0x8f8778) => {
    const g = rough(new THREE.BoxGeometry(w, h, d, 2, 1, 2), 0.035, 2.2, y * 7);
    xf(g, 0, y, 0); g.computeVertexNormals();
    return tint(g, hex, 0.14, LICHEN, 0.3);
  };
  const shaft = new THREE.CylinderGeometry(0.11, 0.17, 2.3, 6, 2);
  xf(rough(shaft, 0.015, 3, 1), 0, 1.95, 0); shaft.computeVertexNormals();
  return merge([
    block(1.7, 0.34, 1.7, 0.1), block(1.15, 0.32, 1.15, 0.42), block(0.62, 0.3, 0.62, 0.72),
    tint(shaft, 0x9a917f, 0.12, STONE_D, 0.1),
    block(0.2, 0.95, 0.17, 3.45, 0x9a917f), block(0.82, 0.2, 0.17, 3.5, 0x9a917f),
  ]);
}
function buildWell() {
  const rnd = mulberry32(21), parts = [];
  const pts = [[0.74, -0.2], [1.02, -0.2], [1.06, 0.5], [1.0, 0.92], [0.72, 0.92], [0.7, 0.2]].map((p) => new THREE.Vector2(p[0], p[1]));
  const ring = rough(new THREE.LatheGeometry(pts, 12), 0.05, 2.6, 9);
  ring.computeVertexNormals();
  parts.push(tint(ring, STONE, 0.22, STONE_D, 0.35));
  for (let i = 0; i < 5; i++) { const a = rnd() * TAU; parts.push(stone(rnd, Math.sin(a) * 0.9, 0.95, Math.cos(a) * 0.9, 0.5, 0.2, 0.36)); }
  // windlass: forked posts, drum, crank, rope and bucket
  parts.push(pole(-1.08, -0.2, 0, -1.02, 2.15, 0, 0.09, 0.07), pole(1.08, -0.2, 0, 1.0, 2.1, 0.03, 0.09, 0.07));
  parts.push(pole(-1.2, 1.85, 0, 1.2, 1.85, 0, 0.11, 0.11, 0x7c6c5a, 7));
  parts.push(pole(1.2, 1.85, 0, 1.38, 1.85, 0, 0.03, 0.03, IRON, 4), pole(1.38, 1.85, 0, 1.4, 1.5, 0.12, 0.03, 0.03, IRON, 4), pole(1.4, 1.5, 0.12, 1.62, 1.5, 0.12, 0.035, 0.035, TIMBER_D, 4));
  parts.push(pole(0.15, 1.8, 0, 0.5, 1.08, 0.72, 0.02, 0.02, 0xa8996f, 4));
  const bucket = new THREE.CylinderGeometry(0.2, 0.15, 0.34, 7, 1);
  xf(bucket, 0.52, 1.1, 0.78, 0.1, 0, 0.12);
  parts.push(tint(bucket, 0x74634f, 0.2, TIMBER_D, 0.1));
  // a pitched board roof, half gone
  parts.push(plank(2.5, 0.05, 0.75, 0, 2.38, 0.3, 0.6, 0, 0.02, 0x86786a), plank(1.5, 0.05, 0.7, -0.5, 2.38, -0.3, -0.62, 0, -0.03, 0x86786a));
  return merge(parts);
}
function wheel(r) {
  const parts = [];
  const rim = new THREE.TorusGeometry(r, 0.055, 4, 12);
  parts.push(tint(rim, 0x6f6152, 0.2, IRON, 0));
  for (let i = 0; i < 6; i++) { const a = (i / 6) * Math.PI; parts.push(plank(r * 1.95, 0.05, 0.045, 0, 0, 0, 0, 0, a, TIMBER)); }
  const hub = new THREE.CylinderGeometry(0.11, 0.13, 0.26, 6, 1); hub.rotateX(Math.PI / 2);
  parts.push(tint(hub, TIMBER_D, 0.15, null, 0));
  return merge(parts);     // wheel lies in the XY plane, axle along Z
}
function buildCart() {
  const body = [];
  for (let i = 0; i < 5; i++) body.push(plank(2.9, 0.06, 0.27, 0, 0, -0.56 + i * 0.28, 0, 0, 0, i % 2 ? TIMBER : 0x7d6e5c));
  body.push(plank(2.9, 0.1, 0.09, 0, -0.08, -0.6), plank(2.9, 0.1, 0.09, 0, -0.08, 0.6));
  for (let s = -1; s <= 1; s += 2) {
    for (let i = 0; i < 4; i++) body.push(pole(-1.3 + i * 0.86, 0, s * 0.66, -1.32 + i * 0.86, 0.72, s * 0.72, 0.035, 0.028));
    body.push(pole(-1.4, 0.66, s * 0.71, 1.4, 0.62, s * 0.72, 0.035, 0.03, TIMBER, 4));
    body.push(pole(1.2, -0.06, s * 0.42, 4.1, -0.1, s * 0.3, 0.06, 0.04));       // draught shafts
  }
  body.push(pole(0, -0.16, -0.95, 0, -0.16, 0.95, 0.06, 0.06, TIMBER_D, 5));     // axle
  const good = wheel(0.72); xf(good, 0, -0.16, -0.9);
  const bodyGeo = merge(body.concat([good]));
  // the cart has dropped onto its broken side and nosed down onto the shafts
  xf(bodyGeo, 0, 0.82, 0, 0.27, 0, -0.11);
  const broken = wheel(0.72); xf(broken, 0.5, 0.1, 1.5, Math.PI / 2 - 0.16, 0, 0.5);
  const rnd = mulberry32(31);
  // model faces +Z: shafts were built along +X, so turn the whole thing
  const all = merge([bodyGeo, broken, stone(rnd, -0.6, 0.05, -1.3, 0.5, 0.3, 0.4)]);
  all.rotateY(-Math.PI / 2);
  return all;
}
function buildVenta() {
  const rnd = mulberry32(77), parts = [];
  /** Roofless wall from (x0,z0) to (x1,z1): ragged crown, lime-wash flaking to adobe. */
  const wall = (x0, z0, x1, z1, h, ruin, seed) => {
    const len = Math.hypot(x1 - x0, z1 - z0), segs = Math.max(2, Math.round(len / 0.9));
    const g = new THREE.BoxGeometry(len, h, 0.55, segs, 3, 1), p = g.attributes.position;
    g.translate(0, h / 2, 0);
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i);
      const crown = 1 - ruin * (0.5 + 0.5 * noise2(x * 0.45 + seed, seed * 1.7)) - (Math.abs(x) > len / 2 - 0.1 ? ruin * 0.1 : 0);
      p.setY(i, y * clamp(crown, 0.18, 1) - (y < 0.01 ? 0.4 : 0));
      p.setZ(i, p.getZ(i) * (1.18 - 0.2 * y / h) + noise2(x * 0.8 + seed, y * 0.9) * 0.05);   // battered base
    }
    xf(g, (x0 + x1) / 2, 0, (z0 + z1) / 2, 0, Math.atan2(-(z1 - z0), x1 - x0), 0);
    g.computeVertexNormals();
    parts.push(tint(g, LIME, 0.1, ADOBE, 0.3));
  };
  const W = 6.5, D = 4.2, H = 4.3;
  wall(-W, -D, W, -D, H, 0.55, 1);            // back
  wall(-W, -D, -W, D, H, 0.3, 2);             // gable (tallest, carries the roof remnant)
  wall(W, -D, W, D, H, 0.75, 3);              // far gable, mostly fallen
  wall(-W, D, -1.1, D, H, 0.35, 4);           // front, left of the door
  wall(1.1, D, W, D, H, 0.7, 5);              // front, right of the door
  wall(W, D, W + 5.5, D + 0.4, 2.2, 0.7, 6);  // corral wall
  wall(W + 5.5, D + 0.4, W + 5.8, -D, 2.0, 0.8, 7);
  // doorway arch: brick voussoirs on a semicircle + the masonry it carries
  for (let i = 0; i < 9; i++) {
    const a = (i / 8) * Math.PI, g = new THREE.BoxGeometry(0.4, 0.3, 0.62);
    xf(g, Math.cos(a) * 1.12, 2.15 + Math.sin(a) * 1.12, D, 0, 0, a + Math.PI / 2);
    parts.push(tint(g, 0xa66a48, 0.2, ADOBE, 0));
  }
  const over = new THREE.BoxGeometry(2.9, 0.7, 0.5, 3, 1, 1); xf(rough(over, 0.06, 1.5, 3), 0, 3.55, D);
  over.computeVertexNormals(); parts.push(tint(over, LIME, 0.1, ADOBE, 0));
  parts.push(pole(-1.02, 0, D, -1.0, 2.15, D, 0.12, 0.11, 0xa66a48, 4), pole(1.02, 0, D, 1.0, 2.15, D, 0.12, 0.11, 0xa66a48, 4));
  // surviving lean of roof at the tall gable: rafters + rows of terracotta tile
  for (let i = 0; i < 4; i++) parts.push(pole(-W + 0.4 + i * 1.05, H - 0.2, -D + 0.2, -W + 0.4 + i * 1.05, H - 1.75, D * 0.35, 0.07, 0.06, TIMBER_D, 4));
  for (let r = 0; r < 5; r++) {
    const wRow = 3.9 - r * 0.45 - rnd() * 0.5;
    const g = rough(new THREE.BoxGeometry(wRow, 0.09, 0.66, Math.max(2, Math.round(wRow / 0.45)), 1, 1), 0.045, 6, r);
    xf(g, -W + 0.3 + wRow / 2, H - 0.12 - r * 0.29, -D + 0.45 + r * 0.6, 0.47, 0, 0);
    g.computeVertexNormals(); parts.push(tint(g, TILE, 0.28, 0x7c4630, 0));
  }
  // hearth and chimney stack against the back wall
  const stack = new THREE.CylinderGeometry(0.5, 0.95, 5.4, 4, 3); stack.rotateY(Math.PI / 4);
  xf(rough(stack, 0.07, 1.3, 2), 2.6, 2.5, -D + 0.5); stack.computeVertexNormals();
  parts.push(tint(stack, 0xcfc6b2, 0.12, ADOBE, 0.45));
  // fallen beams, tile and adobe rubble
  parts.push(pole(-2.5, 0.15, -1.5, 3.2, 0.9, 1.0, 0.11, 0.09, TIMBER_D, 5), pole(0.5, 0.1, -2.6, 4.6, 0.2, -0.2, 0.1, 0.08, TIMBER_D, 5));
  for (let i = 0; i < 12; i++) {
    const x = (rnd() * 2 - 1) * (W + 2), z = (rnd() * 2 - 1) * (D + 1.5), t = rnd();
    parts.push(stone(rnd, x, 0.06, z, 0.35 + rnd() * 0.55, 0.16 + rnd() * 0.25, 0.3 + rnd() * 0.4, t < 0.35 ? TILE : t < 0.7 ? ADOBE : 0xcfc6b2));
  }
  return merge(parts);
}

function buildTumbleweed() {
  const parts = [], rnd = mulberry32(3);
  for (let i = 0; i < 6; i++) {
    const g = new THREE.TorusGeometry(0.42 + rnd() * 0.1, 0.014, 3, 10);
    xf(rough(g, 0.05, 5, i * 9), 0, 0, 0, rnd() * TAU, rnd() * TAU, rnd() * TAU);
    parts.push(tint(g, 0x7a6748, 0.3, 0x5a4a34, 0));
  }
  return merge(parts);
}

/** Horizon ring: ridge, village with bell tower, tiny windmills. Local frame radius = BACKDROP_R. */
function buildBackdrop() {
  const parts = [], rnd = mulberry32(1605);
  const ridgeH = (a) => 46 + 60 * noise2(a * 2.6 + 3, 1.5) + 34 * noise2(a * 7.1, 8.2)
    + 85 * Math.exp(-Math.pow((a - 0.2) / 0.16, 2)) + 70 * Math.exp(-Math.pow((a + 0.42) / 0.2, 2));
  const N = 120, pos = [], col = [];
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * TAU - Math.PI, a1 = ((i + 1) / N) * TAU - Math.PI;
    const h0 = ridgeH(a0), h1 = (i === N - 1) ? ridgeH(-Math.PI) : ridgeH(a1);
    const x0 = Math.sin(a0) * BACKDROP_R, z0 = Math.cos(a0) * BACKDROP_R, x1 = Math.sin(a1) * BACKDROP_R, z1 = Math.cos(a1) * BACKDROP_R;
    pos.push(x0, -120, z0, x1, -120, z1, x1, h1, z1, x0, -120, z0, x1, h1, z1, x0, h0, z0);
    for (let k = 0; k < 6; k++) { const top = k === 2 || k === 4 || k === 5; col.push(top ? 0.36 : 0.44, top ? 0.31 : 0.36, top ? 0.24 : 0.25); }
  }
  const ridge = new THREE.BufferGeometry();
  ridge.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  ridge.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  ridge.computeVertexNormals();
  parts.push(ridge);
  const flat = (g, hex) => {       // unshaded silhouette colour
    g = g.index ? g.toNonIndexed() : g; _c.set(hex);
    const n = g.attributes.position.count, arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { arr[i * 3] = _c.r; arr[i * 3 + 1] = _c.g; arr[i * 3 + 2] = _c.b; }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    return g;
  };
  const place = (g, a, r, y, hex) => { xf(g, Math.sin(a) * r, y, Math.cos(a) * r, 0, a, 0); parts.push(flat(g, hex)); };
  // village on its rise, around bearing 0.2 rad
  for (let i = 0; i < 26; i++) {
    const a = 0.2 + (rnd() * 2 - 1) * 0.11, y = ridgeH(a) * (0.35 + rnd() * 0.45) - 6;
    const w = 22 + rnd() * 26, h = 13 + rnd() * 12, r = BACKDROP_R - 30 - rnd() * 60;
    place(new THREE.BoxGeometry(w, h, 16), a, r, y + h / 2, rnd() < 0.8 ? 0xe9e2d2 : 0xcdbfa6);
    const roof = new THREE.CylinderGeometry(0.01, 13, 8, 4, 1); roof.rotateY(Math.PI / 4); roof.scale(w / 17, 1, 1);
    place(roof, a, r, y + h + 4, 0x8e4f38);
  }
  const ca = 0.215, cy = ridgeH(ca) * 0.78;
  place(new THREE.BoxGeometry(64, 36, 30), ca + 0.012, BACKDROP_R - 70, cy + 18, 0xe4dccb);       // nave
  place(new THREE.BoxGeometry(20, 86, 20), ca - 0.006, BACKDROP_R - 75, cy + 43, 0xece5d6);       // bell tower
  place(new THREE.BoxGeometry(11, 14, 21), ca - 0.006, BACKDROP_R - 76, cy + 70, 0x4a3f36);       // belfry opening
  const spire = new THREE.CylinderGeometry(0.01, 15, 26, 4, 1); spire.rotateY(Math.PI / 4);
  place(spire, ca - 0.006, BACKDROP_R - 75, cy + 99, 0x7d4633);
  // windmills along the ridge
  const mills = [-0.52, -0.44, -0.37, -0.29, 0.62, 0.71, 0.83, 1.6, -1.3];
  for (const a of mills) {
    const y = ridgeH(a) - 3, r = BACKDROP_R - 20, sc = 1 + rnd() * 0.25;
    place(new THREE.CylinderGeometry(9 * sc, 13 * sc, 44 * sc, 7, 1), a, r, y + 22 * sc, 0xe6dfcf);
    place(new THREE.CylinderGeometry(0.01, 11 * sc, 14 * sc, 7, 1), a, r, y + 51 * sc, 0x4b3e33);
    const rot = rnd() * 1.5;
    for (let k = 0; k < 2; k++) {
      const sail = new THREE.BoxGeometry(5 * sc, 74 * sc, 1.5); sail.rotateZ(rot + k * Math.PI / 2);
      place(sail, a, r - 16, y + 42 * sc, 0x5a4a3c);
    }
  }
  for (const g of parts) if (!g.attributes.normal) g.computeVertexNormals();
  return merge(parts.map((g) => (g.index ? g.toNonIndexed() : g)));
}

function buildBirdGeometry() {
  // +Z is forward. aWing: 0 on the body, 1 at the wing tip (drives the flap in the vertex shader).
  const P = [
    0, 0, 0.32, 0.05, 0, 0, -0.05, 0, 0,          // head / chest
    0.05, 0, 0, 0, 0, -0.34, -0.05, 0, 0,         // tail
    0.04, 0, 0.14, 0.42, 0, 0.06, 0.04, 0, -0.1,  // left inner wing
    0.42, 0, 0.06, 0.9, 0, -0.12, 0.04, 0, -0.1,  // left outer wing
    -0.04, 0, 0.14, -0.04, 0, -0.1, -0.42, 0, 0.06,
    -0.42, 0, 0.06, -0.04, 0, -0.1, -0.9, 0, -0.12,
  ];
  const Wg = [0, 0, 0, 0, 0, 0, 0, 0.5, 0, 0.5, 1, 0, 0, 0, 0.5, 0.5, 0, 1];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('aWing', new THREE.Float32BufferAttribute(Wg, 1));
  return g;
}

// --------------------------------------------------------------------------- module state
const S = {
  game: null, group: null, mat: null, meshes: {}, counts: {},
  cells: new Map(), cx: 1e9, cz: 1e9, siteCount: -1,
  obsX: 1e9, obsZ: 1e9, solids: [], perches: [],
  backdrop: null, backUniforms: null, backY: 0,
  birds: null, birdAttr: null, birdUniforms: null,
  flocks: [], crows: [], tumble: null, weeds: [],
  devil: { x: 0, z: 0, vx: 0, vz: 0, life: 0, wait: 6, acc: 0 },
  rnd: mulberry32(9001),
};
const N_FLOCK = 22, N_CROW = 10, N_WEED = 4;
const _mat = new THREE.Matrix4(), _pos = new THREE.Vector3(), _quat = new THREE.Quaternion(), _scl = new THREE.Vector3();
const _eul = new THREE.Euler(0, 0, 0, 'YXZ'), _col = new THREE.Color();
const _burstPos = new THREE.Vector3(), _burstOpts = { count: 3, dir: new THREE.Vector3(0, 1, 0), speed: 3.5, spread: 0.7, scale: 1.5 };
const _audioOpts = { pos: new THREE.Vector3(), volume: 0.5, pitch: 1.2 };

// --------------------------------------------------------------------------- placement
function nearWindmill(world, x, z, r) {
  const sites = world.windmillSites;
  if (!sites || !sites.length) return false;
  for (let i = 0; i < sites.length; i++) {
    const p = sites[i] && sites[i].pos;
    if (p && (p.x - x) * (p.x - x) + (p.z - z) * (p.z - z) < r * r) return true;
  }
  return false;
}
/** Static placement rule (windmill clearance is checked at rebuild time because sites stream in later). */
function allowed(world, x, z, roadMin) {
  // the road slopes at most ~0.31 in x per z, so pad the x distance to guarantee true clearance
  if (Math.abs(x - world.roadX(z)) < roadMin * 1.06) return false;
  return x * x + z * z > 45 * 45;
}
function item(kind, world, x, z, yaw, sx = 1, sy = 1, sz = 1, tiltX = 0, tiltZ = 0, shade = 1) {
  return { kind, x, y: world.heightAt(x, z), z, yaw, sx, sy, sz, tiltX, tiltZ, shade, r: 0, perch: false };
}

function generateCell(world, cx, cz) {
  const rnd = mulberry32((hash2(cx * 3 + world.seed, cz * 7 - 11) * 4294967296) >>> 0);
  const items = [], x0 = cx * CELL, z0 = cz * CELL;
  const px = () => x0 + rnd() * CELL, pz = () => z0 + rnd() * CELL;
  const roadYaw = (z) => Math.atan2(world.roadX(z + 4) - world.roadX(z - 4), 8);    // heading of the road

  // field boundaries: runs of wall or fence roughly parallel / square to the road
  const runs = (rnd() < 0.55 ? 1 : 0) + (rnd() < 0.2 ? 1 : 0);
  for (let r = 0; r < runs; r++) {
    const kind = rnd() < 0.72 ? 'wall' : 'fence';
    let x = px(), z = pz();
    // segment local +X maps to world (cos yaw, -sin yaw); align it with / across the road
    let yaw = -(Math.PI / 2 - roadYaw(z)) + (rnd() < 0.5 ? 0 : Math.PI / 2) + (rnd() - 0.5) * 0.3;
    const n = 7 + Math.floor(rnd() * (kind === 'wall' ? 12 : 8));
    for (let i = 0; i < n; i++) {
      yaw += (rnd() - 0.5) * 0.16;
      const dx = Math.cos(yaw), dz = -Math.sin(yaw);
      const mx = x + dx * SEG * 0.5, mz = z + dz * SEG * 0.5;
      const gap = rnd() < 0.13, end = i === 0 || i === n - 1;
      if (!gap && allowed(world, mx, mz, 6.5)) {
        const low = end || rnd() < 0.15 ? 0.5 + rnd() * 0.25 : 0.9 + rnd() * 0.3;
        const it = item(kind, world, mx, mz, yaw + (rnd() < 0.5 ? Math.PI : 0), 1.02, kind === 'wall' ? low : 1, 0.9 + rnd() * 0.3,
          0, kind === 'fence' ? (rnd() - 0.5) * 0.12 : 0, 0.85 + rnd() * 0.25);
        // follow the slope along the run
        it.tiltZ += Math.atan2(world.heightAt(mx + dx, mz + dz) - world.heightAt(mx - dx, mz - dz), 2) * (Math.cos(it.yaw - yaw) > 0 ? 1 : -1);
        it.r = kind === 'wall' ? 0.85 : 0.5;
        it.perch = kind === 'wall' && low > 0.85 && rnd() < 0.16;
        items.push(it);
      }
      x += dx * SEG; z += dz * SEG;
    }
  }
  // stubble field with stooks in ragged rows
  if (rnd() < 0.34) {
    const bx = px(), bz = pz(), fyaw = rnd() * TAU, rows = 2 + Math.floor(rnd() * 2), cols = 3 + Math.floor(rnd() * 3);
    for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
      if (rnd() < 0.15) continue;
      const lx = (j - cols / 2) * 7 + rnd() * 1.5, lz = (i - rows / 2) * 9 + rnd() * 1.5;
      const x = bx + lx * Math.cos(fyaw) + lz * Math.sin(fyaw), z = bz - lx * Math.sin(fyaw) + lz * Math.cos(fyaw);
      if (!allowed(world, x, z, 7)) continue;
      const s = 0.85 + rnd() * 0.35;
      items.push(item('stook', world, x, z, rnd() * TAU, s, s * (0.9 + rnd() * 0.2), s, (rnd() - 0.5) * 0.1, (rnd() - 0.5) * 0.1, 0.85 + rnd() * 0.25));
    }
  }
  if (rnd() < 0.3) {
    const bx = px(), bz = pz(), n = 1 + Math.floor(rnd() * 3);
    for (let i = 0; i < n; i++) {
      const x = bx + (rnd() - 0.5) * 16, z = bz + (rnd() - 0.5) * 16;
      if (!allowed(world, x, z, 9)) continue;
      const s = 0.8 + rnd() * 0.5, it = item('haystack', world, x, z, rnd() * TAU, s, s * (0.85 + rnd() * 0.3), s, 0, (rnd() - 0.5) * 0.08, 0.85 + rnd() * 0.25);
      it.r = 1.7 * s; items.push(it);
    }
  }
  if (rnd() < 0.09) {
    const x = px(), z = pz();
    if (allowed(world, x, z, 9)) { const it = item('well', world, x, z, rnd() * TAU); it.r = 1.3; items.push(it); }
  }
  if (rnd() < 0.09) {
    const z = pz(), side = rnd() < 0.5 ? -1 : 1, x = world.roadX(z) + side * (9 + rnd() * 14);
    if (allowed(world, x, z, 8) && x >= x0 - 20 && x < x0 + CELL + 20) { const it = item('cart', world, x, z, rnd() * TAU); it.r = 1.8; items.push(it); }
  }
  // roadside markers and the venta are keyed on distance along the road so they recur at long intervals
  const inCell = (x) => x >= x0 && x < x0 + CELL;
  for (let k = Math.ceil((z0 - 90) / 210); k * 210 + 90 < z0 + CELL; k++) {
    const z = k * 210 + 90, h = hash2(k, 17), side = h < 0.5 ? -1 : 1, x = world.roadX(z) + side * (3.9 + h * 0.8);
    if (!inCell(x) || x * x + z * z < 45 * 45) continue;
    const kind = k % 5 === 2 ? 'cross' : k % 3 === 1 ? 'signpost' : 'milestone';
    const off = kind === 'cross' ? side * 1.6 : 0;
    const it = item(kind, world, x + off, z, roadYaw(z) + (side > 0 ? -Math.PI / 2 : Math.PI / 2) + (h - 0.5) * 0.5, 1, 1, 1, 0, kind === 'cross' ? 0 : (h - 0.5) * 0.2);
    it.r = kind === 'cross' ? 1.0 : 0.35; items.push(it);
  }
  for (let k = Math.ceil((z0 - 420) / 760); k * 760 + 420 < z0 + CELL; k++) {
    const h = hash2(k, 91), z = k * 760 + 420 + (h - 0.5) * 240;
    if (z < z0 || z >= z0 + CELL) continue;
    const side = hash2(k, 5) < 0.5 ? -1 : 1, x = world.roadX(z) + side * (19 + h * 6);
    if (!inCell(x) || x * x + z * z < 70 * 70) continue;
    // door (+Z of the model) looks back at the road
    const it = item('venta', world, x, z, roadYaw(z) + (side > 0 ? -Math.PI / 2 : Math.PI / 2) + (h - 0.5) * 0.3);
    it.y -= 0.15; it.r = 8; items.push(it);
  }
  return items;
}

/** Push solid circles for one item (walls: two circles along the run; venta: corners + wall mids). */
function addSolids(it, out) {
  const c = Math.cos(it.yaw), s = Math.sin(it.yaw);
  if (it.kind === 'fence') return;                 // low rails: a galloping horse clears them — never stall a charge
  if (it.kind === 'wall') {
    out.push({ x: it.x + c * 0.75, z: it.z - s * 0.75, r: it.r, owner: 'props' }, { x: it.x - c * 0.75, z: it.z + s * 0.75, r: it.r, owner: 'props' });
  } else if (it.kind === 'venta') {
    const pts = [[-6.5, -4.2], [0, -4.2], [6.5, -4.2], [-6.5, 0], [6.5, 0], [-6.5, 4.2], [-3.6, 4.2], [3.6, 4.2], [6.5, 4.2], [12, 4.4]];
    for (const p of pts) out.push({ x: it.x + p[0] * c + p[1] * s, z: it.z - p[0] * s + p[1] * c, r: 1.5, owner: 'props' });
  } else if (it.r > 0 && it.kind !== 'stook') {
    out.push({ x: it.x, z: it.z, r: it.r, owner: 'props' });
  }
}

function rebuild(game, force) {
  const world = game.world, p = game.player.pos;
  const fx = Math.sin(game.player.yaw) * LOOKAHEAD, fz = Math.cos(game.player.yaw) * LOOKAHEAD;
  const cx = Math.floor((p.x + fx) / CELL), cz = Math.floor((p.z + fz) / CELL);
  const sites = world.windmillSites ? world.windmillSites.length : 0;
  if (!force && cx === S.cx && cz === S.cz && sites === S.siteCount) return false;
  S.cx = cx; S.cz = cz; S.siteCount = sites;
  // stream cells
  for (const key of S.cells.keys()) {
    const c = S.cells.get(key);
    if (Math.abs(c.cx - cx) > RADIUS || Math.abs(c.cz - cz) > RADIUS) S.cells.delete(key);
  }
  for (let i = -RADIUS; i <= RADIUS; i++) for (let j = -RADIUS; j <= RADIUS; j++) {
    const key = (cx + i) + ',' + (cz + j);
    if (!S.cells.has(key)) S.cells.set(key, { cx: cx + i, cz: cz + j, items: generateCell(world, cx + i, cz + j) });
  }
  // write instance buffers
  for (const k of KINDS) S.counts[k] = 0;
  S.perches.length = 0;
  for (const c of S.cells.values()) {
    for (const it of c.items) {
      const mesh = S.meshes[it.kind], n = S.counts[it.kind];
      if (n >= CAPS[it.kind]) { it.live = false; continue; }   // not drawn => must not stay solid / perchable
      it.live = !nearWindmill(world, it.x, it.z, it.kind === 'venta' ? 42 : 30);
      if (!it.live) continue;
      _eul.set(it.tiltX, it.yaw, it.tiltZ);
      _mat.compose(_pos.set(it.x, it.y, it.z), _quat.setFromEuler(_eul), _scl.set(it.sx, it.sy, it.sz));
      mesh.setMatrixAt(n, _mat);
      mesh.setColorAt(n, _col.setRGB(it.shade * 1.02, it.shade, it.shade * 0.96));
      S.counts[it.kind] = n + 1;
      if (it.perch) S.perches.push(it);
    }
  }
  for (const k of KINDS) {
    const mesh = S.meshes[k];
    mesh.count = S.counts[k];
    mesh.visible = mesh.count > 0;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
  }
  S.obsX = 1e9;       // force an obstacle refresh
  assignPerches(game);
  return true;
}

/** Keep only solids within reach of the rider in game.world.obstacles; refreshed when the rider has moved. */
function refreshObstacles(game) {
  const p = game.player.pos;
  if ((p.x - S.obsX) * (p.x - S.obsX) + (p.z - S.obsZ) * (p.z - S.obsZ) < 28 * 28) return;
  S.obsX = p.x; S.obsZ = p.z;
  const obs = game.world.obstacles;
  if (!obs) return;
  let w = 0;
  for (let i = 0; i < obs.length; i++) if (obs[i].owner !== 'props') obs[w++] = obs[i];
  obs.length = w;
  S.solids.length = 0;
  for (const c of S.cells.values()) {
    for (const it of c.items) {
      if (!it.live || it.r <= 0) continue;
      const d = (it.x - p.x) * (it.x - p.x) + (it.z - p.z) * (it.z - p.z), reach = 95 + it.r;
      if (d < reach * reach) addSolids(it, S.solids);
    }
  }
  for (let i = 0; i < S.solids.length; i++) obs.push(S.solids[i]);
}

// --------------------------------------------------------------------------- birds
function setBird(i, x, y, z, yaw, pitch, roll, scale) {
  _eul.set(pitch, yaw, roll);
  _mat.compose(_pos.set(x, y, z), _quat.setFromEuler(_eul), _scl.set(scale, scale, scale));
  S.birds.setMatrixAt(i, _mat);
}
/** Send idle crows to wall perches (only ones the rider is not right next to). */
function assignPerches(game) {
  const p = game.player.pos;
  let next = 0;
  for (let i = 0; i < S.crows.length; i++) {
    const c = S.crows[i];
    if (c.state === 0 && c.perch && c.perch.live && S.perches.indexOf(c.perch) >= 0) continue;
    if (c.state === 1 || c.state === 2) continue;
    c.perch = null; c.state = 3;
    while (next < S.perches.length) {
      const it = S.perches[next++];
      const d2 = (it.x - p.x) * (it.x - p.x) + (it.z - p.z) * (it.z - p.z);
      let taken = false;
      for (let j = 0; j < S.crows.length; j++) if (S.crows[j].perch === it) taken = true;
      if (taken || d2 < 45 * 45) continue;
      c.perch = it; c.state = 0;
      c.x = it.x + Math.cos(it.yaw) * (c.seed - 0.5) * 1.6; c.z = it.z - Math.sin(it.yaw) * (c.seed - 0.5) * 1.6;
      c.y = it.y + 1.0 * it.sy + 0.04; c.yaw = c.seed * TAU;
      break;
    }
  }
}
function findGiant(game) {
  let best = null, bd = 1e12;
  const p = game.player.pos, list = game.enemies;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || !e.alive || e.type !== 'giant' || !e.pos) continue;
    const d = (e.pos.x - p.x) * (e.pos.x - p.x) + (e.pos.z - p.z) * (e.pos.z - p.z);
    if (d < bd) { bd = d; best = e; }
  }
  return best;
}

function updateBirds(dt, game) {
  const t = game.time, p = game.player.pos, world = game.world, attr = S.birdAttr;
  const fwdX = Math.sin(game.player.yaw), fwdZ = Math.cos(game.player.yaw);
  let idx = 0;
  // wheeling flocks: each bird rides its own ellipse around a slowly re-seated centre
  for (let f = 0; f < S.flocks.length; f++) {
    const F = S.flocks[f];
    const tx = p.x + fwdX * F.ahead + fwdZ * F.side, tz = p.z + fwdZ * F.ahead - fwdX * F.side;
    // snap on first use / after a teleport, otherwise trail the rider loosely
    if (F.x === null || Math.abs(F.x - tx) + Math.abs(F.z - tz) > 500) { F.x = tx; F.z = tz; }
    F.x = damp(F.x, tx, 0.45, dt); F.z = damp(F.z, tz, 0.45, dt);
    F.y = damp(F.y, p.y + F.alt, 0.3, dt);
    for (let i = 0; i < F.n; i++, idx++) {
      const h = hash2(idx, 3), h2 = hash2(idx, 9);
      const a = t * F.w * (0.85 + h * 0.3) + h * TAU + f * 2;
      const R = F.r * (0.55 + h2 * 0.75), ecc = 0.6 + h * 0.3;
      const x = F.x + Math.cos(a) * R, z = F.z + Math.sin(a) * R * ecc;
      const y = F.y + Math.sin(a * 2.0 + h * 9) * 3.5 + (h2 - 0.5) * 9;
      const vx = -Math.sin(a) * F.w, vz = Math.cos(a) * ecc * F.w;
      setBird(idx, x, y, z, Math.atan2(vx, vz), -Math.cos(a * 2.0 + h * 9) * 0.15, (F.w > 0 ? -0.45 : 0.45), 1.0 + h * 0.4);
    }
  }
  // crows
  const giant = world.madness > 0.5 ? findGiant(game) : null;
  for (let i = 0; i < S.crows.length; i++, idx++) {
    const c = S.crows[i];
    let flap = 1, scale = 1;
    if (giant && c.state !== 2 && (c.state !== 0 || world.madness > 0.7)) {
      if (c.state === 3) { c.x = giant.pos.x + (c.seed - 0.5) * 240; c.z = giant.pos.z + 160; c.y = giant.pos.y + 70; }
      c.state = 2; c.perch = null;
    }
    if (c.state === 0) {                                   // perched: idle head-bob, flush when the rider is close
      const it = c.perch;
      const d2 = (c.x - p.x) * (c.x - p.x) + (c.z - p.z) * (c.z - p.z);
      flap = 0; scale = 1;
      if (!it || !it.live) c.state = 3;
      else if (d2 < 18 * 18 && game.state === 'playing') {
        c.state = 1; c.t = 0; c.perch = null;
        const d = Math.sqrt(d2) || 1;
        c.vx = (c.x - p.x) / d + (c.seed - 0.5) * 0.8; c.vz = (c.z - p.z) / d + (hash2(i, game.frame) - 0.5) * 0.8;
        _audioOpts.pos.set(c.x, c.y, c.z); _audioOpts.pitch = 1.1 + c.seed * 0.5;
        game.audio.play('whoosh', _audioOpts);
      }
      setBird(idx, c.x, c.y + 0.1, c.z, c.yaw + Math.sin(t * 0.7 + c.seed * 20) * 0.4, -0.5, 0, 1);
    } else if (c.state === 1) {                            // flushed: explosive climb, then a long glide away
      c.t += dt;
      const sp = 3 + 9 * smoothstep(0, 1.2, c.t), climb = 4.5 * (1 - smoothstep(1.5, 5, c.t)) + 0.6;
      const wob = Math.sin(c.t * 1.3 + c.seed * 10) * 0.5;
      const hx = c.vx + c.vz * wob * 0.3, hz = c.vz - c.vx * wob * 0.3;
      c.x += hx * sp * dt; c.z += hz * sp * dt; c.y += climb * dt;
      c.yaw = Math.atan2(hx, hz);
      flap = 1.5 - 0.6 * smoothstep(1, 4, c.t);
      setBird(idx, c.x, c.y, c.z, c.yaw, -0.35 * (1 - smoothstep(0, 3, c.t)), wob * 0.4, 1);
      if (c.t > 14) c.state = 3;
    } else if (c.state === 2) {                            // ominous wheel above the giant
      if (!giant) { c.state = 1; c.t = 3; c.vx = Math.sin(c.yaw); c.vz = Math.cos(c.yaw); }
      else {
        const a = t * (0.5 + c.seed * 0.25) * (i % 2 ? 1 : -1) + c.seed * TAU;
        const R = (giant.radius || 4) + 7 + c.seed * 9, H = (giant.height || 20) + 5 + c.seed * 7;
        const tx = giant.pos.x + Math.cos(a) * R, tz = giant.pos.z + Math.sin(a) * R, ty = giant.pos.y + H + Math.sin(a * 3) * 1.5;
        const dx = tx - c.x, dy = ty - c.y, dz = tz - c.z, d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        const step = Math.min(d, 26 * dt);
        c.x += dx / d * step; c.y += dy / d * step; c.z += dz / d * step;
        // heading: toward the slot while gathering, along the orbit tangent once on station
        const dir = i % 2 ? 1 : -1, k = clamp01(d / 6);
        const hx = dx / d * k - Math.sin(a) * dir * (1 - k), hz = dz / d * k + Math.cos(a) * dir * (1 - k);
        c.yaw = Math.atan2(hx, hz);
        flap = 0.7; scale = 1.25;
        setBird(idx, c.x, c.y, c.z, c.yaw, 0, -dir * 0.5 * (1 - k), scale);
      }
    }
    if (c.state === 3) { flap = 0; setBird(idx, 0, -500, 0, 0, 0, 0, 0.001); }     // parked until a perch frees up
    if (attr.getY(idx) !== flap) { attr.setY(idx, flap); attr.needsUpdate = true; }
  }
  S.birds.instanceMatrix.needsUpdate = true;
  S.birdUniforms.uTime.value = t;
  S.birdUniforms.uFog.value.copy(world.fogColor);
  S.birdUniforms.uDark.value = 1 - world.madness * 0.6;
}

// --------------------------------------------------------------------------- tumbleweeds + dust devil
function respawnWeed(w, game, far) {
  const p = game.player.pos, wind = game.world.wind, wl = Math.hypot(wind.x, wind.y) || 1;
  const ux = wind.x / wl, uz = wind.y / wl, rnd = S.rnd;
  // start upwind of a point ahead of the rider so it rolls across the view
  const ahead = 25 + rnd() * 70, lat = (far ? 50 + rnd() * 40 : 20 + rnd() * 70);
  w.x = p.x + Math.sin(game.player.yaw) * ahead - ux * lat + (rnd() - 0.5) * 30;
  w.z = p.z + Math.cos(game.player.yaw) * ahead - uz * lat + (rnd() - 0.5) * 30;
  w.speed = 3.5 + rnd() * 3.5; w.size = 0.7 + rnd() * 0.7; w.hop = rnd() * TAU; w.roll = 0; w.wait = far ? rnd() * 14 : 0;
}
function updateWeeds(dt, game) {
  const world = game.world, p = game.player.pos, wl = Math.hypot(world.wind.x, world.wind.y) || 1;
  const ux = world.wind.x / wl, uz = world.wind.y / wl, gust = 0.75 + 0.5 * noise2(game.time * 0.3, 4.2) + world.madness * 0.8;
  for (let i = 0; i < S.weeds.length; i++) {
    const w = S.weeds[i];
    if (w.wait > 0) { w.wait -= dt; _mat.makeScale(0, 0, 0); S.tumble.setMatrixAt(i, _mat); continue; }
    const v = w.speed * gust * clamp(wl, 0.5, 1.5);
    w.x += ux * v * dt; w.z += uz * v * dt;
    w.hop += dt * v * 0.9; w.roll += dt * v / (0.5 * w.size);
    const bounce = Math.abs(Math.sin(w.hop)) * 0.55 * w.size * (0.5 + 0.5 * noise2(w.hop * 0.3, i));
    // roll about the horizontal axis square to the wind
    _pos.set(uz, 0, -ux);
    _quat.setFromAxisAngle(_pos, w.roll);
    _mat.compose(_pos.set(w.x, world.heightAt(w.x, w.z) + 0.5 * w.size + bounce, w.z), _quat, _scl.set(w.size, w.size * 0.92, w.size));
    S.tumble.setMatrixAt(i, _mat);
    const dx = w.x - p.x, dz = w.z - p.z;
    if (dx * dx + dz * dz > 130 * 130) respawnWeed(w, game, true);
  }
  S.tumble.instanceMatrix.needsUpdate = true;

  // dust devil: a wandering column of dust bursts
  const d = S.devil;
  if (d.life <= 0) {
    d.wait -= dt;
    if (d.wait <= 0 && dt > 0) {
      const rnd = S.rnd, a = game.player.yaw + (rnd() - 0.5) * 1.6, r = 45 + rnd() * 50;
      d.x = p.x + Math.sin(a) * r; d.z = p.z + Math.cos(a) * r;
      d.vx = ux * 2.5 + (rnd() - 0.5) * 2; d.vz = uz * 2.5 + (rnd() - 0.5) * 2;
      d.life = 9 + rnd() * 6; d.wait = 16 + rnd() * 22 - world.madness * 10;
    }
  } else {
    d.life -= dt; d.acc += dt;
    const sway = noise2(game.time * 0.6, 1.3);
    d.x += (d.vx + d.vz * sway * 0.6) * dt; d.z += (d.vz - d.vx * sway * 0.6) * dt;
    if (d.acc > 0.11) {
      d.acc = 0;
      const a = game.time * 6.5, h = (game.frame % 5) * 1.1;
      _burstPos.set(d.x + Math.cos(a) * (0.5 + h * 0.25), world.heightAt(d.x, d.z) + 0.2 + h, d.z + Math.sin(a) * (0.5 + h * 0.25));
      _burstOpts.dir.set(-Math.sin(a) * 0.5, 1, Math.cos(a) * 0.5);
      game.fx.burst('dust', _burstPos, _burstOpts);
    }
  }
}

// --------------------------------------------------------------------------- backdrop
function updateBackdrop(dt, game) {
  const p = game.player.pos, world = game.world, u = S.backUniforms;
  const far = game.camera ? game.camera.far : 6000, sc = Math.min(1, (far * 0.85) / (BACKDROP_R + 150));
  // rides with the rider in XZ (so it can never pop) and eases after the rider's altitude
  S.backY = damp(S.backY, p.y, 0.5, dt);
  S.backdrop.position.set(p.x, S.backY - 14 * sc, p.z);
  S.backdrop.scale.setScalar(sc);
  u.uFog.value.copy(world.fogColor);
  u.uSun.value.copy(world.sunColor);
  u.uSunDir.value.copy(world.sunDir);
  u.uMad.value = world.madness;
}

// --------------------------------------------------------------------------- module
function applyShadows(game) {
  const on = game.quality.tier === 2 && game.quality.shadowSize > 0;
  for (const k of KINDS) { S.meshes[k].castShadow = on && !!SHADOW_KINDS[k]; S.meshes[k].receiveShadow = game.quality.shadowSize > 0; }
}
function resetAmbient(game) {
  for (let i = 0; i < S.crows.length; i++) { const c = S.crows[i]; c.state = 3; c.perch = null; }
  for (let i = 0; i < S.flocks.length; i++) S.flocks[i].x = null;
  for (let i = 0; i < S.weeds.length; i++) { respawnWeed(S.weeds[i], game, false); S.weeds[i].wait = i * 3; }
  S.devil.life = 0; S.devil.wait = 7;
  S.backY = game.player.pos.y;
  S.cx = 1e9;          // forces a full rebuild (and perch assignment) next update
}

/** Nearest generated instance of a kind; widens the search ring by ring if none is streamed in. */
function findNearest(game, kind) {
  const p = game.player.pos, world = game.world;
  let best = null, bd = 1e18;
  const pcx = Math.floor(p.x / CELL), pcz = Math.floor(p.z / CELL);
  for (let ring = 0; ring <= 14 && !best; ring++) {
    for (let i = -ring; i <= ring; i++) for (let j = -ring; j <= ring; j++) {
      if (Math.max(Math.abs(i), Math.abs(j)) !== ring) continue;
      for (const it of generateCell(world, pcx + i, pcz + j)) {
        if (it.kind !== kind || nearWindmill(world, it.x, it.z, 30)) continue;
        const d = (it.x - p.x) * (it.x - p.x) + (it.z - p.z) * (it.z - p.z);
        if (d < bd) { bd = d; best = it; }
      }
    }
  }
  return best;
}

export default {
  name: 'props',

  init(game) {
    S.game = game;
    const group = S.group = new THREE.Group();
    group.name = 'props';
    game.scene.add(group);

    // one shared, weathered, matte material for every static prop
    S.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.94, metalness: 0 });
    const builders = { wall: buildWall, fence: buildFence, haystack: buildHaystack, stook: buildStook, milestone: buildMilestone,
      signpost: buildSignpost, cross: buildCross, well: buildWell, cart: buildCart, venta: buildVenta };
    for (const k of KINDS) {
      const mesh = new THREE.InstancedMesh(builders[k](), S.mat, CAPS[k]);
      mesh.name = 'props:' + k; mesh.count = 0; mesh.visible = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.setColorAt(0, _col.setRGB(1, 1, 1));
      S.meshes[k] = mesh; S.counts[k] = 0;
      group.add(mesh);
    }
    applyShadows(game);

    // horizon backdrop: unlit silhouette, hazed toward the fog colour by hand (scene fog would swallow it whole)
    S.backUniforms = { uFog: { value: new THREE.Color() }, uSun: { value: new THREE.Color(1, 0.82, 0.6) }, uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uMad: { value: 0 } };
    const backMat = new THREE.ShaderMaterial({
      uniforms: S.backUniforms, vertexColors: true, fog: false,
      vertexShader: /* glsl */ `
        varying vec3 vCol; varying vec3 vN; varying float vY;
        void main(){ vCol = color; vN = normal; vY = position.y;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uFog, uSun, uSunDir; uniform float uMad;
        varying vec3 vCol; varying vec3 vN; varying float vY;
        void main(){
          float lit = 0.55 + 0.45 * clamp(dot(normalize(vN), uSunDir) * 0.8 + 0.35, 0.0, 1.0);
          vec3 c = vCol * mix(vec3(1.0), uSun, 0.6) * lit;
          c = mix(c, c * vec3(0.5, 0.3, 0.26), uMad);                    // the vision: charred, blood-lit horizon
          float haze = mix(0.86, 0.5, smoothstep(-20.0, 170.0, vY));     // thicker haze hugging the ground
          gl_FragColor = vec4(mix(c, uFog, haze - uMad * 0.1), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    S.backdrop = new THREE.Mesh(buildBackdrop(), backMat);
    S.backdrop.name = 'props:backdrop'; S.backdrop.frustumCulled = false; S.backdrop.renderOrder = -5;
    group.add(S.backdrop);

    // birds: flocks + crows in one instanced draw; aBird = (phase, flap amount, flap rate)
    const birdGeo = buildBirdGeometry(), total = N_FLOCK + N_CROW;
    const aBird = new Float32Array(total * 3);
    for (let i = 0; i < total; i++) { aBird[i * 3] = hash2(i, 41) * TAU; aBird[i * 3 + 1] = i < N_FLOCK ? 1 : 0; aBird[i * 3 + 2] = i < N_FLOCK ? 13 + hash2(i, 2) * 4 : 8.5; }
    S.birdAttr = new THREE.InstancedBufferAttribute(aBird, 3);
    S.birdAttr.setUsage(THREE.DynamicDrawUsage);
    birdGeo.setAttribute('aBird', S.birdAttr);
    S.birdUniforms = { uTime: { value: 0 }, uFog: { value: new THREE.Color() }, uDark: { value: 1 } };
    const birdMat = new THREE.ShaderMaterial({
      uniforms: S.birdUniforms, side: THREE.DoubleSide, fog: false,
      vertexShader: /* glsl */ `
        attribute float aWing; attribute vec3 aBird; uniform float uTime;
        varying float vDepth; varying float vWing;
        void main(){
          vec3 p = position;
          // wing beat: quick downstroke, slower recovery; tips lag the roots; folded when perched (flap = 0)
          float ph = uTime * aBird.z + aBird.x;
          float beat = sin(ph - aWing * 0.9) + 0.3 * sin(2.0 * ph);
          p.y += aWing * (beat * 0.42 * aBird.y + 0.06);
          p.x *= 1.0 - aWing * (0.22 * abs(beat) * aBird.y + (1.0 - min(aBird.y, 1.0)) * 0.72);
          p.z -= aWing * (1.0 - min(aBird.y, 1.0)) * 0.18;
          vec4 mv = modelViewMatrix * instanceMatrix * vec4(p, 1.0);
          vDepth = -mv.z; vWing = aWing;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uFog; uniform float uDark; varying float vDepth; varying float vWing;
        void main(){
          vec3 c = mix(vec3(0.075, 0.068, 0.062), vec3(0.03, 0.028, 0.028), vWing) * uDark;
          gl_FragColor = vec4(mix(c, uFog, 0.75 * smoothstep(40.0, 700.0, vDepth)), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    S.birds = new THREE.InstancedMesh(birdGeo, birdMat, total);
    S.birds.name = 'props:birds'; S.birds.frustumCulled = false;
    S.birds.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.add(S.birds);
    S.flocks = [
      { n: 13, x: null, z: 0, y: 30, ahead: 115, side: 40, alt: 27, r: 30, w: 0.36 },
      { n: N_FLOCK - 13, x: null, z: 0, y: 55, ahead: 260, side: -90, alt: 56, r: 46, w: -0.24 },
    ];
    for (let i = 0; i < N_CROW; i++) S.crows.push({ state: 3, perch: null, x: 0, y: -500, z: 0, yaw: 0, vx: 0, vz: 1, t: 0, seed: hash2(i, 77) });

    // tumbleweeds
    const weedMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0, side: THREE.DoubleSide });
    S.tumble = new THREE.InstancedMesh(buildTumbleweed(), weedMat, N_WEED);
    S.tumble.name = 'props:tumbleweed'; S.tumble.frustumCulled = false;
    S.tumble.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.add(S.tumble);
    for (let i = 0; i < N_WEED; i++) S.weeds.push({ x: 0, z: 0, speed: 4, size: 1, hop: 0, roll: 0, wait: 0 });

    resetAmbient(game);
    game.events.on('run:start', () => resetAmbient(game));
    game.events.on('quality', () => applyShadows(game));

    game.debug.propKinds = KINDS.slice();
    /** Teleport the player next to the nearest instance of a kind ('wall', 'venta', 'well', ...). Returns the item or null. */
    game.debug.gotoProp = (kind) => {
      const it = findNearest(game, kind);
      if (!it) return null;
      const d = kind === 'venta' ? 17 : kind === 'wall' || kind === 'fence' ? 8 : 6.5;
      // stand on the model's +Z side (its front), looking back at it
      const ax = Math.sin(it.yaw), az = Math.cos(it.yaw), pl = game.player;
      // ...and a little to one side, so the chase camera sees the prop past the rider
      pl.pos.set(it.x + ax * d + az * 3, 0, it.z + az * d - ax * 3);
      pl.pos.y = game.world.heightAt(pl.pos.x, pl.pos.z);
      pl.yaw = Math.atan2(-ax, -az); pl.speed = 0;
      S.cx = 1e9;
      return { kind: it.kind, x: it.x, y: it.y, z: it.z, yaw: it.yaw };
    };
  },

  update(dt, game) {
    if (!S.group) return;
    rebuild(game, false);
    refreshObstacles(game);
    updateBackdrop(dt, game);
    updateBirds(dt, game);
    updateWeeds(dt, game);
  },
};
