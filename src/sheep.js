/**
 * THE ARMIES OF ALIFANFARON — a merino flock that Quixote's madness dresses as a pike host.
 *
 * Provides  game.spawners.army({ pos:{x,z}, count = 46, tier = 0 }) -> controller (Enemy contract, type 'army')
 *           game.debug.spawnArmy(dist = 80, count = 46), game.debug.routAll()
 * One army lives at a time (pools are module-level); spawning again replaces the previous one.
 * Draw calls: sheep, apparitions, shepherds, slings, stones = 5 (+ shadow passes for sheep / shepherds).
 */
import * as THREE from './three.js';
import { TAU, clamp, clamp01, damp, dampAngle, hash1, mulberry32, noise2, smoothstep } from './util.js';

const MAX_UNITS = 64, MAX_SHEP = 5, MAX_STONES = 8, MAX_JABS = 4, NEAR_WP = 14;
const GRAVITY = 12;                         // slightly heavy so sling arcs read fast and flat
const VISION_RANGE = 100, FLEE_RANGE = 9, TRAMPLE_R2 = 1.5 * 1.5, TRAMPLE_SPEED = 6;
const STANDING = 0, ROUTED = 1, GONE = 2;

// ---------------------------------------------------------------- per-unit state (struct of arrays)
const ux = new Float32Array(MAX_UNITS), uz = new Float32Array(MAX_UNITS), uy = new Float32Array(MAX_UNITS);
const uvx = new Float32Array(MAX_UNITS), uvz = new Float32Array(MAX_UNITS);
const uyaw = new Float32Array(MAX_UNITS), uphase = new Float32Array(MAX_UNITS);
const ut = new Float32Array(MAX_UNITS), useed = new Float32Array(MAX_UNITS), ufade = new Float32Array(MAX_UNITS);
const uslotX = new Float32Array(MAX_UNITS), uslotZ = new Float32Array(MAX_UNITS);
const ust = new Uint8Array(MAX_UNITS);

const sx = new Float32Array(MAX_SHEP), sz = new Float32Array(MAX_SHEP), sy = new Float32Array(MAX_SHEP);
const syaw = new Float32Array(MAX_SHEP), scool = new Float32Array(MAX_SHEP), swind = new Float32Array(MAX_SHEP);
const sspin = new Float32Array(MAX_SHEP), stime = new Float32Array(MAX_SHEP);
const svx = new Float32Array(MAX_SHEP), svz = new Float32Array(MAX_SHEP);
const sst = new Uint8Array(MAX_SHEP);

const stOn = new Uint8Array(MAX_STONES), stTrail = new Float32Array(MAX_STONES);
const stP = [], stV = [];
for (let i = 0; i < MAX_STONES; i++) { stP.push(new THREE.Vector3()); stV.push(new THREE.Vector3()); }
const jabT = new Float32Array(MAX_JABS);

const nearIdx = new Int16Array(NEAR_WP), nearD = new Float32Array(NEAR_WP);

// ---------------------------------------------------------------- temps (no per-frame allocation)
const _pos = new THREE.Vector3(), _scl = new THREE.Vector3(), _v = new THREE.Vector3();
const _quat = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _eul = new THREE.Euler(0, 0, 0, 'YXZ');
const _m4 = new THREE.Matrix4(), _zero = new THREE.Matrix4().makeScale(0, 0, 0);
const _axisZ = new THREE.Vector3(0, 0, 1);
const _burst = { count: 14 }, _dust = { count: 3, scale: 1.6 }, _one = { count: 1, scale: 0.5 };
const _snd = { pos: _pos, volume: 0.6, pitch: 1 };

let G = null;                 // game
let rnd = mulberry32(1605);
let sheepMesh, soldierMesh, shepMesh, slingMesh, stoneMesh, soldierMat;
let aAnim, aInst;
let army = null;              // the live controller, or null

// ---------------------------------------------------------------- geometry helpers
/** Concatenate parts into one non-indexed geometry with position / normal / colour / tag (vec2). */
function mergeParts(parts, colorName) {
  let n = 0;
  for (const p of parts) n += p.geo.attributes.position.count;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3), tag = new Float32Array(n * 2);
  let o = 0;
  for (const p of parts) {
    const gp = p.geo.attributes.position, gn = p.geo.attributes.normal;
    for (let i = 0; i < gp.count; i++, o++) {
      const x = gp.getX(i), y = gp.getY(i), z = gp.getZ(i);
      pos[o * 3] = x; pos[o * 3 + 1] = y; pos[o * 3 + 2] = z;
      nor[o * 3] = gn.getX(i); nor[o * 3 + 1] = gn.getY(i); nor[o * 3 + 2] = gn.getZ(i);
      // subtle breakup so nothing is a flat swatch
      const k = 0.88 + 0.24 * hash1(Math.floor(x * 31 + y * 57 + z * 91));
      col[o * 3] = p.color[0] * k; col[o * 3 + 1] = p.color[1] * k; col[o * 3 + 2] = p.color[2] * k;
      const t = p.tag ? p.tag(x, y, z) : null;
      tag[o * 2] = t ? t[0] : 0; tag[o * 2 + 1] = t ? t[1] : 0;
    }
    p.geo.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute(colorName, new THREE.BufferAttribute(col, 3));
  g.setAttribute('aTag', new THREE.BufferAttribute(tag, 2));
  return g;
}
/** Bake a transformed primitive into a part description. */
function part(geo, color, px = 0, py = 0, pz = 0, sxx = 1, syy = 1, szz = 1, rx = 0, ry = 0, rz = 0, tag = null) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  if (g !== geo) geo.dispose();
  _eul.set(rx, ry, rz);
  _m4.compose(_pos.set(px, py, pz), _quat.setFromEuler(_eul), _scl.set(sxx, syy, szz));
  g.applyMatrix4(_m4);
  return { geo: g, color, tag };
}
const lathe = (pts, seg) => new THREE.LatheGeometry(pts.map((p) => new THREE.Vector2(p[0], p[1])), seg);

function buildSheepGeometry() {
  const WOOL = [0.80, 0.74, 0.62], FACE = [0.13, 0.105, 0.09];
  // woolly barrel: lumpy ellipsoid, analytic normals so the lumps shade softly
  const body = new THREE.IcosahedronGeometry(1, 2);
  const bp = body.attributes.position, bn = body.attributes.normal;
  for (let i = 0; i < bp.count; i++) {
    const x = bp.getX(i), y = bp.getY(i), z = bp.getZ(i);
    const lump = 1 + 0.07 * (Math.sin(x * 9.1 + y * 4.0) + Math.sin(y * 8.3 + z * 6.1 + 1.3) + Math.sin(z * 10.7 + x * 5.2 + 2.1));
    const sag = y < 0 ? 0.86 : 1;                                   // flatter belly
    bp.setXYZ(i, x * 0.33 * lump, y * 0.31 * lump * sag + 0.60, z * 0.52 * lump - 0.02);
    _v.set(x / 0.33, y / 0.31, z / 0.52).normalize();
    bn.setXYZ(i, _v.x, _v.y, _v.z);
  }
  const parts = [{ geo: body, color: WOOL, tag: null }];
  parts.push(part(new THREE.SphereGeometry(1, 8, 6), FACE, 0, 0.70, 0.56, 0.10, 0.115, 0.17, 0.35));   // muzzle
  parts.push(part(new THREE.SphereGeometry(1, 7, 5), WOOL, 0, 0.80, 0.44, 0.15, 0.13, 0.14));          // poll wool
  parts.push(part(new THREE.SphereGeometry(1, 5, 4), FACE, 0.13, 0.75, 0.47, 0.07, 0.025, 0.045, 0, 0, -0.4));
  parts.push(part(new THREE.SphereGeometry(1, 5, 4), FACE, -0.13, 0.75, 0.47, 0.07, 0.025, 0.045, 0, 0, 0.4));
  parts.push(part(new THREE.SphereGeometry(1, 5, 4), WOOL, 0, 0.66, -0.55, 0.06, 0.09, 0.06));         // dock tail
  // legs: tag.x = signed swing weight (diagonal pairs in phase), 1 at the hoof, 0 at the hip
  for (let i = 0; i < 4; i++) {
    const lx = i & 1 ? 0.15 : -0.15, lz = i & 2 ? 0.30 : -0.30, sign = (i === 0 || i === 3) ? 1 : -1;
    parts.push(part(new THREE.CylinderGeometry(0.042, 0.026, 0.42, 5, 2), FACE, lx, 0.21, lz, 1, 1, 1, 0, 0, 0,
      (x, y) => [sign * clamp01(1 - y / 0.42), 0]));
  }
  return mergeParts(parts, 'color');
}

function buildSoldierGeometry() {
  const IRON = [0.085, 0.09, 0.105], DARK = [0.04, 0.04, 0.05], WOOD = [0.12, 0.085, 0.055], CLOTH = [0.5, 0.07, 0.05];
  const parts = [];
  // cuirass with flared tassets (the skirt dissolves into mist in the shader)
  parts.push(part(lathe([[0.36, 0.45], [0.33, 0.78], [0.25, 0.98], [0.31, 1.28], [0.28, 1.47], [0.12, 1.57], [0.0, 1.58]], 10),
    IRON, 0, 0, 0, 1.22, 1, 0.82));
  parts.push(part(new THREE.SphereGeometry(0.16, 7, 5), IRON, 0.40, 1.46, 0, 1, 0.8, 1));              // pauldrons
  parts.push(part(new THREE.SphereGeometry(0.16, 7, 5), IRON, -0.40, 1.46, 0, 1, 0.8, 1));
  // morion: skull, swept brim, tall comb
  parts.push(part(new THREE.SphereGeometry(0.17, 9, 7), IRON, 0, 1.74, 0, 1, 1.18, 1.08));
  parts.push(part(lathe([[0.12, 0.03], [0.22, 0.0], [0.31, 0.03], [0.30, 0.045], [0.22, 0.02], [0.12, 0.05]], 10), IRON, 0, 1.66, 0, 0.85, 1, 1.25));
  parts.push(part(new THREE.SphereGeometry(1, 7, 5), IRON, 0, 1.88, 0, 0.022, 0.15, 0.22));
  parts.push(part(new THREE.SphereGeometry(0.1, 6, 4), DARK, 0, 1.68, 0.1, 1, 1.1, 0.9));              // shadowed face
  // round shield on the left arm, pike grounded in the right hand
  parts.push(part(new THREE.SphereGeometry(1, 10, 6), IRON, 0.36, 1.15, 0.27, 0.42, 0.42, 0.07, 0, 0.35, 0));
  parts.push(part(new THREE.SphereGeometry(0.08, 6, 4), DARK, 0.385, 1.15, 0.34, 1, 1, 0.8, 0, 0.35, 0));
  parts.push(part(new THREE.CylinderGeometry(0.02, 0.028, 4.3, 5), WOOD, -0.44, 2.15, 0.16));
  parts.push(part(new THREE.ConeGeometry(0.05, 0.34, 4), IRON, -0.44, 4.47, 0.16));
  // pennon (kind 1): swallow-tail streaming behind the pike. tag.y = distance from the pole -> flutter weight
  const pen = new THREE.BufferGeometry();
  pen.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0.16, 0, 0, -0.16, 0, 0, 0.03, -0.75]), 3));
  pen.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([1, 0, 0, 1, 0, 0, 1, 0, 0]), 3));
  parts.push(part(pen, CLOTH, -0.44, 4.05, 0.16, 1, 1, 1, 0, 0, 0, (x, y, z) => [1, clamp01((0.16 - z) / 0.75)]));
  // war banner (kind 2): only bearers show it
  const ban = new THREE.PlaneGeometry(1.25, 1.0, 5, 3);
  parts.push(part(ban, CLOTH, -0.44, 3.55, -0.50, 1, 1, 1, 0, Math.PI / 2, 0, (x, y, z) => [2, clamp01((0.16 - z) / 1.25)]));
  return mergeParts(parts, 'aCol');
}

function buildShepherdGeometry() {
  const CLOAK = [0.30, 0.225, 0.15], SKIN = [0.50, 0.34, 0.24], STRAW = [0.60, 0.48, 0.28], WOOD = [0.22, 0.15, 0.09];
  const parts = [];
  parts.push(part(lathe([[0.36, 0.0], [0.31, 0.45], [0.23, 1.0], [0.25, 1.3], [0.21, 1.45], [0.09, 1.53], [0.0, 1.54]], 9), CLOAK, 0, 0, 0, 1.12, 1, 0.9));
  parts.push(part(new THREE.SphereGeometry(0.115, 8, 6), SKIN, 0, 1.64, 0.02, 1, 1.12, 1));
  parts.push(part(lathe([[0.0, 0.2], [0.1, 0.19], [0.125, 0.08], [0.33, 0.05], [0.34, 0.035], [0.11, 0.03]], 10), STRAW, 0, 1.66, 0));
  parts.push(part(new THREE.CylinderGeometry(0.05, 0.045, 0.6, 5), CLOAK, 0.30, 1.15, 0.12, 1, 1, 1, -0.5, 0, 0.25));   // crook arm
  parts.push(part(new THREE.CylinderGeometry(0.018, 0.024, 2.0, 5), WOOD, 0.36, 1.0, 0.30));
  parts.push(part(new THREE.TorusGeometry(0.1, 0.018, 4, 8, Math.PI), WOOD, 0.36, 2.0, 0.20, 1, 1, 1, 0, Math.PI / 2, 0));
  return mergeParts(parts, 'color');
}

function buildSlingGeometry() {
  // origin at the shoulder; arm then cord run along +Y so one rotation whirls the lot
  const parts = [];
  parts.push(part(new THREE.CylinderGeometry(0.045, 0.04, 0.6, 5), [0.30, 0.225, 0.15], 0, 0.3, 0));
  parts.push(part(new THREE.CylinderGeometry(0.008, 0.008, 0.85, 3), [0.45, 0.38, 0.27], 0, 1.02, 0));
  parts.push(part(new THREE.SphereGeometry(0.075, 6, 4), [0.25, 0.24, 0.23], 0, 1.47, 0));
  return mergeParts(parts, 'color');
}

function instanced(geo, mat, count, shadow) {
  const m = new THREE.InstancedMesh(geo, mat, count);
  m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  m.frustumCulled = false;               // instances roam far from the origin
  m.castShadow = shadow; m.receiveShadow = false;
  m.count = 0; m.visible = false;
  G.scene.add(m);
  return m;
}

function buildMeshes() {
  // --- sheep: wool + face + legs in one mesh; legs scissor in the vertex shader
  const sheepGeo = buildSheepGeometry();
  aAnim = new THREE.InstancedBufferAttribute(new Float32Array(MAX_UNITS * 2), 2);
  aAnim.setUsage(THREE.DynamicDrawUsage);
  sheepGeo.setAttribute('aAnim', aAnim);
  const sheepMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0 });
  sheepMat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aTag;\nattribute vec2 aAnim;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        transformed.z += aTag.x * sin(aAnim.x) * aAnim.y;
        transformed.y += abs(aTag.x) * max(0.0, sign(aTag.x) * cos(aAnim.x)) * aAnim.y * 0.4;`);
  };
  sheepMesh = instanced(sheepGeo, sheepMat, MAX_UNITS, true);

  // --- apparitions: dark iron silhouettes with an ember rim, rising out of mist
  const solGeo = buildSoldierGeometry();
  aInst = new THREE.InstancedBufferAttribute(new Float32Array(MAX_UNITS * 4), 4);   // fade, bearer, phase, hue
  aInst.setUsage(THREE.DynamicDrawUsage);
  solGeo.setAttribute('aInst', aInst);
  soldierMat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
      uTime: { value: 0 }, uMad: { value: 0 },
      uSun: { value: new THREE.Vector3(0, 1, 0) }, uSunCol: { value: new THREE.Color(1, 0.8, 0.6) },
    }]),
    fog: true, transparent: true, side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aCol; attribute vec2 aTag; attribute vec4 aInst;
      uniform float uTime;
      varying vec3 vCol; varying vec3 vN; varying vec3 vV; varying float vFade; varying float vY; varying float vCloth; varying float vHue;
      #include <fog_pars_vertex>
      void main() {
        vec3 p = position;
        float cloth = step(0.5, aTag.x);
        // cloth streams and snaps: travelling wave, amplitude grows away from the pole
        p.x += cloth * aTag.y * sin(uTime * 7.0 - aTag.y * 5.0 + aInst.z) * 0.2;
        p.y += cloth * aTag.y * sin(uTime * 4.3 + aInst.z * 1.7) * 0.06;
        if (aTag.x > 1.5 && aInst.y < 0.5) p = vec3(0.0);            // only standard-bearers carry banners
        vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
        vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
        vV = cameraPosition - wp.xyz;
        vCol = aCol; vFade = aInst.x; vY = position.y; vCloth = cloth; vHue = aInst.w;
        vec4 mvPosition = viewMatrix * wp;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */ `
      uniform float uMad; uniform vec3 uSun; uniform vec3 uSunCol;
      varying vec3 vCol; varying vec3 vN; varying vec3 vV; varying float vFade; varying float vY; varying float vCloth; varying float vHue;
      #include <fog_pars_fragment>
      void main() {
        vec3 n = normalize(vN); vec3 v = normalize(vV);
        if (!gl_FrontFacing) n = -n;
        float ndl = max(dot(n, uSun), 0.0);
        float rim = pow(max(1.0 - abs(dot(n, v)), 0.0), 2.6);
        vec3 base = mix(vCol, mix(vec3(0.42, 0.05, 0.04), vec3(0.55, 0.36, 0.08), vHue), vCloth);
        vec3 col = base * (0.35 + 1.1 * ndl * uSunCol);
        col += (1.0 - vCloth) * pow(max(dot(n, normalize(uSun + v)), 0.0), 48.0) * uSunCol * 0.7;   // steel glint
        col += vec3(1.0, 0.33, 0.07) * rim * (0.35 + 0.9 * uMad) * (1.0 - 0.6 * vCloth);            // ember rim
        float a = vFade * smoothstep(0.42, 1.1, vY) * mix(0.86, 1.0, rim);
        if (a < 0.02) discard;
        gl_FragColor = vec4(col, a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  });
  soldierMesh = instanced(solGeo, soldierMat, MAX_UNITS, false);
  soldierMesh.renderOrder = 2;

  const cloth = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  shepMesh = instanced(buildShepherdGeometry(), cloth, MAX_SHEP, true);
  slingMesh = instanced(buildSlingGeometry(), cloth, MAX_SHEP, false);
  stoneMesh = instanced(new THREE.IcosahedronGeometry(0.15, 0),
    new THREE.MeshStandardMaterial({ color: 0x4a4744, roughness: 0.85, metalness: 0, flatShading: true }), MAX_STONES, false);
}

// ---------------------------------------------------------------- controller
function hideAll() {
  if (!sheepMesh) return;
  sheepMesh.count = soldierMesh.count = shepMesh.count = slingMesh.count = stoneMesh.count = 0;
  sheepMesh.visible = soldierMesh.visible = shepMesh.visible = slingMesh.visible = stoneMesh.visible = false;
}

function clearArmy(removeFromGame) {
  if (!army) return;
  const a = army;
  army = null;
  a.alive = false; a.madness = 0;
  for (let i = 0; i < a.weakPoints.length; i++) a.weakPoints[i].active = false;
  for (let i = 0; i < a.hazards.length; i++) a.hazards[i].active = false;
  if (removeFromGame) G.removeEnemy(a);
  hideAll();
}

function spawnArmy(opts = {}) {
  if (!sheepMesh) return null;
  clearArmy(true);
  const count = clamp(Math.round(opts.count === undefined ? 46 : opts.count), 4, MAX_UNITS);
  const tier = clamp(opts.tier | 0, 0, 2);
  const cx = opts.pos ? opts.pos.x : 0, cz = opts.pos ? opts.pos.z : 60;
  const nShep = 3 + tier;
  const spread = 3 + Math.sqrt(count) * 1.5;
  rnd = mulberry32((G.world.seed | 0) + Math.floor(cx * 7 + cz * 13));

  // loose ranks for the vision: slot offsets in the host's frame (x across, z depth), centred
  const cols = Math.ceil(Math.sqrt(count * 2.4));
  const rows = Math.ceil(count / cols);
  for (let i = 0; i < count; i++) {
    const r = Math.sqrt(rnd()) * spread, a = rnd() * TAU;
    ux[i] = cx + Math.cos(a) * r; uz[i] = cz + Math.sin(a) * r;
    uy[i] = G.world.heightAt(ux[i], uz[i]);
    uvx[i] = uvz[i] = 0; uyaw[i] = rnd() * TAU; uphase[i] = rnd() * TAU;
    ut[i] = 0; useed[i] = rnd(); ufade[i] = 0; ust[i] = STANDING;
    const row = Math.floor(i / cols), col = i % cols;
    uslotX[i] = (col - (cols - 1) / 2) * 2.3 + (rnd() - 0.5) * 0.9 + (row & 1 ? 1.1 : 0);
    uslotZ[i] = ((rows - 1) / 2 - row) * 2.7 + (rnd() - 0.5) * 0.9;
    aInst.array[i * 4 + 1] = i % 10 === 4 ? 1 : 0;                 // 1 in 10 bears a banner
    aInst.array[i * 4 + 2] = rnd() * TAU;
    aInst.array[i * 4 + 3] = rnd() < 0.35 ? 1 : 0;
    const tint = 0.86 + rnd() * 0.2;
    sheepMesh.setColorAt(i, _col.setRGB(tint, tint * (0.96 + rnd() * 0.04), tint * (0.9 + rnd() * 0.08)));
  }
  if (sheepMesh.instanceColor) sheepMesh.instanceColor.needsUpdate = true;
  for (let i = 0; i < MAX_SHEP; i++) {
    const a = (i / nShep) * TAU + 0.6 + rnd() * 0.5, r = spread + 5 + rnd() * 4;
    sx[i] = cx + Math.cos(a) * r; sz[i] = cz + Math.sin(a) * r; sy[i] = G.world.heightAt(sx[i], sz[i]);
    syaw[i] = a; scool[i] = 1.2 + i * (3.2 / nShep); swind[i] = -1; sspin[i] = Math.PI; stime[i] = 0;
    svx[i] = svz[i] = 0; sst[i] = i < nShep ? STANDING : GONE;
  }
  stOn.fill(0); jabT.fill(0);

  const weakPoints = [], hazards = [];
  for (let i = 0; i < NEAR_WP; i++) weakPoints.push({ id: -1, pos: new THREE.Vector3(), radius: 0.9, mult: 1, active: false, trample: true });
  for (let i = 0; i < MAX_SHEP; i++) weakPoints.push({ id: 's' + i, pos: new THREE.Vector3(), radius: 1.0, mult: 1, active: false, trample: true });
  for (let i = 0; i < MAX_JABS; i++) hazards.push({ id: 'jab' + i, a: new THREE.Vector3(), b: new THREE.Vector3(), radius: 0.45, damage: 6, knock: 0.2, active: false, kind: 'trample' });
  for (let i = 0; i < MAX_STONES; i++) hazards.push({ id: 'stone' + i, a: new THREE.Vector3(), b: new THREE.Vector3(), radius: 0.5, damage: 12 + 3 * tier, knock: 0.5, active: false, kind: 'stone' });

  const a = {
    type: 'army', name: 'The Armies of Alifanfaron', isBoss: true,
    alive: true, hp: count, maxHp: count,
    pos: new THREE.Vector3(cx, G.world.heightAt(cx, cz), cz), radius: 0, height: 2,
    madness: 0, trampleable: true, vel: new THREE.Vector3(),
    weakPoints, hazards,
    // private
    count, tier, nShep, shepUp: nShep, routed: 0, homeX: cx, homeZ: cz, spread,
    anchorX: cx, anchorZ: cz, hostYaw: 0, vision: false, complete: false, completeT: 0,
    idleT: 0, jabCool: 0, bleatT: 2, chain: 0, chainT: 0, dustT: 0,
    takeHit(hit) {
      const wp = hit && hit.weakPoint;
      let ok = false;
      if (wp && typeof wp.id === 'string') ok = downShepherd(parseInt(wp.id.slice(1), 10));
      else if (wp) ok = rout(wp.id, false);
      else if (hit && hit.point) ok = rout(nearestStanding(hit.point.x, hit.point.z, 2.2), false);
      return { damage: ok ? 1 : 0, killed: false, shatter: false };
    },
    dispose() { if (army === a) clearArmy(false); },
  };
  army = a;
  sheepMesh.count = soldierMesh.count = count;
  shepMesh.count = slingMesh.count = nShep;
  stoneMesh.count = MAX_STONES;
  sheepMesh.visible = soldierMesh.visible = shepMesh.visible = slingMesh.visible = stoneMesh.visible = true;
  writeInstances(0);
  G.addEnemy(a);
  return a;
}
const _col = new THREE.Color();

function nearestStanding(x, z, maxD) {
  let best = -1, bd = maxD * maxD;
  for (let i = 0; i < army.count; i++) {
    if (ust[i] !== STANDING) continue;
    const dx = ux[i] - x, dz = uz[i] - z, d = dx * dx + dz * dz;
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

/** Break one unit: the soldier bursts into wool, the sheep tumbles away and flees for good. */
function rout(i, trampled) {
  const a = army;
  if (!a || i < 0 || i >= a.count || ust[i] !== STANDING) return false;
  ust[i] = ROUTED; ut[i] = 0;
  a.routed++;
  if (!a.complete) a.hp = Math.max(1, a.count - a.routed);
  // thrown along the rider's line, splayed outward
  const p = G.player;
  let dx = ux[i] - p.pos.x, dz = uz[i] - p.pos.z;
  const d = Math.hypot(dx, dz) || 1;
  dx = dx / d + Math.sin(p.yaw) * 0.8; dz = dz / d + Math.cos(p.yaw) * 0.8;
  const n = Math.hypot(dx, dz) || 1, sp = 6.5 + useed[i] * 2.5;
  uvx[i] = (dx / n) * sp; uvz[i] = (dz / n) * sp;
  _pos.set(ux[i], uy[i] + 1.1, uz[i]);
  G.fx.burst('wool', _pos, _burst);
  _snd.volume = 0.7; _snd.pitch = 0.9 + useed[i] * 0.35;
  G.audio.play('sheep', _snd);
  if (trampled) G.addScore(40, _pos, '');
  // ploughing through a host: quick successive routs build a rolling shake
  a.chain = a.chainT > 0 ? a.chain + 1 : 1;
  a.chainT = 0.6;
  G.fx.shake(Math.min(0.15 + a.chain * 0.03, 0.4), 0.15);
  return true;
}

function downShepherd(i) {
  const a = army;
  if (!a || !(i >= 0) || i >= a.nShep || sst[i] !== STANDING) return false;
  sst[i] = ROUTED; stime[i] = 0; swind[i] = -1;
  a.shepUp--;
  const p = G.player;
  const dx = sx[i] - p.pos.x, dz = sz[i] - p.pos.z, d = Math.hypot(dx, dz) || 1;
  svx[i] = (dx / d) * 5.5; svz[i] = (dz / d) * 5.5;
  _pos.set(sx[i], sy[i] + 1.2, sz[i]);
  G.fx.burst('dust', _pos, _burst);
  G.fx.shake(0.25, 0.2);
  G.addScore(150, _pos, 'SHEPHERD');
  return true;
}

function completeArmy() {
  const a = army;
  a.complete = true; a.completeT = 0;
  for (let i = 0; i < a.count; i++) {
    if (ust[i] !== STANDING) continue;
    ust[i] = ROUTED; ut[i] = 0.75;                          // already past the tumble: just bolt
    const dx = ux[i] - G.player.pos.x, dz = uz[i] - G.player.pos.z, d = Math.hypot(dx, dz) || 1;
    uvx[i] = (dx / d) * 6; uvz[i] = (dz / d) * 6;
  }
  for (let i = 0; i < a.weakPoints.length; i++) a.weakPoints[i].active = false;
  for (let i = 0; i < a.hazards.length; i++) a.hazards[i].active = false;
  stOn.fill(0);
  G.hud.dialogue('SANCHO', 'Sheep, señor. I told you — sheep.', 5);
  G.killEnemy(a);
}

// ---------------------------------------------------------------- simulation
function updateUnits(dt, a, live) {
  const p = G.player, t = G.time, m = a.madness;
  const px = p.pos.x, pz = p.pos.z;
  // host frame: ranks face the player; the anchor creeps toward him
  let cxs = 0, czs = 0, n = 0;
  for (let i = 0; i < a.count; i++) if (ust[i] === STANDING) { cxs += ux[i]; czs += uz[i]; n++; }
  if (n > 0) { a.pos.x = cxs / n; a.pos.z = czs / n; a.pos.y = G.world.heightAt(a.pos.x, a.pos.z); }
  const vision = m > 0.5 && !a.complete;
  if (vision && !a.vision) { a.anchorX = a.pos.x; a.anchorZ = a.pos.z; }
  a.vision = vision;
  const adx = px - a.anchorX, adz = pz - a.anchorZ, ad = Math.hypot(adx, adz) || 1;
  if (vision) {
    a.hostYaw = dampAngle(a.hostYaw, Math.atan2(adx, adz), 1.2, dt);
    if (ad > 3) { a.anchorX += (adx / ad) * 2.3 * dt; a.anchorZ += (adz / ad) * 2.3 * dt; }
    a.vel.set((adx / ad) * 2.3, 0, (adz / ad) * 2.3);
  } else a.vel.set(0, 0, 0);
  const hs = Math.sin(a.hostYaw), hc = Math.cos(a.hostYaw);
  const trample = live && p.speed >= TRAMPLE_SPEED;

  for (let i = 0; i < a.count; i++) {
    const st = ust[i];
    if (st === GONE) continue;
    if (st === ROUTED) {
      ut[i] += dt;
      ux[i] += uvx[i] * dt; uz[i] += uvz[i] * dt;
      uy[i] = G.world.heightAt(ux[i], uz[i]);
      uyaw[i] = dampAngle(uyaw[i], Math.atan2(uvx[i], uvz[i]), 6, dt);
      uphase[i] += dt * 17;
      ufade[i] = damp(ufade[i], 0, 9, dt);
      const dx = ux[i] - px, dz = uz[i] - pz;
      if (ut[i] > 7 || dx * dx + dz * dz > 110 * 110) ust[i] = GONE;
      continue;
    }
    // --- standing: boids-lite
    let ax = 0, az = 0, speedMax;
    for (let j = 0; j < a.count; j++) {
      if (j === i || ust[j] !== STANDING) continue;
      const dx = ux[i] - ux[j], dz = uz[i] - uz[j], d2 = dx * dx + dz * dz;
      if (d2 < 2.9 && d2 > 1e-4) { const d = Math.sqrt(d2), w = (1.7 - d) / d; ax += dx * w * 3; az += dz * w * 3; }
    }
    const dpx = ux[i] - px, dpz = uz[i] - pz, dp2 = dpx * dpx + dpz * dpz;
    if (vision) {
      // march to the rank slot (slot offsets rotated into the host frame)
      const tx = a.anchorX + uslotX[i] * hc + uslotZ[i] * hs, tz = a.anchorZ - uslotX[i] * hs + uslotZ[i] * hc;
      const dx = tx - ux[i], dz = tz - uz[i], d = Math.hypot(dx, dz) || 1, pull = Math.min(d, 3) / d;
      ax += dx * pull * 1.2 + hs * 0.6; az += dz * pull * 1.2 + hc * 0.6;
      speedMax = 3.2;
    } else {
      // graze: drift on slow noise, stay with the flock, bolt from the horse and from giants
      const w = noise2(t * 0.11 + useed[i] * 40, useed[i] * 91);
      const wa = noise2(useed[i] * 57, t * 0.07) * TAU;
      const amble = smoothstep(0.1, 0.5, w) * 0.5;
      ax += Math.sin(wa) * amble; az += Math.cos(wa) * amble;
      const hx = a.homeX - ux[i], hz = a.homeZ - uz[i], hd = Math.hypot(hx, hz);
      if (hd > a.spread) { ax += (hx / hd) * (hd - a.spread) * 0.25; az += (hz / hd) * (hd - a.spread) * 0.25; }
      ax += (a.pos.x - ux[i]) * 0.02; az += (a.pos.z - uz[i]) * 0.02;
      speedMax = 0.9;
      if (dp2 < FLEE_RANGE * FLEE_RANGE) {
        const d = Math.sqrt(dp2) || 1, f = (1 - d / FLEE_RANGE) * 9;
        ax += (dpx / d) * f; az += (dpz / d) * f; speedMax = 5.5;
      }
      for (let e = 0; e < G.enemies.length; e++) {
        const en = G.enemies[e];
        if (en.type !== 'giant' || !en.alive) continue;
        const gx = ux[i] - en.pos.x, gz = uz[i] - en.pos.z, gd = Math.hypot(gx, gz) || 1;
        if (gd < 30) { const f = (1 - gd / 30) * 8; ax += (gx / gd) * f; az += (gz / gd) * f; speedMax = 5.5; }
      }
    }
    const al = Math.hypot(ax, az);
    if (al > speedMax) { ax *= speedMax / al; az *= speedMax / al; }
    uvx[i] = damp(uvx[i], ax, 3.5, dt); uvz[i] = damp(uvz[i], az, 3.5, dt);
    ux[i] += uvx[i] * dt; uz[i] += uvz[i] * dt;
    uy[i] = G.world.heightAt(ux[i], uz[i]);
    const sp = Math.hypot(uvx[i], uvz[i]);
    if (vision) uyaw[i] = dampAngle(uyaw[i], a.hostYaw + (useed[i] - 0.5) * 0.3, 2.5, dt);
    else if (sp > 0.15) uyaw[i] = dampAngle(uyaw[i], Math.atan2(uvx[i], uvz[i]), 4, dt);
    uphase[i] += dt * (2 + sp * 4.2);
    ufade[i] = damp(ufade[i], m, 5, dt);
    if (trample && dp2 < TRAMPLE_R2) rout(i, true);
  }
}

function updateShepherds(dt, a, live) {
  const p = G.player, px = p.pos.x, pz = p.pos.z;
  const pvx = Math.sin(p.yaw) * p.speed, pvz = Math.cos(p.yaw) * p.speed;
  for (let i = 0; i < a.nShep; i++) {
    if (sst[i] === GONE) continue;
    if (sst[i] === ROUTED) {
      stime[i] += dt;
      sx[i] += svx[i] * dt; sz[i] += svz[i] * dt; sy[i] = G.world.heightAt(sx[i], sz[i]);
      syaw[i] = dampAngle(syaw[i], Math.atan2(svx[i], svz[i]), 5, dt);
      sspin[i] = damp(sspin[i], Math.PI, 6, dt);
      if (stime[i] > 6) sst[i] = GONE;
      continue;
    }
    const dx = px - sx[i], dz = pz - sz[i], d = Math.hypot(dx, dz);
    if (d < 120) syaw[i] = dampAngle(syaw[i], Math.atan2(dx, dz), 3, dt);
    if (live && p.speed >= TRAMPLE_SPEED && d < 1.5) { downShepherd(i); continue; }
    if (!live || a.complete) { sspin[i] = damp(sspin[i], Math.PI, 4, dt); continue; }
    if (swind[i] >= 0) {
      // wind-up: the whirl accelerates (anticipation), release at the top of the last turn
      swind[i] += dt;
      sspin[i] += dt * (5 + swind[i] * 20);
      if (swind[i] >= 1.1) { loose(i, a, d, pvx, pvz); swind[i] = -1; scool[i] = 3.2 + (rnd() - 0.5) * 0.6; }
    } else {
      sspin[i] = dampAngle(sspin[i], Math.PI, 5, dt);
      scool[i] -= dt;
      if (scool[i] <= 0 && d > 14 && d < 70 && a.madness > 0.3) {
        swind[i] = 0;
        _pos.set(sx[i], sy[i] + 1.6, sz[i]); _snd.volume = 0.5; _snd.pitch = 0.8;
        G.audio.play('whoosh', _snd);
      }
    }
  }
}

/** Shepherd i releases a stone on a ballistic arc at where the rider will be. */
function loose(i, a, dist, pvx, pvz) {
  let s = -1;
  for (let k = 0; k < MAX_STONES; k++) if (!stOn[k]) { s = k; break; }
  if (s < 0) return;
  const p = G.player;
  const T = clamp(0.75 + dist / 80, 0.9, 1.4);
  const tx = p.pos.x + pvx * T, tz = p.pos.z + pvz * T;
  const ty = G.world.heightAt(tx, tz) + 1.4;
  const P = stP[s].set(sx[i] - Math.cos(syaw[i]) * 0.3, sy[i] + 2.3, sz[i] + Math.sin(syaw[i]) * 0.3);
  // solve the arc for flight time T: y = y0 + vy T - g T^2 / 2
  stV[s].set((tx - P.x) / T, (ty - P.y + 0.5 * GRAVITY * T * T) / T, (tz - P.z) / T);
  stOn[s] = 1; stTrail[s] = 0;
  const hz = a.hazards[MAX_JABS + s];
  hz.a.copy(P); hz.b.copy(P); hz.active = false;
  _pos.copy(P); _snd.volume = 0.8; _snd.pitch = 1.25;
  G.audio.play('whoosh', _snd);
}

function updateStones(dt, a) {
  for (let s = 0; s < MAX_STONES; s++) {
    const hz = a.hazards[MAX_JABS + s];
    if (!stOn[s]) { hz.active = false; continue; }
    const P = stP[s], V = stV[s];
    hz.a.copy(P);
    V.y -= GRAVITY * dt;
    P.addScaledVector(V, dt);
    hz.b.copy(P);
    const ground = G.world.heightAt(P.x, P.z);
    hz.active = V.y < 0 && P.y - ground < 3;            // only dangerous on the way down, at rider height
    stTrail[s] -= dt;
    if (stTrail[s] <= 0) { stTrail[s] = 0.14; G.fx.burst('dust', P, _one); }
    if (P.y <= ground + 0.05) {
      stOn[s] = 0; hz.active = false;
      P.y = ground + 0.1;
      G.fx.burst('stone', P, _dust);
    }
  }
}

/** Refresh the pooled weak points: the NEAR_WP standing units closest to the player + live shepherds. */
function updateWeakPoints(a) {
  const p = G.player;
  let n = 0;
  for (let i = 0; i < a.count; i++) {
    if (ust[i] !== STANDING) continue;
    const dx = ux[i] - p.pos.x, dz = uz[i] - p.pos.z, d = dx * dx + dz * dz;
    if (n === NEAR_WP && d >= nearD[n - 1]) continue;
    let k = n < NEAR_WP ? n++ : NEAR_WP - 1;             // insertion into the sorted top-N
    while (k > 0 && nearD[k - 1] > d) { nearD[k] = nearD[k - 1]; nearIdx[k] = nearIdx[k - 1]; k--; }
    nearD[k] = d; nearIdx[k] = i;
  }
  for (let k = 0; k < NEAR_WP; k++) {
    const wp = a.weakPoints[k];
    wp.active = k < n && !a.complete;
    if (wp.active) { const i = nearIdx[k]; wp.id = i; wp.pos.set(ux[i], uy[i] + 1.1, uz[i]); }
  }
  for (let i = 0; i < MAX_SHEP; i++) {
    const wp = a.weakPoints[NEAR_WP + i];
    wp.active = i < a.nShep && sst[i] === STANDING && !a.complete;
    if (wp.active) wp.pos.set(sx[i], sy[i] + 1.2, sz[i]);
  }
  return n;
}

/** A rider who dawdles inside the host gets the pikes. */
function updateJabs(dt, a, nNear) {
  const p = G.player;
  for (let k = 0; k < MAX_JABS; k++) {
    if (jabT[k] > 0) { jabT[k] -= dt; if (jabT[k] <= 0) a.hazards[k].active = false; }
  }
  const inside = a.vision && nNear > 0 && nearD[0] < 16;
  a.idleT = inside && p.speed < 3 ? a.idleT + dt : 0;
  a.jabCool -= dt;
  if (a.idleT < 1.5 || a.jabCool > 0) return;
  a.jabCool = 0.9;
  for (let k = 0; k < MAX_JABS && k < nNear; k++) {
    if (nearD[k] > 16) break;
    const i = nearIdx[k], hz = a.hazards[k];
    const dx = p.pos.x - ux[i], dz = p.pos.z - uz[i], d = Math.hypot(dx, dz) || 1;
    hz.a.set(ux[i], uy[i] + 1.3, uz[i]);
    hz.b.set(ux[i] + (dx / d) * Math.min(d, 3.4), uy[i] + 1.5, uz[i] + (dz / d) * Math.min(d, 3.4));
    hz.active = true; jabT[k] = 0.25;
  }
  _pos.copy(p.pos); _pos.y += 1.4; _snd.volume = 0.5; _snd.pitch = 1.5;
  G.audio.play('whoosh', _snd);
}

function writeInstances(time) {
  const a = army;
  const anim = aAnim.array, inst = aInst.array;
  for (let i = 0; i < a.count; i++) {
    const st = ust[i];
    if (st === GONE) { sheepMesh.setMatrixAt(i, _zero); soldierMesh.setMatrixAt(i, _zero); inst[i * 4] = 0; continue; }
    const sp = Math.hypot(uvx[i], uvz[i]);
    let y = uy[i], roll = 0, pitch = 0, k = 0.92 + useed[i] * 0.2;
    if (st === ROUTED) {
      if (ut[i] < 0.7) {                                    // bowled over: one hopping barrel roll
        const u = ut[i] / 0.7;
        roll = u * TAU * (useed[i] > 0.5 ? 1 : -1);
        y += Math.sin(u * Math.PI) * 0.9 + 0.3 * Math.sin(u * Math.PI);
      } else y += Math.abs(Math.sin(uphase[i] * 0.5)) * 0.12;   // bounding gallop
      k *= 1 - smoothstep(5.5, 7, ut[i]);
    } else if (sp < 0.12) pitch = 0.16 * smoothstep(0.0, 0.6, noise2(time * 0.2 + useed[i] * 30, 3.3));  // head down, grazing
    _eul.set(pitch, uyaw[i], roll);
    _m4.compose(_pos.set(ux[i], y, uz[i]), _quat.setFromEuler(_eul), _scl.set(k, k, k));
    sheepMesh.setMatrixAt(i, _m4);
    anim[i * 2] = uphase[i];
    anim[i * 2 + 1] = Math.min(0.03 + sp * 0.05, 0.2);

    // apparition towers over the sheep; marching bob keyed to the same gait phase
    const f = ufade[i];
    if (f < 0.02) { soldierMesh.setMatrixAt(i, _zero); inst[i * 4] = 0; continue; }
    const grow = st === ROUTED ? 1 + (1 - f) * 0.5 : 0.75 + 0.25 * f;     // rises on arrival, swells as it bursts
    const h = (1.08 + useed[i] * 0.16) * grow;
    _eul.set(0.05 * Math.sin(uphase[i] * 0.5), uyaw[i], 0.03 * Math.sin(uphase[i] * 0.5 + 1));
    _m4.compose(_pos.set(ux[i], uy[i] + 0.05 + Math.abs(Math.sin(uphase[i] * 0.5)) * 0.07, uz[i]), _quat.setFromEuler(_eul), _scl.set(h, h, h));
    soldierMesh.setMatrixAt(i, _m4);
    inst[i * 4] = f;
  }
  sheepMesh.instanceMatrix.needsUpdate = true;
  soldierMesh.instanceMatrix.needsUpdate = true;
  aAnim.needsUpdate = true; aInst.needsUpdate = true;

  for (let i = 0; i < a.nShep; i++) {
    if (sst[i] === GONE) { shepMesh.setMatrixAt(i, _zero); slingMesh.setMatrixAt(i, _zero); continue; }
    let pitch = 0, y = sy[i], k = 1;
    if (sst[i] === ROUTED) {
      const u = clamp01(stime[i] / 0.6);
      pitch = Math.sin(u * Math.PI) * 1.2 + 0.3;           // knocked sprawling, then scrambling away bent double
      y += Math.sin(u * Math.PI) * 0.3;
      k = 1 - smoothstep(4.5, 6, stime[i]);
    } else if (swind[i] >= 0) pitch = -0.12 * Math.min(swind[i] * 2, 1);   // leans back into the throw
    _eul.set(pitch, syaw[i], 0);
    _quat.setFromEuler(_eul);
    _m4.compose(_pos.set(sx[i], y, sz[i]), _quat, _scl.set(k, k, k));
    shepMesh.setMatrixAt(i, _m4);
    // sling whirls in the plane facing the rider (about the shepherd's forward axis) from the right shoulder
    _v.set(-0.3, 1.38, 0.05).multiplyScalar(k).applyQuaternion(_quat);
    _q2.setFromAxisAngle(_axisZ, sspin[i]);
    _quat.multiply(_q2);
    const reach = sst[i] === STANDING && swind[i] >= 0 ? 1 : 0.62;         // cord hangs short when idle
    _m4.compose(_pos.set(sx[i] + _v.x, y + _v.y, sz[i] + _v.z), _quat, _scl.set(k, k * reach, k));
    slingMesh.setMatrixAt(i, _m4);
  }
  shepMesh.instanceMatrix.needsUpdate = true;
  slingMesh.instanceMatrix.needsUpdate = true;

  for (let s = 0; s < MAX_STONES; s++) {
    if (!stOn[s]) { stoneMesh.setMatrixAt(s, _zero); continue; }
    _eul.set(time * 9 + s, time * 7, 0);
    _m4.compose(stP[s], _quat.setFromEuler(_eul), _scl.set(1, 1, 1));
    stoneMesh.setMatrixAt(s, _m4);
  }
  stoneMesh.instanceMatrix.needsUpdate = true;
}

function updateArmy(dt, game) {
  const a = army, p = game.player;
  const live = game.state === 'playing';
  // --- the vision: ramps in over 3 s once the knight is near, collapses over 2 s when the host breaks
  const dx = p.pos.x - a.pos.x, dz = p.pos.z - a.pos.z;
  const near = dx * dx + dz * dz < VISION_RANGE * VISION_RANGE;
  // killed from outside (game.killEnemy by the director / a debug skip): run our own rout so the vision
  // collapses and the controller is dropped — otherwise a dead army keeps world.madness pinned forever
  if (!a.alive && !a.complete) completeArmy();
  if (a.complete) a.madness = Math.max(0, a.madness - dt / 2);
  else if (near && live) a.madness = Math.min(1, a.madness + dt / 3);
  a.chainT -= dt;

  updateUnits(dt, a, live);
  updateShepherds(dt, a, live);
  if (!a.complete) {
    updateStones(dt, a);
    const n = updateWeakPoints(a);
    if (live) updateJabs(dt, a, n);
    if (live && a.routed >= a.count * 0.85 && a.shepUp <= 0) completeArmy();
  }

  // ambience: bleats in reality, the tramp and dust of a host in the vision
  a.bleatT -= dt;
  if (a.bleatT <= 0) {
    a.bleatT = 2.2 + rnd() * 4;
    const i = Math.floor(rnd() * a.count);
    if (ust[i] !== GONE && dx * dx + dz * dz < 90 * 90) {
      _pos.set(ux[i], uy[i] + 0.6, uz[i]); _snd.volume = 0.35 * (1 - 0.5 * a.madness); _snd.pitch = 0.85 + rnd() * 0.4;
      game.audio.play('sheep', _snd);
    }
  }
  a.dustT -= dt;
  if (a.vision && a.dustT <= 0) {
    a.dustT = 0.22 / Math.max(0.3, game.quality.density);
    const i = Math.floor(rnd() * a.count);
    if (ust[i] === STANDING) game.fx.burst('dust', _pos.set(ux[i], uy[i] + 0.2, uz[i]), _dust);
  }

  soldierMat.uniforms.uTime.value = game.time;
  soldierMat.uniforms.uMad.value = game.world.madness;
  soldierMat.uniforms.uSun.value.copy(game.world.sunDir);
  soldierMat.uniforms.uSunCol.value.copy(game.world.sunColor);
  soldierMesh.visible = a.madness > 0.01;
  writeInstances(game.time);

  if (a.complete) {
    a.completeT += dt;
    if (a.completeT > 5) clearArmy(true);                 // sheep have run off: drop the controller
  }
}

export default {
  name: 'sheep',
  init(game) {
    G = game;
    buildMeshes();
    game.spawners.army = spawnArmy;
    game.events.on('run:start', () => clearArmy(false));
    // a stone that connects (or rings off the shield) is spent
    game.events.on('player:hurt', (e) => {
      if (!army || !e || e.kind !== 'stone') return;
      for (let s = 0; s < MAX_STONES; s++) {
        if (!stOn[s] || stP[s].distanceToSquared(game.player.pos) > 16) continue;
        stOn[s] = 0; army.hazards[MAX_JABS + s].active = false;
        game.fx.burst('stone', stP[s], _dust);
      }
    });
    game.debug.spawnArmy = (dist = 80, count = 46) => {
      const p = game.player;
      return game.spawn('army', { pos: { x: p.pos.x + Math.sin(p.yaw) * dist, z: p.pos.z + Math.cos(p.yaw) * dist }, count });
    };
    game.debug.routAll = () => {
      if (!army) return;
      for (let i = 0; i < army.count; i++) rout(i, false);
      for (let i = 0; i < army.nShep; i++) downShepherd(i);
    };
  },
  update(dt, game) {
    if (!army) return;
    try {
      updateArmy(dt, game);
    } catch (err) {
      console.warn('[module:sheep] update failed, army removed', err);
      clearArmy(true);
    }
  },
};
