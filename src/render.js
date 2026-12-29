// RENDER PIPELINE & POST-PROCESSING — owns the final image.
//
//   scene -> HDR target (half-float, MSAA) -> bright pass (1/2) -> 13-tap down chain (1/4, 1/8, 1/16)
//         -> tent upsample (1/8) -> god rays (1/4, only when the sun is near the frame)
//         -> ONE composite to the canvas: radial blur / chromatic aberration, bloom, rays, exposure,
//            ACES filmic, golden-hour grade, madness grade, vignette, grain, linear -> sRGB (exactly once).
//
// Tier 0 (or quality.postfx === false, or game.debug.post.enabled === false) renders straight to the
// canvas with the renderer's own ACES tone mapping. Also runs the adaptive-resolution governor.
import * as THREE from './three.js';
import { clamp, clamp01, damp, smoothstep } from './util.js';

const RAY_TAPS = 14;
const BLOOM_THRESHOLD = 1.0;

// --------------------------------------------------------------------------- shaders
const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// 13-tap downsample (Jimenez, "Next Generation Post Processing in Call of Duty"): 5 overlapping 2x2 boxes.
const DOWN13 = /* glsl */ `
vec4 down13(sampler2D t, vec2 uv, vec2 px) {
  vec4 a = texture2D(t, uv + px * vec2(-2.0, -2.0));
  vec4 b = texture2D(t, uv + px * vec2( 0.0, -2.0));
  vec4 c = texture2D(t, uv + px * vec2( 2.0, -2.0));
  vec4 d = texture2D(t, uv + px * vec2(-2.0,  0.0));
  vec4 e = texture2D(t, uv);
  vec4 f = texture2D(t, uv + px * vec2( 2.0,  0.0));
  vec4 g = texture2D(t, uv + px * vec2(-2.0,  2.0));
  vec4 h = texture2D(t, uv + px * vec2( 0.0,  2.0));
  vec4 i = texture2D(t, uv + px * vec2( 2.0,  2.0));
  vec4 j = texture2D(t, uv + px * vec2(-1.0, -1.0));
  vec4 k = texture2D(t, uv + px * vec2( 1.0, -1.0));
  vec4 l = texture2D(t, uv + px * vec2(-1.0,  1.0));
  vec4 m = texture2D(t, uv + px * vec2( 1.0,  1.0));
  return e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
}
`;

// Bright pass: rgb = soft-knee thresholded HDR colour (bloom source), a = sky/sun mask (god-ray source).
const FRAG_BRIGHT = /* glsl */ `
precision highp float;
uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uThreshold;
varying vec2 vUv;
${DOWN13}
void main() {
  vec3 c = down13(tSrc, vUv, uTexel).rgb;
  c = clamp(c, 0.0, 24.0);                       // also kills NaN / fireflies before they smear
  float br = max(c.r, max(c.g, c.b));
  float knee = uThreshold * 0.5;
  float soft = clamp(br - uThreshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee + 1e-4);
  float w = max(soft, br - uThreshold) / max(br, 1e-4);
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  gl_FragColor = vec4(c * w, smoothstep(1.1, 4.0, luma));
}
`;

const FRAG_DOWN = /* glsl */ `
precision highp float;
uniform sampler2D tSrc; uniform vec2 uTexel;
varying vec2 vUv;
${DOWN13}
void main() { gl_FragColor = down13(tSrc, vUv, uTexel); }
`;

// 3x3 tent upsample of the lower level, averaged with the level above it.
const FRAG_UP = /* glsl */ `
precision highp float;
uniform sampler2D tLow; uniform sampler2D tHigh; uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec2 d = uTexel;
  vec4 s = texture2D(tLow, vUv) * 4.0;
  s += (texture2D(tLow, vUv + vec2(-d.x, 0.0)) + texture2D(tLow, vUv + vec2(d.x, 0.0))
      + texture2D(tLow, vUv + vec2(0.0, -d.y)) + texture2D(tLow, vUv + vec2(0.0, d.y))) * 2.0;
  s += texture2D(tLow, vUv + vec2(-d.x, -d.y)) + texture2D(tLow, vUv + vec2(d.x, -d.y))
     + texture2D(tLow, vUv + vec2(-d.x, d.y)) + texture2D(tLow, vUv + vec2(d.x, d.y));
  gl_FragColor = (s * 0.0625 + texture2D(tHigh, vUv)) * 0.5;
}
`;

// Radial light shafts: march from the pixel toward the sun through the sky mask (alpha of the bright chain).
const FRAG_RAYS = /* glsl */ `
precision highp float;
uniform sampler2D tSrc; uniform vec2 uSun; uniform vec3 uColor; uniform float uStrength; uniform float uTime;
varying vec2 vUv;
void main() {
  vec2 stepv = (uSun - vUv) * (0.86 / float(${RAY_TAPS}));
  float jit = fract(sin(dot(gl_FragCoord.xy + fract(uTime * 3.17) * 61.0, vec2(12.9898, 78.233))) * 43758.5453);
  vec2 p = vUv + stepv * jit;
  float illum = 1.0, acc = 0.0;
  for (int i = 0; i < ${RAY_TAPS}; i++) {
    vec2 inside = step(vec2(0.0), p) * step(p, vec2(1.0));
    acc += texture2D(tSrc, p).a * illum * inside.x * inside.y;
    illum *= 0.92;
    p += stepv;
  }
  gl_FragColor = vec4(uColor * (acc * uStrength / float(${RAY_TAPS})), 1.0);
}
`;

const FRAG_COMPOSITE = /* glsl */ `
precision highp float;
uniform sampler2D tScene; uniform sampler2D tBloomA; uniform sampler2D tBloomB; uniform sampler2D tRays;
uniform float uBloom, uRays, uExposure, uMadness, uGrade, uTime, uImpact, uBlur, uSpeedBlur, uAspect;
varying vec2 vUv;

vec3 rrtOdtFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
// ACES filmic (Stephen Hill's fit) — identical to three's ACESFilmicToneMapping so post on/off match.
vec3 acesFilmic(vec3 c) {
  const mat3 inM = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
  const mat3 outM = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
  c = inM * (c / 0.6);
  c = rrtOdtFit(c);
  return clamp(outM * c, 0.0, 1.0);
}
vec3 toSRGB(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }

void main() {
  vec2 uv = vUv;
  // madness heat haze: slow travelling wobble, strongest low in the frame
  float haze = uMadness * 0.0022 * (1.2 - uv.y);
  uv += haze * vec2(sin(uv.y * 46.0 + uTime * 2.3), cos(uv.x * 38.0 - uTime * 1.9));
  // impact zoom punch
  uv = (uv - 0.5) * (1.0 - uImpact * 0.022) + 0.5;

  vec2 dir = uv - 0.5;
  vec2 dn = dir * vec2(max(uAspect, 1.0), max(1.0 / uAspect, 1.0)) * 2.0;   // -1..1 on the short axis
  float r2 = dot(dn, dn);
  float edge = smoothstep(0.25, 1.6, r2);
  float r2c = min(r2, 2.0);                       // wide screens: do not let the long-axis edges fringe
  float ca = (0.0006 + uMadness * 0.0009) * r2c + uImpact * (0.003 + 0.007 * r2c);

  vec3 hdr;
  float blur = uBlur + uSpeedBlur * edge;
  if (blur > 0.0008) {
    // spectral radial blur: 6 taps toward the centre; red weighted outward, blue inward -> blur + aberration at once
    vec3 acc = vec3(0.0), wsum = vec3(0.0);
    float span = blur + ca * 2.0;
    // per-pixel jitter turns the 6 discrete ghost images into fine noise (the grain hides it)
    float jt = hash(gl_FragCoord.xy + fract(uTime * 3.17) * vec2(71.0, 113.0)) - 0.5;
    for (int i = 0; i < 6; i++) {
      float t = clamp((float(i) + jt) / 5.0, 0.0, 1.0);
      vec3 w = vec3(1.0 - t, 1.0 - abs(t - 0.5) * 2.0, t) + 1.0;
      acc += texture2D(tScene, 0.5 + dir * (1.0 + ca - span * t)).rgb * w;
      wsum += w;
    }
    hdr = acc / wsum;
  } else {
    hdr.r = texture2D(tScene, 0.5 + dir * (1.0 + ca)).r;
    hdr.g = texture2D(tScene, uv).g;
    hdr.b = texture2D(tScene, 0.5 + dir * (1.0 - ca)).b;
  }
  hdr = max(hdr, 0.0);
  hdr += (texture2D(tBloomA, uv).rgb * 0.45 + texture2D(tBloomB, uv).rgb * 1.1) * uBloom;
  hdr += texture2D(tRays, uv).rgb * uRays;

  float pulse = sin(uTime * 1.35) * 0.5 + 0.5;
  hdr *= uExposure * (1.0 + uMadness * (0.38 + pulse * 0.06));   // the storm is dark: open up so the fight stays readable

  vec3 c = toSRGB(acesFilmic(hdr));

  // ---- grade (display space)
  vec3 g = c;
  float l = dot(g, vec3(0.2126, 0.7152, 0.0722));
  // golden hour split tone: cool teal shadows, warm highlights
  g += vec3(-0.018, 0.006, 0.020) * (1.0 - smoothstep(0.0, 0.45, l));
  g += vec3(0.030, 0.012, -0.022) * smoothstep(0.45, 1.0, l);
  // gentle S-curve + saturation
  g = mix(g, g * g * (3.0 - 2.0 * g), 0.22);
  l = dot(g, vec3(0.2126, 0.7152, 0.0722));
  g = mix(vec3(l), g, 1.05);
  // madness: blood and ash — crush blacks, raise contrast, keep the reds, drain green / blue
  float m = uMadness;
  vec3 mg = (g - 0.5) * 1.06 + 0.52;
  float ml = dot(mg, vec3(0.2126, 0.7152, 0.0722));
  float warm = max(mg.r - max(mg.g, mg.b), 0.0);
  vec3 ash = mix(mg, vec3(ml), 0.38);
  ash += vec3(1.0, 0.22, 0.0) * warm * 0.4;
  ash *= vec3(1.08, 0.96, 0.88);
  // cold steel in the shadows against the red sky: silhouettes separate instead of sinking into one red
  ash += vec3(0.012, 0.03, 0.055) * (1.0 - smoothstep(0.0, 0.32, ml));
  g = mix(g, ash, m * 0.9);
  c = mix(c, clamp(g, 0.0, 1.0), uGrade);

  // vignette (always on, heavier in the vision)
  float vig = smoothstep(0.35, 2.4, r2);
  c *= 1.0 - vig * (0.22 + uMadness * (0.08 + pulse * 0.05) + uImpact * 0.15);
  // warm white impact flash (<= 0.25)
  c += vec3(1.0, 0.93, 0.80) * min(uImpact * 0.25, 0.25) * (0.55 + 0.45 * (1.0 - vig));
  // film grain: animated, luma weighted (lives in the mids and shadows), doubles as dither
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float n = hash(gl_FragCoord.xy + fract(uTime * 7.31) * vec2(193.0, 271.0)) - 0.5;
  c += n * (0.016 + uMadness * 0.01) * (1.0 - 0.75 * lum);
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

// --------------------------------------------------------------------------- module state
const S = {
  game: null, renderer: null,
  broken: false,            // post chain failed once -> permanent plain rendering
  hdr: false, maxSamples: 0,
  targets: null,            // { scene, half, quarter, eighth, sixteenth, up, rays }
  tw: 0, th: 0, tsamples: -1,
  dirty: true,
  passes: 0, msaa: 0,
  impulse: 0, speedBlur: 0, clock: 0, rayVis: 0,
  // adaptive resolution governor
  avgMs: 16, sinceStart: 0, slowT: 0, fastT: 0, cooldown: 0, manual: false, pinHits: 0, pinned30: false,
  recov: 0, recovAge: 99, recovLock: false,
};
const M = {};               // materials
let quad = null, quadScene = null, quadCam = null, black = null;
const _size = new THREE.Vector2();
const _sun = new THREE.Vector3();
const _fwd = new THREE.Vector3();

function passMaterial(frag, uniforms) {
  return new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: frag, uniforms,
    depthTest: false, depthWrite: false, toneMapped: false, fog: false,
  });
}

function makeTarget(w, h, type, opts) {
  const rt = new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type, format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    depthBuffer: !!(opts && opts.depth), stencilBuffer: false,
    samples: (opts && opts.samples) || 0,
    generateMipmaps: false,
  });
  rt.texture.wrapS = rt.texture.wrapT = THREE.ClampToEdgeWrapping;
  rt.texture.colorSpace = THREE.NoColorSpace;
  return rt;
}

function disposeTargets() {
  const t = S.targets;
  if (!t) return;
  for (const k in t) t[k].dispose();
  S.targets = null;
}

function wantedSamples() {
  const q = S.game.quality, tier = q.tier;
  // perf: at a retina pixel ratio (>= 1.75) 2x MSAA is indistinguishable from 4x on a phone screen and
  // halves the bandwidth of the half-float HDR scene target; 4x is kept for low pixel ratios only.
  const want = tier >= 2 ? (q.pixelRatio >= 1.75 ? 2 : 4) : tier === 1 ? 2 : 0;
  return Math.min(want, S.maxSamples);
}

/** (Re)build render targets to match the drawing buffer. Returns false when there is nothing to draw into. */
function ensureTargets() {
  S.renderer.getDrawingBufferSize(_size);
  const w = Math.floor(_size.x), h = Math.floor(_size.y);
  if (w < 2 || h < 2) return false;
  const samples = wantedSamples();
  if (S.targets && !S.dirty && w === S.tw && h === S.th && samples === S.tsamples) return true;
  disposeTargets();
  const type = S.hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;
  const d = (n) => Math.max(1, Math.floor(n));
  S.targets = {
    scene: makeTarget(w, h, type, { depth: true, samples }),
    half: makeTarget(d(w / 2), d(h / 2), type),
    quarter: makeTarget(d(w / 4), d(h / 4), type),
    eighth: makeTarget(d(w / 8), d(h / 8), type),
    sixteenth: makeTarget(d(w / 16), d(h / 16), type),
    up: makeTarget(d(w / 8), d(h / 8), type),
    rays: makeTarget(d(w / 4), d(h / 4), type),
  };
  S.tw = w; S.th = h; S.tsamples = samples; S.msaa = samples; S.dirty = false;
  // iOS Safari / odd drivers: an incomplete framebuffer renders BLACK without throwing. Verify once per
  // rebuild and step down: no MSAA -> 8-bit -> (throw) plain rendering.
  if (!targetsComplete()) {
    if (samples > 0) { S.maxSamples = 0; S.dirty = true; return ensureTargets(); }
    if (S.hdr) { S.hdr = false; S.dirty = true; return ensureTargets(); }
    throw new Error('render targets are framebuffer-incomplete');
  }
  return true;
}

function targetsComplete() {
  const r = S.renderer, gl = r.getContext(), t = S.targets;
  let ok = true;
  try {
    r.setRenderTarget(t.scene);
    ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    if (ok) { r.setRenderTarget(t.half); ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE; }
  } catch (e) { ok = false; }
  r.setRenderTarget(null);
  return ok || gl.isContextLost();
}

function blit(material, target) {
  quad.material = material;
  S.renderer.setRenderTarget(target);
  S.renderer.render(quadScene, quadCam);
  S.passes++;
}

function applyShadowSetting() {
  const r = S.renderer, want = S.game.quality.shadowSize > 0;
  r.shadowMap.type = THREE.PCFSoftShadowMap;
  if (r.shadowMap.enabled !== want) {
    r.shadowMap.enabled = want;
    r.shadowMap.needsUpdate = true;
    // lit materials bake the shadow path into their program: flag them once (tier changes are rare)
    S.game.scene.traverse((o) => {
      const m = o.material;
      if (!m) return;
      if (Array.isArray(m)) for (let i = 0; i < m.length; i++) m[i].needsUpdate = true;
      else m.needsUpdate = true;
    });
  }
}

/** Sun position in 0..1 screen space and a 0..1 visibility (in front of the camera, within ~1.4x the frame). */
function sunVisibility(game) {
  const cam = game.camera, sd = game.world.sunDir;
  if (!sd) return 0;
  cam.getWorldDirection(_fwd);
  const facing = _fwd.x * sd.x + _fwd.y * sd.y + _fwd.z * sd.z;
  if (facing <= 0.05) return 0;
  _sun.copy(sd).multiplyScalar(1000).add(cam.position).project(cam);
  if (!Number.isFinite(_sun.x) || !Number.isFinite(_sun.y)) return 0;
  const off = Math.max(Math.abs(_sun.x), Math.abs(_sun.y));
  return (1 - smoothstep(1.0, 1.4, off)) * smoothstep(0.05, 0.3, facing);
}

function renderPlain(game) {
  const r = S.renderer;
  r.toneMapping = THREE.ACESFilmicToneMapping;
  r.toneMappingExposure = exposureOf(game);
  r.setRenderTarget(null);
  if (S.warm !== game.quality.tier) prewarm(game);
  r.render(game.scene, game.camera);
  S.passes = 0;
}

// perf: materials that only enter the scene mid-fight (modules push hidden Object3Ds into game.prewarm) are compiled
// once per quality tier against the real lights / shadows / render target, so their first appearance does not hitch.
// Must be called with the scene's render target and tone mapping already set.
function prewarm(game) {
  S.warm = game.quality.tier;
  const list = game.prewarm;
  if (!S.renderer.compile) return;
  // hidden scene objects too (lance trail, shockwave rings, LOD twins): compile() walks invisible nodes
  try { S.renderer.compile(game.scene, game.camera); } catch (err) { /* compiled on first use instead */ }
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    try { S.renderer.compile(list[i], game.camera, game.scene); } catch (err) { /* compiled on first use instead */ }
  }
}

function exposureOf(game) {
  const e = game.world.exposure;
  return typeof e === 'number' && Number.isFinite(e) && e > 0 ? e : 1.0;
}

function renderPost(game) {
  const r = S.renderer, t = S.targets, dbg = game.debug.post, w = game.world;
  S.passes = 0;

  // 1) scene -> linear HDR
  const prevTone = r.toneMapping;
  r.toneMapping = THREE.NoToneMapping;
  r.setRenderTarget(t.scene);
  if (S.warm !== game.quality.tier) prewarm(game);
  r.render(game.scene, game.camera);
  r.toneMapping = prevTone;

  // 2) bloom chain (also carries the god-ray mask in alpha)
  const bloomOn = dbg.bloom !== false;
  const vis = dbg.rays !== false ? sunVisibility(game) : 0;
  S.rayVis = vis;
  const raysOn = vis > 0.01;
  if (bloomOn || raysOn) {
    M.bright.uniforms.tSrc.value = t.scene.texture;
    M.bright.uniforms.uTexel.value.set(1 / S.tw, 1 / S.th);
    blit(M.bright, t.half);
    M.down1.uniforms.tSrc.value = t.half.texture;
    M.down1.uniforms.uTexel.value.set(1 / t.half.width, 1 / t.half.height);
    blit(M.down1, t.quarter);
  }
  if (bloomOn) {
    M.down2.uniforms.tSrc.value = t.quarter.texture;
    M.down2.uniforms.uTexel.value.set(1 / t.quarter.width, 1 / t.quarter.height);
    blit(M.down2, t.eighth);
    M.down3.uniforms.tSrc.value = t.eighth.texture;
    M.down3.uniforms.uTexel.value.set(1 / t.eighth.width, 1 / t.eighth.height);
    blit(M.down3, t.sixteenth);
    M.up.uniforms.tLow.value = t.sixteenth.texture;
    M.up.uniforms.tHigh.value = t.eighth.texture;
    M.up.uniforms.uTexel.value.set(1 / t.sixteenth.width, 1 / t.sixteenth.height);
    blit(M.up, t.up);
  }

  // 3) god rays (skipped entirely when the sun is behind us / far off frame)
  if (raysOn) {
    const u = M.rays.uniforms;
    u.tSrc.value = t.quarter.texture;
    u.uSun.value.set(_sun.x * 0.5 + 0.5, _sun.y * 0.5 + 0.5);
    if (w.sunColor) u.uColor.value.set(w.sunColor.r, w.sunColor.g, w.sunColor.b);
    u.uStrength.value = 1.0;
    u.uTime.value = S.clock;
    blit(M.rays, t.rays);
  }

  // 4) composite -> canvas
  const c = M.composite.uniforms, mad = clamp01(w.madness || 0);
  c.tScene.value = t.scene.texture;
  c.tBloomA.value = bloomOn ? t.quarter.texture : black;
  c.tBloomB.value = bloomOn ? t.up.texture : black;
  c.tRays.value = raysOn ? t.rays.texture : black;
  c.uBloom.value = bloomOn ? 0.55 + mad * 0.3 : 0;
  c.uRays.value = raysOn ? vis * (0.5 - mad * 0.15) : 0;
  c.uExposure.value = exposureOf(game);
  c.uMadness.value = mad;
  c.uGrade.value = dbg.grade !== false ? 1 : 0;
  c.uTime.value = S.clock;
  c.uImpact.value = S.impulse;
  c.uBlur.value = S.impulse * 0.05;
  c.uSpeedBlur.value = S.speedBlur;
  c.uAspect.value = S.tw / S.th;
  blit(M.composite, null);
}

function renderFrame() {
  const game = S.game, r = S.renderer;
  r.info.reset();                                   // autoReset is off so the stats cover the whole frame
  const q = game.quality, dbg = game.debug.post;
  const usePost = !S.broken && q.tier > 0 && q.postfx !== false && dbg && dbg.enabled !== false;
  if (usePost) {
    try {
      if (ensureTargets()) { renderPost(game); return; }
    } catch (err) {
      S.broken = true;
      console.warn('[module:render] post chain disabled, falling back to plain rendering:', err && err.message ? err.message : err);
      try { disposeTargets(); } catch (e2) { /* context may be gone */ }
    }
  }
  renderPlain(game);
}

// --------------------------------------------------------------------------- adaptive resolution
function ratioCap(game) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const q = game.quality, tier = q.tier;
  // Same ceiling the tier starts from (phones sit a notch below native), so a recovery only ever restores
  // resolution the governor shed — it never climbs past the starting point.
  return Math.min(dpr, tier === 2 ? (q.mobile ? 1.5 : 2) : tier === 1 ? (q.mobile ? 1.25 : 1.5) : 1);
}

function resetGovernor() {
  S.sinceStart = 0; S.slowT = 0; S.fastT = 0; S.cooldown = 0; S.avgMs = 16;
  S.recov = 0; S.recovAge = 99; S.recovLock = false;
}

function governor(game) {
  const raw = game.rawDt;
  if (game.state !== 'playing' || !(raw > 0) || raw >= 0.1) return;
  S.sinceStart += raw;
  if (S.sinceStart < 2) return;
  S.avgMs = damp(S.avgMs, raw * 1000, 4, raw);
  if (S.recovAge < 99) S.recovAge += raw;   // seconds since the last resolution recovery (runs through cooldowns)
  if (S.cooldown > 0) { S.cooldown -= raw; S.slowT = 0; S.fastT = 0; return; }

  const q = game.quality;
  const floor = (window.devicePixelRatio || 1) >= 2 ? 1.0 : 0.75;
  // iOS Low Power Mode (and some in-app web views) pin rAF to 30 fps: the frame time sits at ~33 ms whatever
  // we shed. Three resolution drops that leave it there mean the display, not the GPU, is the limit — stop
  // degrading (keep shadows + post) and from then on only react to genuinely slow frames.
  if (S.pinned30 && S.avgMs < 25) { S.pinned30 = false; S.pinHits = 0; }
  if (S.avgMs > (S.pinned30 ? 42 : 21)) {
    S.slowT += raw; S.fastT = 0;
    if (q.pixelRatio > floor + 0.001) {
      if (S.slowT >= 2) {
        if (!S.pinned30 && S.avgMs > 31 && S.avgMs < 36) {
          if (++S.pinHits > 3) { S.pinned30 = true; S.slowT = 0; return; }
        } else S.pinHits = 0;
        if (S.recovAge < 10) S.recovLock = true;   // the recovery did not hold: no more this run
        game.setPixelRatio(Math.max(floor, q.pixelRatio - 0.15));
        S.slowT = 0; S.cooldown = 3;
      }
    } else if (S.slowT >= 4 && q.tier > 0) {
      if (S.recovAge < 10) S.recovLock = true;
      game.setQualityTier(q.tier - 1);
      // applyTier resets pixelRatio to the new tier's cap (e.g. 1.0 -> 1.5): a "downgrade" must not ADD pixels
      if (q.pixelRatio > floor + 0.001) game.setPixelRatio(floor);
      S.slowT = 0; S.cooldown = 3;
    }
  } else if (S.avgMs < 17.6) {
    // Recovery. A 60 Hz display never reports less than ~16.7 ms, so "steady 60 fps for 8 s" is the signal
    // that there is headroom again. One step at a time, at most 3 per run, and never again in this run once
    // a recovery has been followed by a drop within 10 s (recovLock) — so it cannot oscillate.
    S.fastT += raw; S.slowT = 0;
    const cap = ratioCap(game);
    if (S.fastT >= 8 && !S.recovLock && S.recov < 3 && q.pixelRatio < cap - 0.001) {
      game.setPixelRatio(Math.min(cap, q.pixelRatio + 0.15));
      S.recov++; S.recovAge = 0;
      S.fastT = 0; S.cooldown = 3;
    }
  } else {
    S.slowT = 0; S.fastT = 0;
  }
}

// --------------------------------------------------------------------------- module
export default {
  name: 'render',

  init(game) {
    const r = game.renderer;
    S.game = game; S.renderer = r;
    S.manual = game.params.get('manual') === '1';

    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.0;
    r.info.autoReset = false;
    applyShadowSetting();

    const gl = r.getContext();
    const gl2 = r.capabilities.isWebGL2 !== false;
    S.hdr = gl2 && (r.extensions.has('EXT_color_buffer_half_float') || r.extensions.has('EXT_color_buffer_float'));
    S.maxSamples = gl2 ? Math.min(4, r.capabilities.maxSamples || (gl.getParameter ? gl.getParameter(gl.MAX_SAMPLES) : 0) || 0) : 0;
    if (!S.hdr) console.warn('[module:render] float render targets unavailable — post chain runs in 8-bit');

    // full-screen triangle
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    quad = new THREE.Mesh(geo, null);
    quad.frustumCulled = false;
    quadScene = new THREE.Scene();
    quadScene.add(quad);
    quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    black.needsUpdate = true;

    const texel = () => ({ value: new THREE.Vector2(1, 1) });
    M.bright = passMaterial(FRAG_BRIGHT, { tSrc: { value: null }, uTexel: texel(), uThreshold: { value: BLOOM_THRESHOLD } });
    M.down1 = passMaterial(FRAG_DOWN, { tSrc: { value: null }, uTexel: texel() });
    M.down2 = passMaterial(FRAG_DOWN, { tSrc: { value: null }, uTexel: texel() });
    M.down3 = passMaterial(FRAG_DOWN, { tSrc: { value: null }, uTexel: texel() });
    M.up = passMaterial(FRAG_UP, { tLow: { value: null }, tHigh: { value: null }, uTexel: texel() });
    M.rays = passMaterial(FRAG_RAYS, {
      tSrc: { value: null }, uSun: { value: new THREE.Vector2(0.5, 0.5) },
      uColor: { value: new THREE.Vector3(1.0, 0.82, 0.6) }, uStrength: { value: 1 }, uTime: { value: 0 },
    });
    M.composite = passMaterial(FRAG_COMPOSITE, {
      tScene: { value: null }, tBloomA: { value: black }, tBloomB: { value: black }, tRays: { value: black },
      uBloom: { value: 0.55 }, uRays: { value: 0 }, uExposure: { value: 1 }, uMadness: { value: 0 }, uGrade: { value: 1 },
      uTime: { value: 0 }, uImpact: { value: 0 }, uBlur: { value: 0 }, uSpeedBlur: { value: 0 }, uAspect: { value: 1 },
    });

    game.debug.post = { enabled: true, bloom: true, rays: true, grade: true };
    game.debug.renderInfo = () => ({
      pixelRatio: game.quality.pixelRatio, tier: game.quality.tier, passes: S.passes,
      hdr: S.hdr && !S.broken, msaa: S.passes > 0 ? S.msaa : 0,
    });

    game.fx.impact = (strength = 0.5) => {
      const s = clamp01(+strength || 0);
      if (s > S.impulse) S.impulse = s;
    };

    game.events.on('resize', () => { S.dirty = true; });
    game.events.on('quality', () => { S.dirty = true; applyShadowSetting(); S.cooldown = 3; });
    game.events.on('run:start', () => { resetGovernor(); S.impulse = 0; S.speedBlur = 0; });

    game.renderFrame = renderFrame;
  },

  update(dt, game) {
    const raw = clamp(game.rawDt || 0, 0, 0.1);
    S.clock = (S.clock + raw) % 600;
    // impulse decays to ~5% in 0.35 s of real time (so hit-stop does not hold a white frame)
    S.impulse *= Math.exp(-raw / 0.117);
    if (S.impulse < 0.002) S.impulse = 0;
    const p = game.player;
    const sprint = p && game.state === 'playing' ? smoothstep(15, Math.max(16, p.sprintSpeed || 21), p.speed || 0) : 0;
    S.speedBlur = damp(S.speedBlur, sprint * 0.028, 5, raw);
    if (S.speedBlur < 0.0004) S.speedBlur = 0;
    if (!S.manual) governor(game);
  },
};
