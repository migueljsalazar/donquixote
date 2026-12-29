// PARTICLES & EFFECTS — game.fx.burst / game.fx.shockwave, ambient atmosphere, lance-tip trail.
//
// Everything here is GPU-driven and stateless on the CPU: a particle's attributes are written once at
// spawn (ring buffer, interleaved, only the written range is uploaded) and the vertex shader integrates
// the drag-damped ballistic path analytically from (uTime - spawnTime). Draw calls: dust/debris batch,
// additive spark/ember batch, ambient motes/ash/wind-streaks, shockwave rings, lance trail  (= 5).
import * as THREE from './three.js';
import { clamp, clamp01, damp, smoothstep, fbm2, mulberry32, GLSL_NOISE, TAU } from './util.js';

const STRIDE = 24;            // floats per particle: 6 x vec4
const MAX_NORMAL = 2500;      // normal-blended slots (dust, clods, splinters, chips, wool, canvas)
const MAX_ADD = 1000;         // additive slots (sparks, embers)
const NO_GROUND = -1e5;
const RINGS = 4;
const TRAIL_N = 17;           // ribbon points (16 segments)
const TRAIL_LIFE = 0.32;      // seconds a ribbon point stays visible
const EMITTERS = 4;

// atlas cells (4 x 2)
const C_SMOKE = 0, C_CLOD = 1, C_SPARK = 2, C_SPLINTER = 3, C_CHIP = 4, C_WOOL = 5, C_EMBER = 6, C_CLOTH = 7;

const rnd = mulberry32(0x51f0a7);
const rs = () => rnd() * 2 - 1;

// ------------------------------------------------------------------ module state (no per-frame allocation)
let G = null;
const shared = {
  uTime: { value: 0 },
  uMadness: { value: 0 },
  uSunDir: { value: new THREE.Vector3(-0.55, 0.32, 0.77).normalize() },
  uSunColor: { value: new THREE.Color(1, 0.82, 0.6) },
  uFogColor: { value: new THREE.Color(0.85, 0.76, 0.62) },
  uFog: { value: new THREE.Vector4(0.0021, 0, 1, 1) },   // density, near, far, mode (0 none, 1 exp2, 2 linear)
  uWind: { value: new THREE.Vector3(2, 0, 0.9) },        // m/s
  uAtlas: { value: null },
};
let batchN = null, batchA = null;
let ambient = null, ambientU = null;
let rings = null, ringCursor = 0;
let trail = null;
const trailPts = [];
const trailAge = new Float32Array(TRAIL_N);
let trailHead = 0, trailAcc = 0;
const emitters = [];
let gallopAcc = 0, emitAcc = 0, streak = 0;

const _dir = new THREE.Vector3(), _v = new THREE.Vector3(), _a = new THREE.Vector3(), _b = new THREE.Vector3();
const _p = new THREE.Vector3(), _col = new THREE.Color(), _n = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

// ------------------------------------------------------------------ procedural atlas
function poly(ctx, cx, cy, pts, fill) {
  ctx.beginPath();
  for (let i = 0; i < pts.length; i += 2) {
    if (i === 0) ctx.moveTo(cx + pts[i], cy + pts[i + 1]); else ctx.lineTo(cx + pts[i], cy + pts[i + 1]);
  }
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

function buildAtlas() {
  const S = 128, cv = document.createElement('canvas');
  cv.width = S * 4; cv.height = S * 2;
  const ctx = cv.getContext('2d');
  const r = mulberry32(77);
  const cell = (i) => [(i % 4) * S + S / 2, Math.floor(i / 4) * S + S / 2];

  // 0: billowy smoke puff — radial falloff eroded by fbm, grey shading for volume
  const img = ctx.createImageData(S, S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const nx = (x + 0.5) / S * 2 - 1, ny = (y + 0.5) / S * 2 - 1;
      const rad = Math.hypot(nx, ny);
      const n = fbm2(nx * 2.4 + 3.1, ny * 2.4 - 1.7, 4);
      let a = clamp01((1 - rad) * 1.7 + n * 0.75 - 0.12);
      a = a * a * (3 - 2 * a) * (1 - smoothstep(0.72, 0.98, rad));
      const shade = clamp01(0.78 + 0.22 * fbm2(nx * 3.3 - 8, ny * 3.3 + 5, 3) - ny * 0.12);
      const o = (y * S + x) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = shade * 255;
      img.data[o + 3] = a * 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // 1: dirt clod — lumpy blob with a lit side
  let [cx, cy] = cell(C_CLOD);
  let pts = [];
  for (let i = 0; i < 11; i++) { const a = i / 11 * TAU, d = 30 + r() * 16; pts.push(Math.cos(a) * d, Math.sin(a) * d * 0.85); }
  poly(ctx, cx, cy, pts, '#8f8f8f');
  ctx.save(); ctx.clip();
  let gr = ctx.createLinearGradient(cx - 30, cy - 40, cx + 30, cy + 40);
  gr.addColorStop(0, 'rgba(255,255,255,0.9)'); gr.addColorStop(0.5, 'rgba(160,160,160,0.2)'); gr.addColorStop(1, 'rgba(40,40,40,0.8)');
  ctx.fillStyle = gr; ctx.fillRect(cx - 64, cy - 64, 128, 128);
  ctx.restore();

  // 2: spark streak — hot elongated core
  [cx, cy] = cell(C_SPARK);
  ctx.save(); ctx.translate(cx, cy); ctx.scale(1, 0.16);
  gr = ctx.createRadialGradient(0, 0, 0, 0, 0, 58);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.25, 'rgba(255,255,255,0.75)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(0, 0, 58, 0, TAU); ctx.fill();
  ctx.restore();

  // 3: wood splinter — long jagged shard with grain
  [cx, cy] = cell(C_SPLINTER);
  poly(ctx, cx, cy, [-54, -3, -30, -9, -6, -6, 22, -11, 52, -1, 30, 5, 8, 9, -20, 6, -40, 8], '#d8d8d8');
  ctx.save(); ctx.clip();
  ctx.strokeStyle = 'rgba(70,70,70,0.6)'; ctx.lineWidth = 1.5;
  for (let i = -3; i <= 3; i++) { ctx.beginPath(); ctx.moveTo(cx - 56, cy + i * 3.2 + r() * 2); ctx.lineTo(cx + 56, cy + i * 3.2 + r() * 2); ctx.stroke(); }
  ctx.fillStyle = 'rgba(0,0,0,0.25)'; ctx.fillRect(cx - 64, cy + 2, 128, 20);
  ctx.restore();

  // 4: stone chip — angular facets
  [cx, cy] = cell(C_CHIP);
  poly(ctx, cx, cy, [-38, -8, -14, -34, 22, -30, 42, -4, 26, 30, -10, 36, -34, 18], '#b9b9b9');
  poly(ctx, cx, cy, [-38, -8, -14, -34, 22, -30, 2, -4], '#f2f2f2');
  poly(ctx, cx, cy, [2, -4, 42, -4, 26, 30, -10, 36], '#7c7c7c');

  // 5: wool tuft — overlapping soft lobes
  [cx, cy] = cell(C_WOOL);
  for (let i = 0; i < 9; i++) {
    const a = r() * TAU, d = r() * 22, x = cx + Math.cos(a) * d, y = cy + Math.sin(a) * d, rr = 16 + r() * 14;
    gr = ctx.createRadialGradient(x, y - 3, 0, x, y, rr);
    gr.addColorStop(0, 'rgba(255,255,255,0.95)'); gr.addColorStop(0.6, 'rgba(225,225,225,0.55)'); gr.addColorStop(1, 'rgba(200,200,200,0)');
    ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(x, y, rr, 0, TAU); ctx.fill();
  }

  // 6: ember dot — white-hot core, soft halo
  [cx, cy] = cell(C_EMBER);
  gr = ctx.createRadialGradient(cx, cy, 0, cx, cy, 56);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.14, 'rgba(255,255,255,0.9)');
  gr.addColorStop(0.35, 'rgba(255,255,255,0.22)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(cx, cy, 56, 0, TAU); ctx.fill();

  // 7: canvas scrap — ragged torn cloth with a fold
  [cx, cy] = cell(C_CLOTH);
  poly(ctx, cx, cy, [-40, -30, -18, -36, 6, -28, 34, -34, 42, -8, 36, 14, 44, 32, 14, 38, -8, 30, -30, 40, -44, 12, -36, -8], '#e4e4e4');
  ctx.save(); ctx.clip();
  gr = ctx.createLinearGradient(cx - 44, cy, cx + 44, cy);
  gr.addColorStop(0, 'rgba(0,0,0,0.25)'); gr.addColorStop(0.4, 'rgba(255,255,255,0.3)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.3)'); gr.addColorStop(1, 'rgba(255,255,255,0.15)');
  ctx.fillStyle = gr; ctx.fillRect(cx - 64, cy - 64, 128, 128);
  ctx.restore();

  const tex = new THREE.CanvasTexture(cv);
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.colorSpace = THREE.NoColorSpace;      // greyscale shading masks — colour comes from the instance
  return tex;
}

// ------------------------------------------------------------------ shaders
const FOG_FN = /* glsl */ `
float dqFog(float dist){
  if (uFog.w < 0.5) return 0.0;
  if (uFog.w < 1.5) return 1.0 - exp(-uFog.x * uFog.x * dist * dist);
  return smoothstep(uFog.y, uFog.z, dist);
}`;

const PARTICLE_VS = /* glsl */ `
attribute vec4 a0;   // origin xyz, spawn time
attribute vec4 a1;   // velocity xyz, life
attribute vec4 a2;   // size start, size end, rotation, spin
attribute vec4 a3;   // colour rgb, alpha
attribute vec4 a4;   // atlas cell, gravity, drag, wind influence
attribute vec4 a5;   // ground y, stretch (>0) / flutter (<0), fade-in, fade-out start
uniform float uTime, uMadness;
uniform vec3 uSunDir, uSunColor, uFogColor, uWind;
uniform vec4 uFog;
varying vec2 vUv;
varying vec4 vColor;
varying float vFog;
${FOG_FN}
void main(){
  float t = uTime - a0.w;
  float u = t / max(a1.w, 1e-4);
  if (a1.w <= 0.0 || u < 0.0 || u >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vUv = vec2(0.0); vColor = vec4(0.0); vFog = 0.0; return; }
  // linear drag: v(t) = (v0 - vT) e^{-kt} + vT, with terminal velocity vT = wind + gravity/k
  float k = max(a4.z, 0.05);
  vec3 vT = uWind * a4.w + vec3(0.0, -a4.y / k, 0.0);
  float e = exp(-k * t);
  vec3 p = a0.xyz + (a1.xyz - vT) * (1.0 - e) / k + vT * t;
  vec3 vel = (a1.xyz - vT) * e + vT;
  float seed = fract(a0.w * 7.31 + a2.z * 1.37);
  float flutter = max(-a5.y, 0.0);
  p.xz += vec2(sin(t * 3.1 + seed * 40.0), cos(t * 2.3 + seed * 23.0)) * flutter * 0.3 * min(t * 2.0, 1.0);
  // ground: one small damped hop, then rest
  float d = p.y - a5.x;
  if (d < 0.0) p.y = a5.x + (-d) * 0.3 * exp(d * 1.5);

  float s = mix(a2.x, a2.y, 1.0 - (1.0 - u) * (1.0 - u));
  float alpha = a3.a * clamp(u / max(a5.z, 1e-3), 0.0, 1.0) * (1.0 - smoothstep(a5.w, 1.0, u));

  vec4 mv = viewMatrix * vec4(p, 1.0);
  // perf: a puff close enough to fill the screen is pure overdraw (riding through a dust cloud stacked hundreds of
  // full-screen blended layers): fade it out as it nears the camera and drop it once invisible.
  alpha *= smoothstep(0.8, 2.2, -mv.z / max(s, 0.02));
  if (alpha < 0.004) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vUv = vec2(0.0); vColor = vec4(0.0); vFog = 0.0; return; }
  vec2 c = position.xy;
  float stretch = max(a5.y, 0.0);
  if (stretch > 0.0) {
    vec2 vv = (viewMatrix * vec4(vel, 0.0)).xy;
    float sp = length(vv);
    vec2 ax = sp > 1e-3 ? vv / sp : vec2(1.0, 0.0);
    mv.xy += ax * c.x * s * (1.0 + stretch * sp * 0.35) + vec2(-ax.y, ax.x) * c.y * s;
  } else {
    float rot = a2.z + a2.w * (1.0 - exp(-1.5 * t)) / 1.5;   // spin decays as the piece settles
    float cs = cos(rot), sn = sin(rot);
    c.x *= mix(1.0, cos(t * 6.0 + seed * 30.0), min(flutter, 1.0));   // cloth flips edge-on
    mv.xy += vec2(c.x * cs - c.y * sn, c.x * sn + c.y * cs) * s;
  }
  gl_Position = projectionMatrix * mv;

  float cell = floor(a4.x + 0.5);
  vUv = (vec2(mod(cell, 4.0), floor(cell / 4.0)) + vec2(uv.x, 1.0 - uv.y)) * vec2(0.25, 0.5);
  float dist = length(mv.xyz);
  vFog = dqFog(dist);
  vec3 col = a3.rgb;
#ifdef ADDITIVE
  float flick = 0.7 + 0.3 * sin(t * 23.0 + seed * 60.0);
  col *= flick * (1.0 + uMadness * 0.8);
  col.gb *= 1.0 - uMadness * 0.25;
#else
  float puff = 1.0 - step(0.5, cell);
  // Quixote's vision: dust turns rust-red and charcoal
  vec3 mad = mix(vec3(0.46, 0.17, 0.09), vec3(0.10, 0.085, 0.08), seed);
  col = mix(col, mad, uMadness * 0.8 * puff);
  // backlight: forward scattering toward the sun is what sells golden-hour dust
  vec3 V = normalize(p - cameraPosition);
  float back = pow(max(dot(V, uSunDir), 0.0), 4.0);
  vec3 light = uFogColor * 0.5 + uSunColor * (0.5 + back * (0.6 + 1.3 * puff));
  col *= light;
  alpha *= mix(1.0, smoothstep(0.5, 3.0, dist), puff);   // puffs never slap the lens
#endif
  vColor = vec4(col, alpha);
}`;

const PARTICLE_FS = /* glsl */ `
uniform sampler2D uAtlas;
uniform vec3 uFogColor;
varying vec2 vUv;
varying vec4 vColor;
varying float vFog;
void main(){
  vec4 tex = texture2D(uAtlas, vUv);
  float a = tex.a * vColor.a;
  if (a < 0.004) discard;
#ifdef ADDITIVE
  gl_FragColor = vec4(vColor.rgb * tex.rgb * (1.0 - vFog), a);
#else
  gl_FragColor = vec4(mix(vColor.rgb * tex.rgb, uFogColor, vFog), a * (1.0 - vFog * 0.7));
#endif
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const AMBIENT_VS = /* glsl */ `
attribute vec4 aSeed;   // xyz random 0..1, w = type (0 mote, 1 ember, 2 wind streak) + random fraction
uniform float uTime, uMadness, uStreak;
uniform vec3 uSunDir, uSunColor, uWind, uStreakDir;
varying vec2 vQ;
varying vec4 vColor;
varying float vKind;
void main(){
  float type = floor(aSeed.w), h = fract(aSeed.w);
  vec3 B = type > 1.5 ? vec3(36.0, 9.0, 36.0) : vec3(22.0, 9.0, 22.0);
  vec3 vel = uWind * 0.35 + vec3(sin(h * 40.0), 0.4 * sin(h * 91.0), cos(h * 57.0)) * 0.12;
  if (type > 0.5 && type < 1.5) vel = uWind * 0.8 + vec3(0.0, -0.7 - h * 0.6, 0.0);
  vec3 p = aSeed.xyz * B + vel * uTime;
  p += vec3(sin(uTime * 0.7 + h * 50.0), sin(uTime * 0.9 + h * 33.0), cos(uTime * 0.6 + h * 71.0)) * 0.25 * step(type, 1.5);
  p = mod(p - cameraPosition, B) - 0.5 * B + cameraPosition;      // box wraps around the camera
  float dist = length(p - cameraPosition);
  float fade = (1.0 - smoothstep(B.x * 0.3, B.x * 0.5, dist)) * smoothstep(0.6, 2.5, dist);
  float gate = type < 0.5 ? 1.0 - 0.5 * uMadness : (type < 1.5 ? smoothstep(0.3, 0.6, uMadness) : uStreak);
  float vis = fade * gate;
  if (vis < 0.004) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vQ = vec2(0.0); vColor = vec4(0.0); vKind = 0.0; return; }
  vec4 mv = viewMatrix * vec4(p, 1.0);
  vec2 c = position.xy * 2.0;
  float back = pow(max(dot((p - cameraPosition) / dist, uSunDir), 0.0), 3.0);
  if (type > 1.5) {
    vec3 ax = normalize((viewMatrix * vec4(uStreakDir, 0.0)).xyz);
    vec3 side = normalize(cross(ax, mv.xyz));
    mv.xyz += ax * c.x * (1.2 + 1.8 * h) + side * c.y * max(0.008, dist * 0.0013);
    vColor = vec4(uSunColor * 0.8 + 0.15, vis * (0.07 + 0.08 * back));
  } else if (type > 0.5) {
    mv.xy += c * max(0.018 + 0.02 * h, dist * 0.0022);
    vColor = vec4(vec3(1.0, 0.42, 0.1) * (1.3 + 0.9 * sin(uTime * 9.0 + h * 80.0)), vis * 0.9);
  } else {
    mv.xy += c * max(0.010 + 0.016 * h, dist * 0.0018);
    float tw = 0.6 + 0.4 * sin(uTime * 2.0 + h * 60.0);
    vColor = vec4(uSunColor * (0.3 + 1.9 * back) * tw, vis * 0.6);
  }
  vKind = step(1.5, type);
  vQ = c;
  gl_Position = projectionMatrix * mv;
}`;

const AMBIENT_FS = /* glsl */ `
varying vec2 vQ;
varying vec4 vColor;
varying float vKind;
void main(){
  float dotA = 1.0 - smoothstep(0.0, 1.0, length(vQ));
  float lineA = (1.0 - vQ.x * vQ.x) * (1.0 - abs(vQ.y));
  gl_FragColor = vec4(vColor.rgb, vColor.a * mix(dotA, lineA, vKind));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const RING_VS = /* glsl */ `
attribute vec4 r0;   // centre xyz, spawn time
attribute vec4 r1;   // ground normal xyz, radius
attribute vec4 r2;   // colour rgb, duration
uniform float uTime;
uniform vec4 uFog;
varying vec2 vQ;
varying vec3 vCol;
varying float vU, vFog;
${FOG_FN}
void main(){
  float u = (uTime - r0.w) / max(r2.w, 1e-3);
  if (r2.w <= 0.0 || u < 0.0 || u >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vQ = vec2(0.0); vCol = vec3(0.0); vU = 1.0; vFog = 0.0; return; }
  vec3 n = normalize(r1.xyz);
  vec3 tx = normalize(cross(vec3(0.0, 0.0, 1.0), n));
  vec3 tz = cross(tx, n);
  vec3 p = r0.xyz + (tx * position.x + tz * position.z) * r1.w * 1.1;
  vec4 mv = viewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  vQ = position.xz * 1.1;
  vCol = r2.rgb;
  vU = u;
  vFog = dqFog(length(mv.xyz));
}`;

const RING_FS = /* glsl */ `
uniform float uTime;
uniform vec3 uSunColor, uFogColor;
varying vec2 vQ;
varying vec3 vCol;
varying float vU, vFog;
${GLSL_NOISE}
void main(){
  float r = length(vQ);
  float front = 1.0 - pow(1.0 - vU, 3.0);                 // ease-out expansion, 0..1 of the final radius
  float ang = atan(vQ.y, vQ.x);
  float n = dqNoise(vec2(ang * 5.0, r * 9.0 - uTime * 1.5));
  float edge = smoothstep(front - 0.05, front, r) * (1.0 - smoothstep(front, front + 0.015, r));
  float wake = smoothstep(front - 0.5, front, r) * (1.0 - step(front, r)) * (0.35 + 0.65 * n);
  float fade = pow(1.0 - vU, 1.5);
  float a = (edge * 0.85 + wake * 0.4) * fade;
  if (a < 0.004) discard;
  vec3 col = vCol * (uFogColor * 0.5 + uSunColor * (0.7 + edge * 1.1));
  gl_FragColor = vec4(mix(col, uFogColor, vFog), a * (1.0 - vFog * 0.7));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const TRAIL_VS = /* glsl */ `
attribute vec2 aFade;   // alpha, side (-1 / +1)
varying vec2 vFade;
void main(){ vFade = aFade; gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0); }`;

const TRAIL_FS = /* glsl */ `
uniform vec3 uColor;
varying vec2 vFade;
void main(){
  float a = vFade.x * (1.0 - vFade.y * vFade.y);
  gl_FragColor = vec4(uColor, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// ------------------------------------------------------------------ builders
function quadGeometry() {
  const src = new THREE.PlaneGeometry(1, 1);
  const g = new THREE.InstancedBufferGeometry();
  g.index = src.index;
  g.setAttribute('position', src.attributes.position);
  g.setAttribute('uv', src.attributes.uv);
  return g;
}

function makeBatch(max, additive, scene) {
  const array = new Float32Array(max * STRIDE);
  const buf = new THREE.InstancedInterleavedBuffer(array, STRIDE, 1);
  buf.setUsage(THREE.DynamicDrawUsage);
  const geo = quadGeometry();
  for (let i = 0; i < 6; i++) geo.setAttribute('a' + i, new THREE.InterleavedBufferAttribute(buf, 4, i * 4));
  geo.instanceCount = max;
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: shared.uTime, uMadness: shared.uMadness, uSunDir: shared.uSunDir, uSunColor: shared.uSunColor,
      uFogColor: shared.uFogColor, uFog: shared.uFog, uWind: shared.uWind, uAtlas: shared.uAtlas,
    },
    defines: additive ? { ADDITIVE: 1 } : {},
    vertexShader: PARTICLE_VS, fragmentShader: PARTICLE_FS,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = additive ? 31 : 30;
  mesh.name = additive ? 'fx.additive' : 'fx.dust';
  scene.add(mesh);
  return {
    array, buf, geo, mesh, max, cap: max, cursor: 0, dirtyStart: 0, dirtyCount: 0, pendStart: 0, pendCount: 0,
    rangeA: { start: 0, count: 0 }, rangeB: { start: 0, count: 0 },
  };
}

function emit(b, ox, oy, oz, vx, vy, vz, life, s0, s1, rot, spin, r, g, bl, a, cell, grav, drag, wind, groundY, stretch, fadeIn, fadeOut) {
  const i = b.cursor, A = b.array;
  let o = i * STRIDE;
  A[o++] = ox; A[o++] = oy; A[o++] = oz; A[o++] = shared.uTime.value;
  A[o++] = vx; A[o++] = vy; A[o++] = vz; A[o++] = life;
  A[o++] = s0; A[o++] = s1; A[o++] = rot; A[o++] = spin;
  A[o++] = r; A[o++] = g; A[o++] = bl; A[o++] = a;
  A[o++] = cell; A[o++] = grav; A[o++] = drag; A[o++] = wind;
  A[o++] = groundY; A[o++] = stretch; A[o++] = fadeIn; A[o] = fadeOut;
  if (b.dirtyCount === 0) b.dirtyStart = i;
  if (b.dirtyCount < b.cap) b.dirtyCount++;
  b.cursor = (i + 1) % b.cap;
}

/**
 * Upload only what was written since the last GPU upload (one or two ranges when the ring wrapped).
 * three empties updateRanges once it has uploaded them; while ours are still queued (several sim steps
 * per rendered frame) the pending range is extended instead of replaced.
 */
function flush(b) {
  if (b.dirtyCount === 0) return;
  const ranges = b.buf.updateRanges;
  if (ranges.length === 0) { b.pendStart = b.dirtyStart; b.pendCount = 0; }
  b.pendCount = Math.min(b.cap, b.pendCount + b.dirtyCount);
  ranges.length = 0;
  if (b.pendCount >= b.cap) {
    b.rangeA.start = 0; b.rangeA.count = b.cap * STRIDE; ranges.push(b.rangeA);
  } else {
    const end = b.pendStart + b.pendCount;
    b.rangeA.start = b.pendStart * STRIDE;
    b.rangeA.count = (Math.min(end, b.cap) - b.pendStart) * STRIDE;
    ranges.push(b.rangeA);
    if (end > b.cap) { b.rangeB.start = 0; b.rangeB.count = (end - b.cap) * STRIDE; ranges.push(b.rangeB); }
  }
  b.buf.needsUpdate = true;
  b.dirtyCount = 0;
}

function resetBatch(b) {
  b.array.fill(0);
  b.cursor = 0;
  b.dirtyStart = 0;
  b.dirtyCount = b.cap;      // forces a full re-upload on the next flush
}

function applyQuality() {
  const d = G ? clamp(G.quality.density, 0.1, 1) : 1;
  const total = Math.max(900, Math.round((MAX_NORMAL + MAX_ADD) * d));
  batchN.cap = Math.min(MAX_NORMAL, Math.round(total * 0.72));
  batchA.cap = Math.min(MAX_ADD, total - batchN.cap);
  for (const b of [batchN, batchA]) {
    b.geo.instanceCount = b.cap;
    b.cursor = 0;
    b.dirtyStart = 0;
    b.dirtyCount = b.cap;      // ring restarted: re-upload everything once
  }
  if (ambient) ambient.geometry.instanceCount = Math.round(ambient.userData.max * (0.35 + 0.65 * d));
}

function makeAmbient(scene) {
  const motes = 300, embers = 130, streaks = 60, max = motes + embers + streaks;
  const seeds = new Float32Array(max * 4);
  const r = mulberry32(9001);
  // interleave the three kinds so a reduced instanceCount thins all of them evenly
  for (let i = 0; i < max; i++) {
    const m = i % 49;
    const type = m < 30 ? 0 : m < 43 ? 1 : 2;
    seeds[i * 4] = r(); seeds[i * 4 + 1] = r(); seeds[i * 4 + 2] = r();
    seeds[i * 4 + 3] = type + r() * 0.999;
  }
  const geo = quadGeometry();
  geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
  geo.instanceCount = max;
  ambientU = {
    uTime: shared.uTime, uMadness: shared.uMadness, uSunDir: shared.uSunDir, uSunColor: shared.uSunColor,
    uWind: shared.uWind, uStreak: { value: 0 }, uStreakDir: { value: new THREE.Vector3(0, 0, 1) },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms: ambientU, vertexShader: AMBIENT_VS, fragmentShader: AMBIENT_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  ambient = new THREE.Mesh(geo, mat);
  ambient.frustumCulled = false;
  ambient.renderOrder = 29;
  ambient.name = 'fx.ambient';
  ambient.userData.max = max;
  scene.add(ambient);
}

function makeRings(scene) {
  const src = new THREE.PlaneGeometry(2, 2);
  src.rotateX(-Math.PI / 2);
  const geo = new THREE.InstancedBufferGeometry();
  geo.index = src.index;
  geo.setAttribute('position', src.attributes.position);
  const r0 = new THREE.InstancedBufferAttribute(new Float32Array(RINGS * 4), 4);
  const r1 = new THREE.InstancedBufferAttribute(new Float32Array(RINGS * 4), 4);
  const r2 = new THREE.InstancedBufferAttribute(new Float32Array(RINGS * 4), 4);
  geo.setAttribute('r0', r0); geo.setAttribute('r1', r1); geo.setAttribute('r2', r2);
  geo.instanceCount = RINGS;
  const mat = new THREE.ShaderMaterial({
    uniforms: { uTime: shared.uTime, uSunColor: shared.uSunColor, uFogColor: shared.uFogColor, uFog: shared.uFog },
    vertexShader: RING_VS, fragmentShader: RING_FS,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 28;
  mesh.name = 'fx.rings';
  mesh.visible = false;
  scene.add(mesh);
  rings = { mesh, r0, r1, r2, until: 0 };
}

function makeTrail(scene) {
  const geo = new THREE.BufferGeometry();
  const pos = new THREE.BufferAttribute(new Float32Array(TRAIL_N * 2 * 3), 3);
  const fade = new THREE.BufferAttribute(new Float32Array(TRAIL_N * 2 * 2), 2);
  pos.setUsage(THREE.DynamicDrawUsage); fade.setUsage(THREE.DynamicDrawUsage);
  const idx = [];
  for (let i = 0; i < TRAIL_N - 1; i++) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  geo.setIndex(idx);
  geo.setAttribute('position', pos);
  geo.setAttribute('aFade', fade);
  const mat = new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(1, 0.85, 0.6) } },
    vertexShader: TRAIL_VS, fragmentShader: TRAIL_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 32;
  mesh.name = 'fx.lanceTrail';
  mesh.visible = false;
  scene.add(mesh);
  trail = { mesh, pos, fade, mat };
  for (let i = 0; i < TRAIL_N; i++) { trailPts.push(new THREE.Vector3()); trailAge[i] = 99; }
}

// ------------------------------------------------------------------ spawning
/** Random velocity around `dir` (unit) — spread 0 = a jet, 1 = nearly a full sphere. Result in _v. */
function sprayDir(dir, spread, speed) {
  _v.set(rs(), rs(), rs()).multiplyScalar(spread * 1.4).add(dir);
  const l = _v.length();
  return _v.multiplyScalar(l > 1e-4 ? speed * (0.45 + 0.55 * rnd()) / l : 0);
}

function groundAt(x, z, fallback) {
  const w = G && G.world;
  return w && w.heightAt ? w.heightAt(x, z) : fallback;
}

function puff(x, y, z, vx, vy, vz, scale, alpha, r, g, b) {
  const s0 = (0.8 + 0.6 * rnd()) * scale;
  emit(batchN, x, y + s0 * 0.35, z, vx, vy, vz, 1.5 + 2.0 * rnd(), s0, s0 * (2.1 + 0.9 * rnd()), rnd() * TAU, rs() * 0.7,
    r, g, b, alpha, C_SMOKE, -0.25, 1.7, 1, NO_GROUND, 0, 0.1, 0.25);
}

/** Core of burst(): all scalars, no allocation. dir may be null; count/speed/spread/scale < 0 mean "default". */
function spawn(kind, x, y, z, count, dir, speed, spread, scale, hasColor) {
  if (!batchN) return;
  if (dir) { _dir.copy(dir); if (_dir.lengthSq() < 1e-8) _dir.copy(UP); else _dir.normalize(); } else _dir.copy(UP);
  const sc = scale > 0 ? scale : 1;
  let r, g, b, n, i;
  switch (kind) {
    case 'dust': {
      n = count >= 0 ? count : 6;
      const sp = speed >= 0 ? speed : 1.3, sd = spread >= 0 ? spread : 0.9;
      if (hasColor) { r = _col.r; g = _col.g; b = _col.b; } else { r = 0.78; g = 0.66; b = 0.49; }
      for (i = 0; i < n; i++) {
        sprayDir(_dir, sd, sp * (0.6 + 0.6 * sc));
        const k = 0.85 + 0.3 * rnd();
        puff(x + rs() * 0.5 * sc, y, z + rs() * 0.5 * sc, _v.x, Math.abs(_v.y) * 0.6, _v.z, sc, 0.42, r * k, g * k, b * k);
      }
      break;
    }
    case 'hoof': {
      n = count >= 0 ? count : 3 + ((rnd() * 4) | 0);
      const sp = speed >= 0 ? speed : 4.5, sd = spread >= 0 ? spread : 0.55;
      if (hasColor) { r = _col.r; g = _col.g; b = _col.b; } else { r = 0.36; g = 0.27; b = 0.17; }
      const gy = groundAt(x, z, y) + 0.03;
      for (i = 0; i < n; i++) {
        sprayDir(_dir, sd, sp);
        const s = (0.05 + 0.09 * rnd()) * sc, k = 0.75 + 0.5 * rnd();
        emit(batchN, x + rs() * 0.12, y + 0.06, z + rs() * 0.12, _v.x, Math.abs(_v.y) + 1.2, _v.z, 0.7 + 0.5 * rnd(), s, s * 0.9,
          rnd() * TAU, rs() * 14, r * k, g * k, b * k, 1, C_CLOD, 11.5, 0.7, 0, gy, 0, 0.02, 0.75);
      }
      puff(x, y - 0.1, z, _dir.x * 0.6, 0.3, _dir.z * 0.6, 0.42 * sc, 0.26, 0.76, 0.64, 0.47);
      break;
    }
    case 'sparks': {
      n = count >= 0 ? count : 14;
      const sp = speed >= 0 ? speed : 9, sd = spread >= 0 ? spread : 0.7;
      if (hasColor) { r = _col.r * 2; g = _col.g * 2; b = _col.b * 2; } else { r = 2.2; g = 1.35; b = 0.5; }
      for (i = 0; i < n; i++) {
        sprayDir(_dir, sd, sp);
        const s = (0.06 + 0.07 * rnd()) * sc;
        emit(batchA, x, y, z, _v.x, _v.y, _v.z, 0.25 + 0.35 * rnd(), s, s * 0.4, 0, 0,
          r, g * (0.8 + 0.4 * rnd()), b, 1, C_SPARK, 12, 1.6, 0, NO_GROUND, 2.6, 0.01, 0.4);
      }
      break;
    }
    case 'splinters': {
      n = count >= 0 ? count : 12;
      const sp = speed >= 0 ? speed : 6.5, sd = spread >= 0 ? spread : 0.8;
      if (hasColor) { r = _col.r; g = _col.g; b = _col.b; } else { r = 0.62; g = 0.46; b = 0.28; }
      const gy = groundAt(x, z, y - 1.5) + 0.04;
      for (i = 0; i < n; i++) {
        sprayDir(_dir, sd, sp);
        const s = (0.18 + 0.26 * rnd()) * sc, k = 0.7 + 0.5 * rnd();
        emit(batchN, x + rs() * 0.1, y + rs() * 0.1, z + rs() * 0.1, _v.x, _v.y + 1.5, _v.z, 0.8 + 0.8 * rnd(), s, s,
          rnd() * TAU, rs() * 22, r * k, g * k, b * k, 1, C_SPLINTER, 10.5, 0.9, 0.15, gy, 0, 0.01, 0.8);
      }
      break;
    }
    case 'stone': {
      n = count >= 0 ? count : 10;
      const sp = speed >= 0 ? speed : 6, sd = spread >= 0 ? spread : 0.8;
      if (hasColor) { r = _col.r; g = _col.g; b = _col.b; } else { r = 0.74; g = 0.70; b = 0.63; }
      const gy = groundAt(x, z, y - 1.5) + 0.05;
      for (i = 0; i < n; i++) {
        sprayDir(_dir, sd, sp);
        const s = (0.09 + 0.2 * rnd()) * sc, k = 0.7 + 0.45 * rnd();
        emit(batchN, x + rs() * 0.2, y + rs() * 0.2, z + rs() * 0.2, _v.x, _v.y + 1.0, _v.z, 0.9 + 0.7 * rnd(), s, s,
          rnd() * TAU, rs() * 16, r * k, g * k, b * k, 1, C_CHIP, 12, 0.5, 0, gy, 0, 0.01, 0.8);
      }
      for (i = 0; i < 2 + (n >> 3); i++) {
        sprayDir(_dir, 1, 1.4);
        puff(x + rs() * 0.3, y - 0.3, z + rs() * 0.3, _v.x, Math.abs(_v.y) * 0.5, _v.z, 0.6 * sc, 0.3, r * 0.95, g * 0.95, b * 0.95);
      }
      break;
    }
    case 'wool': {
      n = count >= 0 ? count : 10;
      const sp = speed >= 0 ? speed : 2.6, sd = spread >= 0 ? spread : 0.9;
      if (hasColor) { r = _col.r; g = _col.g; b = _col.b; } else { r = 0.93; g = 0.9; b = 0.83; }
      for (i = 0; i < n; i++) {
        sprayDir(_dir, sd, sp);
        const s = (0.14 + 0.2 * rnd()) * sc;
        emit(batchN, x + rs() * 0.2, y + rs() * 0.2, z + rs() * 0.2, _v.x, _v.y + 0.8, _v.z, 1.6 + 1.2 * rnd(), s, s * 1.3,
          rnd() * TAU, rs() * 2.5, r, g, b, 0.9, C_WOOL, 1.3, 2.3, 0.6, NO_GROUND, -0.5, 0.03, 0.6);
      }
      break;
    }
    case 'embers': {
      n = count >= 0 ? count : 16;
      const sp = speed >= 0 ? speed : 1.8, sd = spread >= 0 ? spread : 0.8;
      if (hasColor) { r = _col.r * 2; g = _col.g * 2; b = _col.b * 2; } else { r = 2.3; g = 0.9; b = 0.22; }
      for (i = 0; i < n; i++) {
        sprayDir(_dir, sd, sp);
        const s = (0.09 + 0.12 * rnd()) * sc;
        emit(batchA, x + rs() * 0.4 * sc, y + rs() * 0.3, z + rs() * 0.4 * sc, _v.x, _v.y, _v.z, 1.5 + 1.5 * rnd(), s, s * 0.35,
          0, 0, r, g * (0.7 + 0.6 * rnd()), b, 1, C_EMBER, -1.5, 0.8, 0.8, NO_GROUND, -0.6, 0.05, 0.45);
      }
      break;
    }
    case 'canvas': {
      n = count >= 0 ? count : 8;
      const sp = speed >= 0 ? speed : 3.6, sd = spread >= 0 ? spread : 0.9;
      if (hasColor) { r = _col.r; g = _col.g; b = _col.b; } else { r = 0.86; g = 0.79; b = 0.66; }
      for (i = 0; i < n; i++) {
        sprayDir(_dir, sd, sp);
        const s = (0.22 + 0.3 * rnd()) * sc, k = 0.8 + 0.3 * rnd();
        emit(batchN, x + rs() * 0.3, y + rs() * 0.3, z + rs() * 0.3, _v.x, _v.y + 1.2, _v.z, 1.8 + 1.2 * rnd(), s, s,
          rnd() * TAU, rs() * 5, r * k, g * k, b * k, 1, C_CLOTH, 2.4, 1.8, 0.8, NO_GROUND, -1, 0.02, 0.75);
      }
      break;
    }
    default: break;
  }
}

function burst(kind, pos, opts) {
  if (!pos) return;
  let hasColor = false;
  if (opts && opts.color !== undefined && opts.color !== null) { _col.set(opts.color); hasColor = true; }
  const num = (v) => (typeof v === 'number' && v === v ? v : -1);
  spawn(kind, pos.x, pos.y, pos.z,
    opts ? Math.round(num(opts.count)) : -1, opts && opts.dir && opts.dir.isVector3 ? opts.dir : null,
    opts ? num(opts.speed) : -1, opts ? num(opts.spread) : -1, opts ? num(opts.scale) : -1, hasColor);
}

function shockwave(pos, radius, opts) {
  if (!pos || !rings) return;
  const R = typeof radius === 'number' && radius > 0 ? radius : 6;
  const dur = opts && opts.duration > 0 ? opts.duration : 0.7;
  if (opts && opts.color !== undefined && opts.color !== null) _col.set(opts.color); else _col.setRGB(0.86, 0.74, 0.56);
  const w = G.world;
  const gy = groundAt(pos.x, pos.z, pos.y);
  if (w && w.normalAt) w.normalAt(pos.x, pos.z, _n); else _n.copy(UP);
  const i = ringCursor;
  ringCursor = (ringCursor + 1) % RINGS;
  rings.r0.setXYZW(i, pos.x, gy + 0.18, pos.z, shared.uTime.value);
  rings.r1.setXYZW(i, _n.x, _n.y, _n.z, R);
  rings.r2.setXYZW(i, _col.r, _col.g, _col.b, dur);
  rings.r0.needsUpdate = rings.r1.needsUpdate = rings.r2.needsUpdate = true;
  rings.until = Math.max(rings.until, shared.uTime.value + dur + 0.05);
  rings.mesh.visible = true;
  // radial dust riding out with the front
  const n = Math.round(clamp(R * 1.6, 8, 22));
  const sp = R / dur * 0.75, a0 = rnd() * TAU;
  for (let k = 0; k < n; k++) {
    const a = a0 + (k / n) * TAU + rs() * 0.15, cx = Math.cos(a), cz = Math.sin(a);
    const px = pos.x + cx * R * 0.3, pz = pos.z + cz * R * 0.3;
    const j = 0.85 + 0.3 * rnd();
    puff(px, groundAt(px, pz, gy), pz, cx * sp * j, 0.5 + rnd(), cz * sp * j, clamp(R * 0.16, 0.7, 2.2), 0.32,
      _col.r * 0.92, _col.g * 0.9, _col.b * 0.88);
  }
}

// ------------------------------------------------------------------ event-driven baseline juice
function resetAll() {
  resetBatch(batchN); resetBatch(batchA);
  for (let i = 0; i < RINGS; i++) rings.r2.setW(i, 0);
  rings.r2.needsUpdate = true;
  rings.until = 0;
  rings.mesh.visible = false;
  for (let i = 0; i < TRAIL_N; i++) trailAge[i] = 99;
  trail.mesh.visible = false;
  trailAcc = 0; gallopAcc = 0; emitAcc = 0; streak = 0;
  for (let i = 0; i < emitters.length; i++) emitters[i].t = 0;
}

function bindEvents(game) {
  const ev = game.events;
  ev.on('run:start', resetAll);
  ev.on('quality', applyQuality);
  ev.on('footfall', (e) => {
    if (!e || e.who === 'player' || !e.pos) return;
    const s = clamp(typeof e.strength === 'number' ? e.strength : 0.6, 0.2, 1.5);
    spawn('dust', e.pos.x, e.pos.y, e.pos.z, 1, null, 0.6, 0.8, 0.35 + 0.25 * s, false);
  });
  ev.on('lance:shatter', (e) => {
    const p = e && e.point ? e.point : game.player.lance.tip;
    _a.set(Math.sin(game.player.yaw), 0.35, Math.cos(game.player.yaw));
    spawn('splinters', p.x, p.y, p.z, 16, _a, 8, 0.75, 1, false);
  });
  ev.on('enemy:death', (e) => {
    const p = e && (e.pos || (e.enemy && e.enemy.pos));
    if (!p) return;
    const big = clamp(((e.enemy && e.enemy.radius) || 1) * 0.8, 0.9, 3.5);
    spawn('dust', p.x, p.y, p.z, Math.round(8 + big * 4), null, 2.2, 1, big, false);
  });
  ev.on('giant:transform', (e) => {
    const p = e && (e.pos || (e.enemy && e.enemy.pos));
    if (!p) return;
    let slot = emitters[0];
    for (let i = 0; i < emitters.length; i++) if (emitters[i].t < slot.t) slot = emitters[i];
    slot.t = 3; slot.x = p.x; slot.y = p.y; slot.z = p.z;
    slot.r = clamp(((e.enemy && e.enemy.radius) || 3) * 1.1, 2.5, 7);
    slot.h = clamp((e.enemy && e.enemy.height) || 12, 6, 22);
  });
  ev.on('player:hurt', (e) => {
    const p = game.player.pos;
    if (e && e.from) _a.set(p.x - e.from.x, 0.6, p.z - e.from.z); else _a.copy(UP);
    spawn('sparks', p.x, p.y + 1.6, p.z, e && e.blocked ? 14 : 7, _a, 8, 0.8, 1, false);
  });
}

// ------------------------------------------------------------------ per-frame pieces
function syncWorld(game) {
  const w = game.world;
  shared.uTime.value = game.time;
  shared.uMadness.value = clamp01(w.madness || 0);
  if (w.sunDir) shared.uSunDir.value.copy(w.sunDir).normalize();
  if (w.sunColor) {
    const c = shared.uSunColor.value.copy(w.sunColor);
    const m = Math.max(c.r, c.g, c.b);
    if (m > 1.25) c.multiplyScalar(1.25 / m);        // tolerate HDR sun colours from sky.js
  }
  if (w.wind) shared.uWind.value.set(w.wind.x * 2.5, 0, w.wind.y * 2.5);
  const fog = game.scene && game.scene.fog;
  if (fog) {
    shared.uFogColor.value.copy(fog.color);
    if (fog.isFogExp2) shared.uFog.value.set(fog.density, 0, 1, 1);
    else shared.uFog.value.set(0, fog.near, fog.far, 2);
  } else {
    if (w.fogColor) shared.uFogColor.value.copy(w.fogColor);
    shared.uFog.value.w = 0;
  }
}

function updateGallop(dt, game) {
  const p = game.player;
  if (game.state !== 'playing' || !p.alive || p.speed <= 10) { gallopAcc = 0; return; }
  gallopAcc += dt * (p.speed / 13);
  if (gallopAcc < 0.06) return;
  gallopAcc = Math.min(gallopAcc - 0.06, 0.06);
  let amount = 1;
  const surf = game.world.surfaceAt ? game.world.surfaceAt(p.pos.x, p.pos.z) : null;
  const sname = surf && typeof surf === 'object' ? (surf.type || surf.name) : surf;
  if (sname === 'road' || sname === 'plough') amount = 1.5;
  const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
  const x = p.pos.x - fx * 1.3 + rs() * 0.5, z = p.pos.z - fz * 1.3 + rs() * 0.5;
  // puffs inherit a little of the horse's motion, so the plume hangs and peels away behind it
  puff(x, groundAt(x, z, p.pos.y), z, fx * p.speed * 0.12 + rs() * 0.5, 0.5 + rnd() * 0.6, fz * p.speed * 0.12 + rs() * 0.5,
    (0.6 + 0.3 * rnd()) * (0.8 + 0.2 * amount), 0.26 * amount, 0.78, 0.66, 0.49);
}

function updateEmitters(dt) {
  emitAcc += dt;
  const fire = emitAcc >= 0.08;
  if (fire) emitAcc = 0;
  for (let i = 0; i < emitters.length; i++) {
    const e = emitters[i];
    if (e.t <= 0) continue;
    e.t -= dt;
    if (!fire) continue;
    const a = rnd() * TAU, rr = e.r * (0.6 + 0.5 * rnd());
    const x = e.x + Math.cos(a) * rr, z = e.z + Math.sin(a) * rr;
    spawn('embers', x, e.y + rnd() * e.h, z, 3, UP, 2.4, 0.7, 1.2, false);
    if (rnd() < 0.6) {
      _a.set(Math.cos(a), 0.3, Math.sin(a));
      spawn('stone', x, e.y + rnd() * e.h * 0.8, z, 2, _a, 4, 0.7, 0.9, false);
    }
  }
}

function updateTrail(dt, game) {
  const p = game.player, lance = p.lance, tip = lance.tip;
  const active = game.state === 'playing' && p.alive && lance.intact && lance.couch > 0.8 && p.speed > 11;
  let live = false;
  for (let i = 0; i < TRAIL_N; i++) { trailAge[i] += dt; if (trailAge[i] < TRAIL_LIFE) live = true; }
  if (active) {
    trailAcc += dt;
    if (trailAcc >= 0.022 || trailAge[trailHead] > TRAIL_LIFE) {
      trailAcc = 0;
      trailHead = (trailHead + 1) % TRAIL_N;
    }
    trailPts[trailHead].copy(tip);       // the head is pinned to the lance point
    trailAge[trailHead] = 0;
    live = true;
  }
  trail.mesh.visible = live;
  if (!live) return;
  const cam = game.camera.position, P = trail.pos.array, F = trail.fade.array;
  for (let i = 0; i < TRAIL_N; i++) {
    const idx = (trailHead - i + TRAIL_N) % TRAIL_N;
    const cur = trailPts[idx];
    const prev = trailPts[(trailHead - Math.max(i - 1, 0) + TRAIL_N) % TRAIL_N];
    const next = trailPts[(trailHead - Math.min(i + 1, TRAIL_N - 1) + TRAIL_N) % TRAIL_N];
    const age = trailAge[idx];
    if (i > 0 && age >= TRAIL_LIFE) {
      // expired point: its stored position is stale (world origin on first use, or wherever the previous
      // trail ended) — collapse it onto the newer neighbour so no ribbon segment streaks across the world
      const o2 = i * 6, f2 = i * 4;
      P[o2] = P[o2 + 3] = P[o2 - 6]; P[o2 + 1] = P[o2 + 4] = P[o2 - 5]; P[o2 + 2] = P[o2 + 5] = P[o2 - 4];
      F[f2] = 0; F[f2 + 1] = -1; F[f2 + 2] = 0; F[f2 + 3] = 1;
      continue;
    }
    const k = clamp01(1 - age / TRAIL_LIFE) * (1 - i / (TRAIL_N - 1));
    // camera-facing ribbon: side = tangent x view
    _a.subVectors(prev, next);
    _b.subVectors(cam, cur);
    _a.cross(_b);
    const l = _a.length();
    const wdt = l > 1e-5 ? (0.02 + 0.05 * k) / l : 0;
    const o = i * 6, f = i * 4;
    P[o] = cur.x + _a.x * wdt; P[o + 1] = cur.y + _a.y * wdt; P[o + 2] = cur.z + _a.z * wdt;
    P[o + 3] = cur.x - _a.x * wdt; P[o + 4] = cur.y - _a.y * wdt; P[o + 5] = cur.z - _a.z * wdt;
    const alpha = age < TRAIL_LIFE ? k * k * 0.55 : 0;
    F[f] = alpha; F[f + 1] = -1; F[f + 2] = alpha; F[f + 3] = 1;
  }
  trail.pos.needsUpdate = true;
  trail.fade.needsUpdate = true;
  // steel glint in daylight, a brand of fire inside the vision
  const m = shared.uMadness.value, c = trail.mat.uniforms.uColor.value;
  c.copy(shared.uSunColor.value).multiplyScalar(0.9);
  c.r += 0.25 + 0.6 * m; c.g += 0.2 - 0.05 * m; c.b += 0.18 - 0.15 * m;
}

function fxDemo() {
  if (!G) return;
  const p = G.player, fx = Math.sin(p.yaw), fz = Math.cos(p.yaw), lx = Math.cos(p.yaw), lz = -Math.sin(p.yaw);
  const kinds = ['dust', 'hoof', 'sparks', 'splinters', 'stone', 'wool', 'embers', 'canvas'];
  for (let i = 0; i < kinds.length; i++) {
    const o = (i - 3.5) * 2.4;
    const x = p.pos.x + fx * 6 + lx * o * 0.75, z = p.pos.z + fz * 6 + lz * o * 0.75;
    spawn(kinds[i], x, groundAt(x, z, p.pos.y) + (i === 0 || i === 1 ? 0.05 : 1.3), z, -1, null, -1, -1, -1, false);
  }
  _p.set(p.pos.x + fx * 15, p.pos.y, p.pos.z + fz * 15);
  shockwave(_p, 7, undefined);
}

// ------------------------------------------------------------------ module
export default {
  name: 'fx',

  init(game) {
    G = game;
    shared.uAtlas.value = buildAtlas();
    batchN = makeBatch(MAX_NORMAL, false, game.scene);
    batchA = makeBatch(MAX_ADD, true, game.scene);
    makeAmbient(game.scene);
    makeRings(game.scene);
    makeTrail(game.scene);
    for (let i = 0; i < EMITTERS; i++) emitters.push({ t: 0, x: 0, y: 0, z: 0, r: 3, h: 12 });
    applyQuality();
    syncWorld(game);
    bindEvents(game);
    game.fx.burst = burst;
    game.fx.shockwave = shockwave;
    game.debug.fxDemo = fxDemo;
  },

  update(dt, game) {
    if (!batchN) return;
    syncWorld(game);
    if (dt > 0) {
      updateGallop(dt, game);
      updateEmitters(dt);
    }
    updateTrail(dt, game);
    // wind streaks fade in with speed
    const p = game.player;
    const want = game.state === 'playing' ? smoothstep(17, 20.5, p.speed) : 0;
    streak = damp(streak, want, 4, game.rawDt || 0);
    ambientU.uStreak.value = streak;
    ambientU.uStreakDir.value.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
    if (rings.mesh.visible && game.time > rings.until) rings.mesh.visible = false;
    flush(batchN);
    flush(batchA);
  },
};
