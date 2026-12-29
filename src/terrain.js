/**
 * TERRAIN — the ground of La Mancha.
 *
 * Geometry: four camera-centred nested grids (2 m / 6 m / 18 m / 54 m cells, 96x96 cells each, reaching
 * ~2.6 km). Every level is a FULL grid whose vertices sit on a world lattice (multiples of its cell size),
 * so nothing swims. Coarser levels simply continue underneath finer ones (pushed back with polygon
 * offset): because all shading is a pure function of world position, the overlap is invisible and there
 * can be no cracks. Re-centring is double-buffered and amortised: heights for the new centre are sampled
 * a few rows per frame into a scratch grid, written to the hidden twin mesh, then the twins swap.
 *
 * Material: MeshStandardMaterial + onBeforeCompile, world-space procedural patchwork (voronoi parcels from
 * a small lookup texture that the JS side reads too, so groundColorAt / surfaceAt agree with the shader).
 */
import * as THREE from './three.js';
import { clamp01, fbm2, mulberry32, smoothstep } from './util.js';
import { heightAt, roadX, normalAt } from './game.js';

const N = 96;                      // cells per side of every level
const N1 = N + 1;                  // vertices per side
const HS = N + 3;                  // scratch height samples per side (one extra lattice ring for normals)
const CELLS = [2, 6, 18, 54];      // metres per cell, per level
// Coarse levels continue UNDER finer ones, but a coarse lattice cuts across hollows and the road cut, so it
// measurably pokes ABOVE the true ground (6 m: 8 cm, 18 m: 0.6 m, 54 m: 1.5 m near the rider) and buries
// hooves / grass. Sink each coarse level by its worst-case error; the step at a LOD edge is < 2 px.
const SINK = [0, 0.12, 0.7, 2.0];
const ROWS_PER_FRAME = 8;          // height rows sampled per frame while a level re-centres
const PSIZE = 190;                 // mean field parcel size (m)
const PGRID = 64;                  // parcel lookup table is PGRID x PGRID, wraps every ~12 km

// Linear-space albedos (Castilla, late summer).
const C_STUBBLE = [0.50, 0.36, 0.14];
const C_PLOUGH = [0.17, 0.095, 0.05];
const C_SCRUB = [0.20, 0.19, 0.10];
const C_DUST = [0.55, 0.44, 0.27];
const C_ROCK = [0.36, 0.24, 0.13];
const C_ROAD = [0.60, 0.48, 0.31];
const C_VERGE = [0.24, 0.18, 0.10];

const levels = [];
const uniforms = { uMad: { value: 0 }, uParcels: { value: null } };
let parcelData = null;
let ready = false;
const _parcel = { type: 0, angle: 0, edge: 0 };
const _nrm = new THREE.Vector3();
const _col = new THREE.Color();

// --------------------------------------------------------------------------- parcels (shared by JS + GLSL)
function buildParcelTable(seed) {
  const rnd = mulberry32(seed ^ 0x5eed);
  const data = new Uint8Array(PGRID * PGRID * 4);
  for (let i = 0; i < PGRID * PGRID; i++) {
    data[i * 4] = Math.floor(rnd() * 256);       // jitter x
    data[i * 4 + 1] = Math.floor(rnd() * 256);   // jitter z
    data[i * 4 + 2] = Math.floor(rnd() * 256);   // crop type selector
    data[i * 4 + 3] = Math.floor(rnd() * 256);   // row direction
  }
  const tex = new THREE.DataTexture(data, PGRID, PGRID, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.magFilter = tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  parcelData = data;
  return tex;
}

/** Nearest voronoi parcel at (x, z): fills _parcel {type 0..1, angle 0..1, edge metres to the boundary}. */
function parcelAt(x, z) {
  const gx = x / PSIZE, gz = z / PSIZE;
  const cx = Math.floor(gx), cz = Math.floor(gz);
  let d1 = 1e9, d2 = 1e9, best = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const ix = cx + i, iz = cz + j;
      const k = ((((iz % PGRID) + PGRID) % PGRID) * PGRID + (((ix % PGRID) + PGRID) % PGRID)) * 4;
      const qx = ix + 0.15 + (parcelData[k] / 255) * 0.7;
      const qz = iz + 0.15 + (parcelData[k + 1] / 255) * 0.7;
      const d = Math.hypot(gx - qx, gz - qz);
      if (d < d1) { d2 = d1; d1 = d; best = k; } else if (d < d2) d2 = d;
    }
  }
  _parcel.type = parcelData[best + 2] / 255;
  _parcel.angle = parcelData[best + 3] / 255;
  _parcel.edge = (d2 - d1) * PSIZE;
  return _parcel;
}

function roadDist(x, z) {
  // perpendicular-ish distance: |dx| corrected by the road's local slope dX/dZ
  const slope = 34 * 0.0043 * Math.cos(z * 0.0043) + 13 * 0.0127 * Math.cos(z * 0.0127 + 1.7);
  return Math.abs(x - roadX(z)) / Math.sqrt(1 + slope * slope);
}

function rockAmount(x, z, h) {
  const n = normalAt(x, z, _nrm);
  return clamp01(1 - smoothstep(0.80, 0.93, n.y) + smoothstep(14, 30, h));
}

function groundColorAt(x, z, out = _col) {
  const h = heightAt(x, z);
  const p = parcelAt(x, z);
  let c = p.type < 0.45 ? C_STUBBLE : p.type < 0.67 ? C_PLOUGH : p.type < 0.87 ? C_SCRUB : C_DUST;
  let r = c[0], g = c[1], b = c[2];
  const border = 1 - smoothstep(1.5, 4.5, p.edge);
  r += (C_VERGE[0] - r) * border * 0.8; g += (C_VERGE[1] - g) * border * 0.8; b += (C_VERGE[2] - b) * border * 0.8;
  const rock = rockAmount(x, z, h);
  r += (C_ROCK[0] - r) * rock; g += (C_ROCK[1] - g) * rock; b += (C_ROCK[2] - b) * rock;
  const rd = roadDist(x, z);
  const verge = 1 - smoothstep(3.0, 6.5, rd);
  r += (C_VERGE[0] - r) * verge * 0.7; g += (C_VERGE[1] - g) * verge * 0.7; b += (C_VERGE[2] - b) * verge * 0.7;
  const road = 1 - smoothstep(2.0, 3.3, rd);
  r += (C_ROAD[0] - r) * road; g += (C_ROAD[1] - g) * road; b += (C_ROAD[2] - b) * road;
  const macro = 1 + fbm2(x * 0.017, z * 0.017, 3) * 0.16;
  return out.setRGB(r * macro, g * macro, b * macro);
}

function surfaceAt(x, z) {
  if (roadDist(x, z) < 2.6) return 'road';
  if (rockAmount(x, z, heightAt(x, z)) > 0.5) return 'rock';
  const t = parcelAt(x, z).type;
  return t < 0.45 ? 'stubble' : t < 0.67 ? 'plough' : t < 0.87 ? 'scrub' : 'road';
}

// --------------------------------------------------------------------------- shader
const GLSL_HEAD = /* glsl */ `
uniform float uMad;
uniform highp sampler2D uParcels;
varying vec3 vWPos;
varying vec3 vWNrm;
// lattice-wrapped value noise: stays crisp kilometres from the origin (plain fract hashes fall apart there)
float tHash(vec2 i){ i = mod(i, 256.0) + 0.37; i = fract(i * vec2(0.1031, 0.1030)) ; i += dot(i, i.yx + 33.33); return fract((i.x + i.y) * i.y * 41.7); }
float tNoise(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f*f*(3.0-2.0*f);
  return mix(mix(tHash(i), tHash(i+vec2(1.0,0.0)), u.x), mix(tHash(i+vec2(0.0,1.0)), tHash(i+vec2(1.0,1.0)), u.x), u.y); }
float tFbm(vec2 p){ float a = 0.5, s = 0.0; for(int k=0;k<3;k++){ s += a*tNoise(p); p = p*2.03 + vec2(17.13,-9.71); a *= 0.5; } return s / 0.875; }
float tMicro(vec2 p){ return tNoise(p*1.7) + 0.45*tNoise(p*5.3); }
// nearest voronoi parcel: x = crop selector, y = row direction, w = metres to the parcel boundary
vec4 tParcel(vec2 p){
  vec2 g = p / ${PSIZE.toFixed(1)}; vec2 ci = floor(g);
  float d1 = 1e9, d2 = 1e9; vec4 best = vec4(0.0);
  for(int j=-1;j<=1;j++) for(int i=-1;i<=1;i++){
    vec2 c = ci + vec2(float(i), float(j));
    vec4 d = texelFetch(uParcels, ivec2(mod(c, ${PGRID.toFixed(1)})), 0);
    float dist = distance(g, c + 0.15 + d.xy * 0.7);
    if(dist < d1){ d2 = d1; d1 = dist; best = d; } else if(dist < d2){ d2 = dist; }
  }
  return vec4(best.b, best.a, 0.0, (d2 - d1) * ${PSIZE.toFixed(1)});
}
vec3 tGround(vec2 p, float h, vec3 n, float dist, out vec3 grad, out float rough, out float glow){
  float near = 1.0 - smoothstep(18.0, 70.0, dist);
  float m1 = tNoise(p * 0.14);
  float m2 = tFbm(p * 0.017);
  float m3 = tNoise(p * 0.0026);
  vec2 g = vec2(0.0);
  // parcels, with wobbly hand-ploughed boundaries
  vec2 wp = p + (vec2(tNoise(p*0.021 + 7.3), tNoise(p*0.021 - 3.1)) - 0.5) * 22.0;
  vec4 pc = tParcel(wp);
  float ang = pc.y * 3.14159;
  vec2 dir = vec2(cos(ang), sin(ang));
  float u = dot(p, dir);
  float fw = fwidth(u);
  vec3 soil = vec3(${C_PLOUGH.join(',')}) * 1.5;
  vec3 col;
  if(pc.x < 0.45){            // wheat stubble: fine drill rows, cart tramlines, bare patches
    float aa = 1.0 - smoothstep(0.15, 0.5, fw / 0.7);
    float r = sin(u * 8.976);
    col = vec3(${C_STUBBLE.join(',')}) * (1.0 - 0.2 * aa * (0.5 + 0.5*r));
    g += dir * cos(u * 8.976) * 0.22 * aa;
    float tl = smoothstep(0.92, 0.99, cos(u * 0.898 + m1 * 0.6)) * (1.0 - smoothstep(0.15, 0.5, fw / 7.0));
    col = mix(col, soil, 0.28 * tl);
    col = mix(col, soil * 1.3, 0.55 * smoothstep(0.58, 0.8, m1*0.45 + m2*0.55));
  } else if(pc.x < 0.67){     // ploughed umber soil: deep furrows that catch the low sun
    float aa = 1.0 - smoothstep(0.15, 0.5, fw / 1.1);
    float f = sin(u * 5.712);
    col = vec3(${C_PLOUGH.join(',')}) * (0.74 + 0.5 * mix(0.5, 0.5 + 0.5*f, aa));
    g += dir * cos(u * 5.712) * 0.4 * aa;
    float band = 0.5 + 0.5 * sin(u * 1.142 + m1 * 2.0);
    col *= 1.0 + 0.12 * band * (1.0 - smoothstep(0.15, 0.5, fw / 5.5));
  } else if(pc.x < 0.87){     // fallow grey-green scrub over dry earth
    float clump = tNoise(p * 0.9) * 0.6 + tNoise(p * 0.23) * 0.4;
    col = mix(vec3(0.36, 0.25, 0.12), vec3(${C_SCRUB.join(',')}), smoothstep(0.3, 0.62, mix(0.5, clump, 0.4 + 0.6*near) + (m2 - 0.5) * 0.5));
    col *= 1.0 - 0.3 * near * smoothstep(0.62, 0.8, clump);
  } else {                    // pale threshing-floor dust
    col = vec3(${C_DUST.join(',')}) * (0.92 + 0.16 * tNoise(p * 0.45));
  }
  float border = 1.0 - smoothstep(1.5, 4.5, pc.w + (m1 - 0.5) * 2.0);
  col = mix(col, vec3(${C_VERGE.join(',')}) * (0.8 + 0.5*m1), border * 0.8);
  // stony ochre on slopes and hilltops
  float rock = clamp(1.0 - smoothstep(0.80, 0.93, n.y) + smoothstep(14.0, 30.0, h + (m2 - 0.5) * 10.0), 0.0, 1.0);
  vec3 rc = mix(vec3(${C_ROCK.join(',')}), vec3(0.50, 0.40, 0.27), smoothstep(0.55, 0.8, tNoise(p * 0.6)) * 0.7);
  col = mix(col, rc, rock);
  g *= 1.0 - rock;
  // the road: pale compacted dust, twin ruts, rough darker verges
  float rx = 34.0 * sin(p.y * 0.0043) + 13.0 * sin(p.y * 0.0127 + 1.7);
  float rs = 0.1462 * cos(p.y * 0.0043) + 0.1651 * cos(p.y * 0.0127 + 1.7);
  float rd = abs(p.x - rx) * inversesqrt(1.0 + rs*rs);
  float rdw = rd + (m1 - 0.5) * 1.5 + (tNoise(p * 0.9) - 0.5) * 0.5;
  float road = 1.0 - smoothstep(2.0, 3.3, rdw);
  float verge = (1.0 - smoothstep(3.0, 6.5, rdw)) * (1.0 - road);
  col = mix(col, vec3(${C_VERGE.join(',')}) * (0.75 + 0.6 * tNoise(p * 1.3)), verge * 0.7);
  float rutQ = (rd - 0.75) / 0.24;                 // NOT pow(x, 2.0): x < 0 on the road centre -> NaN on strict drivers
  float rut = exp(-rutQ * rutQ);
  vec3 roadCol = vec3(${C_ROAD.join(',')}) * (0.9 + 0.2 * tNoise(p * vec2(0.9, 0.25)));
  roadCol = mix(roadCol, vec3(0.38, 0.31, 0.17), (1.0 - smoothstep(0.1, 0.45, rd)) * 0.35 * smoothstep(0.4, 0.7, m1));
  roadCol *= 1.0 - 0.24 * rut;
  col = mix(col, roadCol, road);
  g = g * (1.0 - road) + vec2(sign(p.x - rx) * 1.65 * (rd - 0.75) * rut * road, 0.0);
  // macro variation at three scales so nothing tiles
  col *= mix(0.84, 1.14, m2) * mix(0.92, 1.08, m3) * mix(0.95, 1.05, m1);
  col.r *= 1.0 + (m3 - 0.5) * 0.10; col.b *= 1.0 - (m3 - 0.5) * 0.16;
  rough = 0.94 - 0.08 * road;
  // hoof-level grain, pebbles and micro relief
  if(near > 0.01){
    float g1 = tNoise(p * 7.0), g2 = tNoise(p * 23.0);
    col *= 1.0 + near * ((g1 - 0.5) * 0.18 + (g2 - 0.5) * 0.14);
    float peb = smoothstep(0.78, 0.9, tNoise(p * 3.3 + 11.0)) * near;
    col = mix(col, vec3(0.48, 0.42, 0.34), peb * 0.5 * (0.25 + 0.7*rock + 0.5*road));
    float e = 0.12, n0 = tMicro(p);
    g += vec2(tMicro(p + vec2(e, 0.0)) - n0, tMicro(p + vec2(0.0, e)) - n0) / e * 0.04 * near;
    rough += (g1 - 0.5) * 0.1 * near;
  }
  // Quixote's vision: the earth darkens and cools, and ember-lit cracks open underfoot
  col = mix(col, col * vec3(0.52, 0.42, 0.45), uMad * 0.75);
  float crack = (1.0 - smoothstep(0.0, 0.03, abs(tNoise(p * 0.11) - 0.5))) * smoothstep(0.35, 0.7, tNoise(p * 0.031 + 5.0));
  glow = crack * uMad * smoothstep(0.25, 1.0, uMad) * (1.0 - smoothstep(60.0, 260.0, dist)) * 0.7;
  grad = vec3(g.x, 0.0, g.y);
  return col;
}
`;

function makeMaterial(level) {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.94, metalness: 0 });
  if (level > 0) {
    // coarser levels lie under finer ones: push them back so the fine level always wins the depth test
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = level * 1.5;
    mat.polygonOffsetUnits = level * 3;
  }
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uMad = uniforms.uMad;
    shader.uniforms.uParcels = uniforms.uParcels;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWPos;\nvarying vec3 vWNrm;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWPos = position;\nvWNrm = normal;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + GLSL_HEAD)
      .replace('#include <color_fragment>', /* glsl */ `
        vec3 tGrad; float tRough; float tGlow;
        diffuseColor.rgb = tGround(vWPos.xz, vWPos.y, normalize(vWNrm), distance(vWPos, cameraPosition), tGrad, tRough, tGlow);`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = clamp(tRough, 0.5, 1.0);')
      .replace('#include <normal_fragment_maps>', 'normal = normalize(normal - mat3(viewMatrix) * tGrad);')
      .replace('#include <emissivemap_fragment>', /* glsl */ `
        totalEmissiveRadiance += vec3(1.0, 0.22, 0.04) * tGlow
          + vec3(0.5, 0.08, 0.02) * uMad * 0.1 * pow(1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0), 4.0);`);
  };
  mat.customProgramCacheKey = () => 'dq-terrain';
  return mat;
}

// --------------------------------------------------------------------------- geometry
function buildIndex() {
  const idx = new Uint16Array(N * N * 6);
  let k = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const a = j * N1 + i, b = a + N1, c = a + 1, d = b + 1;
      idx[k++] = a; idx[k++] = b; idx[k++] = c;
      idx[k++] = c; idx[k++] = b; idx[k++] = d;
    }
  }
  return new THREE.BufferAttribute(idx, 1);
}

function makeMesh(index, material, order) {
  const geo = new THREE.BufferGeometry();
  geo.setIndex(index);
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N1 * N1 * 3), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(N1 * N1 * 3), 3));
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;       // vertices are rewritten in world space; bounds would go stale
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = -10 + order;   // fine levels first so early-z rejects the coarse overlap
  mesh.name = 'terrain-lod' + order;
  mesh.visible = false;
  return mesh;
}

/** Sample up to `budget` rows of the level's pending height grid. Returns the rows consumed. */
function sampleRows(L, budget) {
  const s = L.cell, H = L.heights;
  const x0 = L.nextX - (N / 2 + 1) * s, z0 = L.nextZ - (N / 2 + 1) * s;
  let used = 0;
  for (; L.row < HS && used < budget; L.row++, used++) {
    const z = z0 + L.row * s, o = L.row * HS;
    for (let i = 0; i < HS; i++) H[o + i] = heightAt(x0 + i * s, z);
  }
  return used;
}

/** Write the sampled grid into the hidden twin and swap it in. */
function commit(L) {
  const s = L.cell, H = L.heights;
  const mesh = L.meshes[1 - L.front];
  const pos = mesh.geometry.attributes.position, nrm = mesh.geometry.attributes.normal;
  const P = pos.array, Q = nrm.array;
  const x0 = L.nextX - (N / 2) * s, z0 = L.nextZ - (N / 2) * s;
  let k = 0;
  for (let j = 0; j < N1; j++) {
    const z = z0 + j * s;
    for (let i = 0; i < N1; i++, k += 3) {
      const o = (j + 1) * HS + i + 1;
      // central differences on the lattice -> normal (-dh/dx, 1, -dh/dz)
      const nx = H[o - 1] - H[o + 1], nz = H[o - HS] - H[o + HS], ny = 2 * s;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
      P[k] = x0 + i * s; P[k + 1] = H[o] - L.sink; P[k + 2] = z;
      Q[k] = nx * inv; Q[k + 1] = ny * inv; Q[k + 2] = nz * inv;
    }
  }
  pos.needsUpdate = true; nrm.needsUpdate = true;
  mesh.visible = true;
  L.meshes[L.front].visible = false;
  L.front = 1 - L.front;
  L.cx = L.nextX; L.cz = L.nextZ;
  L.busy = false;
}

function begin(L, fx, fz) {
  const snap = L.cell * 2;
  L.nextX = Math.round(fx / snap) * snap;
  L.nextZ = Math.round(fz / snap) * snap;
  L.row = 0;
  L.busy = true;
}

function rebuildNow(L, fx, fz) {
  begin(L, fx, fz);
  sampleRows(L, HS);
  commit(L);
}

// --------------------------------------------------------------------------- module
export default {
  name: 'terrain',

  init(game) {
    uniforms.uParcels.value = buildParcelTable(game.world.seed || 1605);
    const index = buildIndex();
    const cam = game.camera ? game.camera.position : game.player.pos;
    for (let l = 0; l < CELLS.length; l++) {
      const material = makeMaterial(l);
      const L = {
        cell: CELLS[l], sink: SINK[l],
        thresh: CELLS[l] * 6,                    // re-centre after drifting this far
        meshes: [makeMesh(index, material, l), makeMesh(index, material, l)],
        heights: new Float32Array(HS * HS),
        front: 0, cx: 0, cz: 0, nextX: 0, nextZ: 0, row: 0, busy: false,
      };
      game.scene.add(L.meshes[0], L.meshes[1]);
      rebuildNow(L, cam.x, cam.z);
      levels.push(L);
    }
    game.world.groundColorAt = groundColorAt;
    game.world.surfaceAt = surfaceAt;
    ready = true;
  },

  update(dt, game) {
    if (!ready) return;
    uniforms.uMad.value = clamp01(game.world.madness || 0);
    // follow the camera (title orbit, chase cam, death cam alike); lead slightly toward the player
    const cam = game.camera ? game.camera.position : game.player.pos;
    const fx = cam.x * 0.5 + game.player.pos.x * 0.5, fz = cam.z * 0.5 + game.player.pos.z * 0.5;
    const px = (cam.x - game.player.pos.x), pz = (cam.z - game.player.pos.z);
    const apart = px * px + pz * pz > 60 * 60;   // camera far from the rider: trust the camera alone
    const tx = apart ? cam.x : fx, tz = apart ? cam.z : fz;
    let budget = ROWS_PER_FRAME;
    for (let l = 0; l < levels.length; l++) {
      const L = levels[l];
      const d = Math.max(Math.abs(tx - L.cx), Math.abs(tz - L.cz));
      const half = L.cell * N * 0.5;
      if (d > half * 0.5) { rebuildNow(L, tx, tz); continue; }      // teleport / run reset: rebuild at once
      if (!L.busy && d > L.thresh) begin(L, tx, tz);
      if (L.busy && budget > 0) {
        budget -= sampleRows(L, budget);
        if (L.row >= HS) commit(L);
      }
    }
  },
};
