// SKY, SUN, CLOUDS, LIGHTING, FOG.
// Owns the atmosphere and the light rig: an analytic sky dome (gradient + Mie glow + HDR sun disc +
// two procedural cloud layers), the sun DirectionalLight with a texel-snapped shadow frustum that
// follows the player, the hemisphere ambient, and the scene fog. Everything slides from a serene
// golden hour to Quixote's storm as game.world.madness rises (and back again).
//
// Provides: game.world.sunDir / sunColor / fogColor / sunLight / hemiLight / exposure / lightning.
import * as THREE from './three.js';
import { GLSL_NOISE, clamp01, lerp, mulberry32, smoothstep } from './util.js';

const SUN_AZIMUTH = 15 * Math.PI / 180;      // ahead-left of the starting heading (+Z); left is +X
const SUN_ELEVATION = 12.5 * Math.PI / 180;  // golden hour
const SHADOW_WIDTH = 70;                     // metres covered by the orthographic shadow frustum
const SHADOW_DIST = 220;                     // light distance behind the shadow target
const SHADOW_LEAD = 12;                      // frustum centre sits this far ahead of the player

// ---------------------------------------------------------------------------- palettes (sRGB hex -> linear)
const hex = (h) => new THREE.Color(h);
const CALM = {
  zenith: hex(0x2c5fae), horizon: hex(0xf3bf7e), ground: hex(0x8d7650), fog: hex(0xdcc096),
  sun: hex(0xffd49a), cloudLit: hex(0xffe6c4), cloudDark: hex(0x82707c),
  hemiSky: hex(0xa9bbdc), hemiGround: hex(0x8f7248),
  sunI: 3.6, hemiI: 1.1, fogDensity: 0.0017, cover: 0.47, discI: 22, sunSize: 0.026, glow: 1.0,
  silver: 2.2, cirrus: 0.6, exposure: 1.0, falloff: 3.6,
};
const STORM = {
  zenith: hex(0x1a1a2e), horizon: hex(0xa8411c), ground: hex(0x2b1a15), fog: hex(0x6a3524),
  sun: hex(0xff7442), cloudLit: hex(0x48465e), cloudDark: hex(0x0e0e16),
  hemiSky: hex(0x56506e), hemiGround: hex(0x40241a),
  sunI: 3.0, hemiI: 0.7, fogDensity: 0.0024, cover: 0.66, discI: 3.6, sunSize: 0.06, glow: 0.75,
  silver: 0.9, cirrus: 0.12, exposure: 0.85, falloff: 9.0,
};

// ---------------------------------------------------------------------------- dome shader
const VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  // rotation only: the dome is always centred on the camera, pinned to the far plane
  vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
  gl_Position = p.xyww;
}`;

const FRAG = /* glsl */ `
uniform vec3 uSunDir, uSunColor, uZenith, uHorizon, uGround, uFog, uCloudLit, uCloudDark, uFlashDir;
uniform float uCover, uSunSize, uDiscI, uGlow, uSilver, uCirrus, uFlash, uMadness, uFalloff;
uniform vec4 uDrift;                       // xy cumulus offset, zw cirrus offset
varying vec3 vDir;
${GLSL_NOISE}
float fbmCum(vec2 p){ float a = 0.5, s = 0.0, n = 0.0;
  for (int i = 0; i < CUM_OCT; i++) { s += a * dqNoise(p); n += a; p = p * 2.03 + vec2(17.13, -9.71); a *= 0.5; } return s / n; }
float fbmLow(vec2 p){ float a = 0.5, s = 0.0, n = 0.0;
  for (int i = 0; i < LOW_OCT; i++) { s += a * dqNoise(p); n += a; p = p * 2.03 + vec2(17.13, -9.71); a *= 0.5; } return s / n; }

void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  float hc = max(h, 0.0);
  float mu = dot(d, uSunDir);
  float mu01 = max(mu, 0.0);

  // Rayleigh-like gradient: deep zenith falling to a pale warm horizon
  vec3 col = mix(uHorizon, uZenith, 1.0 - exp(-hc * uFalloff));
  float haze = exp(-hc * 8.0);

  // Mie forward scatter (Henyey-Greenstein, g = 0.78): tight aureole + broad warm wash low in the sky
  float mie = min(0.3916 / pow(1.6084 - 1.56 * mu, 1.5) * 0.034, 1.6);
  vec3 glow = uSunColor * uGlow * (mie * (0.35 + 0.65 * haze) + pow(mu01, 3.0) * haze * 0.22);
  col += glow;
  vec3 horizonCol = col;

  // projected cloud plane (flattened so it stays finite at the horizon)
  vec2 p = d.xz / (hc + 0.11);
  float fade = smoothstep(0.012, 0.17, h);
  float cloudAlpha = 0.0;
  if (fade > 0.001) {
    // high cirrus: long wind-combed streaks
    vec2 q = vec2(p.x * 0.8 + p.y * 0.6, p.y * 0.8 - p.x * 0.6) * vec2(0.2, 1.1) + uDrift.zw;
    float ci = smoothstep(0.52, 0.86, fbmLow(q + fbmLow(q * 2.3) * 0.35)) * uCirrus * fade;
    vec3 ciCol = mix(uCloudLit, uSunColor * 1.3, 0.35 + 0.5 * pow(mu01, 4.0));
    col = mix(col, ciCol, ci * 0.7);

    // mid cumulus banks
    vec2 cp = p * 1.15 + uDrift.xy;
    float n = fbmCum(cp);
    float lo = 1.0 - uCover;
    float dens = smoothstep(lo, lo + 0.2, n);
    // second, coarser tap toward the sun: less cloud that way = this side is lit
    float n2 = fbmLow(cp + normalize(uSunDir.xz) * 0.22);
    float lit = clamp(0.5 + (n - n2) * 3.2, 0.0, 1.0);
    vec3 cc = mix(uCloudDark, uCloudLit * (0.6 + 0.7 * lit), clamp(1.0 - dens * (1.0 - lit) * 0.9, 0.0, 1.0));
    // warm undersides where the low sun rakes the cloud base
    cc += uSunColor * (1.0 - hc) * lit * (0.05 + 0.13 * mu01);
    // silver lining: thin edges forward-scatter hard toward the sun
    float edge = dens * (1.0 - dens) * 4.0;
    cc += uSunColor * edge * (pow(mu01, 5.0) * uSilver + 0.05);
    // lightning lights the cloud from inside
    cc += vec3(0.72, 0.8, 1.0) * uFlash * dens * (0.35 + 3.0 * pow(max(dot(d, uFlashDir), 0.0), 3.0));
    // aerial perspective: far banks melt into the haze
    cc = mix(cc, horizonCol, haze * 0.75);
    cloudAlpha = dens * fade * 0.94;
    col = mix(col, cc, cloudAlpha);
  }

  // sun disc: soft limb, HDR core; in the vision it swells into an ember glaring through the murk
  float r2 = uSunSize * uSunSize * 0.5;                  // 1 - cos(a) ~ a^2 / 2
  float disc = 1.0 - smoothstep(r2 * 0.45, r2, 1.0 - mu);      // (edge0 < edge1: reversed edges are undefined in GLSL ES)
  float limb = 0.55 + 0.45 * (1.0 - smoothstep(0.0, r2, 1.0 - mu));
  col += uSunColor * disc * limb * uDiscI * (1.0 - cloudAlpha * mix(0.92, 0.6, uMadness));

  // thin fog-matched band so distant terrain dissolves into the sky, then ground bounce below
  vec3 fogBand = uFog + glow * 0.55;
  col = mix(col, fogBand, exp(-hc * 42.0) * 0.85);
  col = mix(col, uGround + glow * 0.12, 1.0 - smoothstep(-0.22, 0.0, h));
  col += vec3(0.5, 0.56, 0.75) * uFlash * 0.12;

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// ---------------------------------------------------------------------------- module state
const S = {
  dome: null, mat: null, sun: null, hemi: null,
  shadowSize: -1,
  driftX: 0, driftY: 0, cirX: 0, cirY: 0,
  strikeIn: 9, flashT: -1, flashPower: 0, thunderIn: -1, thunderVol: 0,
  rnd: mulberry32(1605),
};
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _t = new THREE.Vector3();
const _fog = new THREE.Color();

function domeDefines(tier) {
  return tier === 0 ? { CUM_OCT: 3, LOW_OCT: 1 } : { CUM_OCT: 4, LOW_OCT: 2 };
}

function applyShadowQuality(game) {
  const size = game.quality.shadowSize | 0;
  if (size === S.shadowSize) return;
  S.shadowSize = size;
  const sun = S.sun;
  sun.castShadow = size > 0;
  if (size > 0) {
    sun.shadow.mapSize.set(size, size);
    if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    game.renderer.shadowMap.enabled = true;
    // a texel is ~3.4 cm at 2048 and twice that at 1024: scale the offsets with it
    sun.shadow.bias = -0.00035;
    sun.shadow.normalBias = (SHADOW_WIDTH / size) * 1.6;
  } else if (sun.shadow.map) {
    // shadows switched off (tier 0 / governor downgrade): give the depth map's memory back
    sun.shadow.map.dispose(); sun.shadow.map = null;
  }
}

function resetWeather() {
  S.flashT = -1; S.flashPower = 0; S.thunderIn = -1;
  S.strikeIn = 6 + S.rnd() * 8;
}

/** Double-strike flicker envelope, t seconds after the bolt. */
function flashEnvelope(t) {
  if (t < 0 || t > 0.7) return 0;
  const a = Math.exp(-t * 16);
  const b = t > 0.13 ? Math.exp(-(t - 0.13) * 11) * 0.75 : 0;
  const c = t > 0.3 ? Math.exp(-(t - 0.3) * 9) * 0.4 : 0;
  return Math.max(a, b, c);
}

export default {
  name: 'sky',

  init(game) {
    const w = game.world;
    w.sunDir.set(
      Math.sin(SUN_AZIMUTH) * Math.cos(SUN_ELEVATION),
      Math.sin(SUN_ELEVATION),
      Math.cos(SUN_AZIMUTH) * Math.cos(SUN_ELEVATION),
    ).normalize();
    w.sunColor.copy(CALM.sun);
    w.fogColor.copy(CALM.fog);
    w.exposure = 1;
    w.lightning = 0;

    // ---- dome
    const mat = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG,
      defines: domeDefines(game.quality.tier),
      uniforms: {
        uSunDir: { value: w.sunDir }, uSunColor: { value: new THREE.Color() },
        uZenith: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() },
        uGround: { value: new THREE.Color() }, uFog: { value: new THREE.Color() },
        uCloudLit: { value: new THREE.Color() }, uCloudDark: { value: new THREE.Color() },
        uFlashDir: { value: new THREE.Vector3(0, 0.4, 1).normalize() },
        uCover: { value: CALM.cover }, uSunSize: { value: CALM.sunSize }, uDiscI: { value: CALM.discI },
        uGlow: { value: 1 }, uSilver: { value: CALM.silver }, uCirrus: { value: CALM.cirrus }, uFalloff: { value: CALM.falloff },
        uFlash: { value: 0 }, uMadness: { value: 0 },
        uDrift: { value: new THREE.Vector4() },
      },
      side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
    });
    const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 20), mat);
    dome.name = 'skyDome';
    dome.frustumCulled = false;
    dome.renderOrder = -1000;
    dome.castShadow = false; dome.receiveShadow = false;
    dome.matrixAutoUpdate = false;
    game.scene.add(dome);
    S.dome = dome; S.mat = mat;

    // ---- lights
    const sun = new THREE.DirectionalLight(0xffffff, CALM.sunI);
    sun.name = 'sun';
    const half = SHADOW_WIDTH / 2;
    const cam = sun.shadow.camera;
    cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
    cam.near = 1; cam.far = SHADOW_DIST + 260;
    cam.updateProjectionMatrix();
    const hemi = new THREE.HemisphereLight(0xffffff, 0xffffff, CALM.hemiI);
    hemi.name = 'skyAmbient';
    game.scene.add(sun, sun.target, hemi);
    S.sun = sun; S.hemi = hemi;
    w.sunLight = sun; w.hemiLight = hemi;
    S.shadowSize = -1;
    applyShadowQuality(game);

    // the dome paints the background; no environment map (no PMREM cost)
    game.scene.background = null;
    game.scene.environment = null;

    game.events.on('quality', () => {
      applyShadowQuality(game);
      const d = domeDefines(game.quality.tier);
      if (mat.defines.CUM_OCT !== d.CUM_OCT) { mat.defines = d; mat.needsUpdate = true; }
    });
    game.events.on('run:start', resetWeather);

    resetWeather();
    this.update(0, game);
  },

  update(dt, game) {
    const w = game.world, sun = S.sun, hemi = S.hemi;
    if (!sun) return;
    const u = S.mat.uniforms;
    const m = clamp01(w.madness || 0);
    const k = smoothstep(0, 1, m);

    // ---- lightning: only deep in the vision, every 6-14 s, thunder trailing the flash
    if (m > 0.6) {
      S.strikeIn -= dt;
      if (S.strikeIn <= 0) {
        S.strikeIn = 6 + S.rnd() * 8;
        S.flashT = 0;
        S.flashPower = 0.6 + S.rnd() * 0.4;
        S.thunderIn = 0.6 + S.rnd() * 1.4;
        S.thunderVol = 0.55 + S.flashPower * 0.45;
        const a = S.rnd() * Math.PI * 2;
        u.uFlashDir.value.set(Math.sin(a) * 0.85, 0.35 + S.rnd() * 0.25, Math.cos(a) * 0.85).normalize();
      }
    }
    let flash = 0;
    if (S.flashT >= 0) {
      flash = flashEnvelope(S.flashT) * S.flashPower;   // sampled before advancing so the first frame peaks
      S.flashT += dt;
      if (S.flashT > 0.7) S.flashT = -1;
    }
    if (S.thunderIn >= 0) {
      S.thunderIn -= dt;
      if (S.thunderIn < 0) {
        try { game.audio.play('thunder', { volume: S.thunderVol }); } catch (err) { /* audio is optional */ }
      }
    }
    w.lightning = flash;

    // ---- palette blend
    u.uZenith.value.lerpColors(CALM.zenith, STORM.zenith, k);
    u.uHorizon.value.lerpColors(CALM.horizon, STORM.horizon, k);
    u.uGround.value.lerpColors(CALM.ground, STORM.ground, k);
    u.uCloudLit.value.lerpColors(CALM.cloudLit, STORM.cloudLit, k);
    u.uCloudDark.value.lerpColors(CALM.cloudDark, STORM.cloudDark, k);
    w.sunColor.lerpColors(CALM.sun, STORM.sun, k);
    u.uSunColor.value.copy(w.sunColor);
    u.uCover.value = lerp(CALM.cover, STORM.cover, k);
    u.uSunSize.value = lerp(CALM.sunSize, STORM.sunSize, k);
    u.uDiscI.value = lerp(CALM.discI, STORM.discI, k);
    u.uGlow.value = lerp(CALM.glow, STORM.glow, k);
    u.uSilver.value = lerp(CALM.silver, STORM.silver, k);
    u.uCirrus.value = lerp(CALM.cirrus, STORM.cirrus, k);
    u.uFalloff.value = lerp(CALM.falloff, STORM.falloff, k);
    u.uMadness.value = m;
    u.uFlash.value = flash;

    // ---- fog: horizon haze averaged over azimuth, briefly lifted by lightning
    _fog.lerpColors(CALM.fog, STORM.fog, k);
    w.fogColor.copy(_fog);
    if (flash > 0) { w.fogColor.r += flash * 0.1; w.fogColor.g += flash * 0.11; w.fogColor.b += flash * 0.15; }
    u.uFog.value.copy(w.fogColor);
    const fog = game.scene.fog;
    if (fog) {
      fog.color.copy(w.fogColor);
      if (fog.isFogExp2) fog.density = lerp(CALM.fogDensity, STORM.fogDensity, k);
    }

    // ---- clouds ride the wind; the storm makes them race
    const wind = w.wind;
    const speed = lerp(0.007, 0.05, k) * dt;
    S.driftX -= wind.x * speed; S.driftY -= wind.y * speed;
    S.cirX -= wind.x * speed * 0.22; S.cirY -= wind.y * speed * 0.22;
    u.uDrift.value.set(S.driftX, S.driftY, S.cirX, S.cirY);

    // ---- light rig
    sun.color.copy(w.sunColor);
    sun.intensity = lerp(CALM.sunI, STORM.sunI, k) * (1 - flash * 0.25);
    hemi.color.lerpColors(CALM.hemiSky, STORM.hemiSky, k);
    hemi.groundColor.lerpColors(CALM.hemiGround, STORM.hemiGround, k);
    if (flash > 0) { hemi.color.r += flash * 0.5; hemi.color.g += flash * 0.56; hemi.color.b += flash * 0.75; }
    hemi.intensity = lerp(CALM.hemiI, STORM.hemiI, k) + flash * 1.8;
    w.exposure = lerp(CALM.exposure, STORM.exposure, k);

    // ---- shadow frustum follows the player, snapped to whole shadow texels in light space
    const p = game.player, dir = w.sunDir;
    _t.set(p.pos.x + Math.sin(p.yaw) * SHADOW_LEAD, p.pos.y, p.pos.z + Math.cos(p.yaw) * SHADOW_LEAD);
    if (S.shadowSize > 0) {
      const texel = SHADOW_WIDTH / S.shadowSize;
      _right.set(0, 1, 0).cross(dir).normalize();
      _up.crossVectors(dir, _right);
      const rx = Math.round(_t.dot(_right) / texel) * texel;
      const ry = Math.round(_t.dot(_up) / texel) * texel;
      const rz = _t.dot(dir);
      _t.set(0, 0, 0).addScaledVector(_right, rx).addScaledVector(_up, ry).addScaledVector(dir, rz);
    }
    sun.target.position.copy(_t);
    sun.position.copy(_t).addScaledVector(dir, SHADOW_DIST);
    sun.target.updateMatrixWorld();
  },
};
