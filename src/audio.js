// AUDIO — 100% procedural WebAudio: SFX synthesis, continuous beds, and a generative adaptive
// Spanish/Phrygian score. Everything is a silent no-op until unlock() succeeds inside a user gesture.
//
// Graph:  voice -> [pan] -> sfxBus ─┐
//         beds  -> ambBus ──────────┼-> master -> compressor -> trim -> destination
//         layer gains -> musicBus ──┘
//         (voices / music / beds) -> reverbIn -> convolver -> reverbOut -> master
import { clamp, clamp01, damp, smoothstep } from './util.js';

const MAX_VOICES = 26, DEDUPE_MS = 35, LOOKAHEAD = 0.25;
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
const rnd = (a, b) => a + Math.random() * (b - a);

let game = null, ctx = null, unlocked = false, failed = false, warned = false;
let master, comp, trim, sfxBus, musicBus, ambBus, reverbIn;
let whiteBuf, brownBuf, silentBuf = null;
let muted = false, musicVol = 1, sfxVol = 1;
const voices = [];                 // live SFX voices: { out, pan, wet, end }
const lastPlayed = new Map();      // de-dupe: key -> performance.now()
const pluckCache = new Map();      // midi -> AudioBuffer (Karplus-Strong)
let hoofSide = 1, retryT = 0;

// beds
const beds = { wind: null, windLp: null, crickets: null, drone: null, sub: null, breath: null, t: 0, lark: 6 };
// music
const L = { guitar: null, strum: null, perc: null, strings: null, brass: null, cue: null };
const music = { next: 0, step: 0, bar: 0, intensity: 0, scheduled: 0, pending: 0, mode: 'title', prewarm: 0, cue: false, entry: false };

// Andalusian cadence Am – G – F – E (E Phrygian dominant). bass + four chord tones (MIDI).
const CHORDS = [
  { bass: 45, tones: [57, 60, 64, 69], strum: [45, 52, 57, 60, 64] },
  { bass: 43, tones: [55, 59, 62, 67], strum: [43, 50, 55, 59, 62] },
  { bass: 41, tones: [53, 57, 60, 65], strum: [41, 48, 53, 57, 60] },
  { bass: 40, tones: [56, 59, 64, 68], strum: [40, 47, 52, 56, 59, 64] },
];
// 12-count bar (eighth notes). -1 rest, 9 bass, 8 bass fifth, 0..3 chord tones.
const ARP = [9, -1, 0, 1, 2, 1, 8, -1, 1, 2, 3, 2];
const ACCENT = [1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0];       // flamenco 12-count accents (12,3,6,8,10)
const RUN = [69, 68, 65, 64];                               // A G# F E — the Phrygian fall onto E
const LAMENT = [69, 67, 65, 64];
// The ride theme: a falling sequence over the cadence (one phrase per chord, 12 eighths each; -1 = rest).
const MELODY = [
  [76, -1, -1, 72, -1, 76, 81, -1, -1, 79, -1, 76],
  [74, -1, -1, 71, -1, 74, 79, -1, -1, 77, -1, 74],
  [72, -1, -1, 69, -1, 72, 77, -1, -1, 76, -1, 72],
  [71, -1, -1, 68, -1, 71, 76, -1, -1, -1, -1, -1],
];
// strum/cue notes first so the run-start flourish never waits on a render
const ALL_NOTES = [40, 47, 52, 56, 59, 64, 45, 57, 60, 69, 76, 72, 81, 79, 74, 71, 77, 41, 43, 48, 50, 53, 55, 62, 65, 67, 68, 80];

function warnOnce(err) {
  if (warned) return;
  warned = true;
  console.warn('[audio] degraded:', err && err.message ? err.message : err);
}

// ------------------------------------------------------------------ buffers (built once at unlock)
function makeNoise(seconds, brown) {
  const n = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, n, ctx.sampleRate);
  const d = buf.getChannelData(0);
  if (!brown) { for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1; return buf; }
  // brown noise is looped by the beds: render n + F samples and fold the tail into the head so the loop
  // point is continuous (no thump every pass), then remove the DC offset.
  const F = Math.min(4096, n >> 2), x = new Float32Array(n + F);
  let last = 0, mean = 0;
  for (let i = 0; i < n + F; i++) { last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02; x[i] = last * 3.5; }
  for (let i = 0; i < n; i++) {
    if (i < F) { const a = i / F; d[i] = x[i] * a + x[n + i] * (1 - a); } else d[i] = x[i];
    mean += d[i];
  }
  mean /= n;
  for (let i = 0; i < n; i++) d[i] -= mean;
  return buf;
}

/** Exponentially decaying noise that darkens over time: a dry stone-plain reverb tail (~1.8 s). */
function makeImpulse() {
  const sr = ctx.sampleRate, n = Math.floor(sr * 1.8);
  const buf = ctx.createBuffer(2, n, sr);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / n;
      const a = 0.55 - 0.45 * t;                    // one-pole coefficient falls -> tail gets darker
      lp += a * ((Math.random() * 2 - 1) - lp);
      d[i] = lp * Math.exp(-t * 6.2) * (i < 64 ? i / 64 : 1);
    }
  }
  return buf;
}

/** 4 s loop of cricket chirps (pulsed 4.3 kHz) over a faint cicada shimmer. */
function makeCrickets() {
  const sr = ctx.sampleRate, n = Math.floor(sr * 4);
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const c1 = (t * 1.75) % 1, c2 = ((t + 0.31) * 1.25) % 1;         // two insects, different rates
    const p1 = c1 < 0.22 ? Math.max(0, Math.sin(c1 * 3 / 0.22 * Math.PI * 2 - 1.2)) : 0;
    const p2 = c2 < 0.3 ? Math.max(0, Math.sin(c2 * 4 / 0.3 * Math.PI * 2 - 1.2)) : 0;
    let s = Math.sin(t * 4300 * 6.2832) * p1 * 0.5 + Math.sin(t * 3650 * 6.2832) * p2 * 0.3;
    s += Math.sin(t * 6900 * 6.2832 + Math.sin(t * 43 * 6.2832) * 2) * 0.05 * (0.6 + 0.4 * Math.sin(t * 1.5708));
    d[i] = s;
  }
  return buf;
}

/** Karplus-Strong plucked string, pre-rendered per pitch (nylon-ish: low-passed excitation). */
function pluckBuffer(midi) {
  let buf = pluckCache.get(midi);
  if (buf) return buf;
  const sr = ctx.sampleRate, f = mtof(midi);
  const N = Math.max(2, Math.round(sr / f));
  const len = Math.floor(sr * (midi < 50 ? 2.0 : 1.5));
  buf = ctx.createBuffer(1, len, sr);
  const d = buf.getChannelData(0);
  const ring = new Float32Array(N);
  let lp = 0;
  for (let i = 0; i < N; i++) { lp += 0.55 * ((Math.random() * 2 - 1) - lp); ring[i] = lp; }
  const decay = midi < 50 ? 0.9975 : 0.9955;
  let j = 0;
  for (let i = 0; i < len; i++) {
    const k = j + 1 === N ? 0 : j + 1;
    const v = ring[j];
    ring[j] = (v + ring[k]) * 0.5 * decay;
    d[i] = v * (i < 40 ? i / 40 : 1);
    j = k;
  }
  pluckCache.set(midi, buf);
  return buf;
}

// ------------------------------------------------------------------ synthesis helpers
/** 0 -> peak (linear attack) -> optional hold -> exponential fall to silence at t + dur. */
function shape(param, t, peak, attack, dur, hold = 0) {
  if (attack < 0.003) attack = 0.003;                // never faster than 3 ms: no clicks on phone speakers
  param.setValueAtTime(0.0001, t);
  param.linearRampToValueAtTime(peak, t + attack);
  if (hold > 0) param.setValueAtTime(peak, t + attack + hold);
  param.exponentialRampToValueAtTime(0.0001, t + Math.max(dur, attack + hold + 0.01));
}

/** Shared 'ended' handler: unhook the finished source's tail node so the graph never accumulates dead nodes
 *  (older iOS Safari does not collect them promptly). No closure per note. */
function cut(e) {
  const s = e.target, n = s._tail;
  if (s._m) { s._m = 0; music.pending--; }
  if (n) { s._tail = null; try { n.disconnect(); } catch (err) { /* already gone */ } }
  s.onended = null;
}

function tone(out, type, f0, f1, t, dur, peak, attack = 0.004, glide = 0) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(f0, t);
  if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + (glide || dur));
  shape(g.gain, t, peak, attack, dur);
  o.connect(g); g.connect(out);
  o._tail = g; o.onended = cut;
  o.start(t); o.stop(t + dur + 0.05);
  return o;
}

function noise(out, buf, t, dur, peak, type, f0, f1, q = 0.7, attack = 0.003) {
  const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
  s.buffer = buf; s.loop = true;
  f.type = type; f.Q.value = q;
  f.frequency.setValueAtTime(f0, t);
  if (f1 !== f0) f.frequency.exponentialRampToValueAtTime(Math.max(10, f1), t + dur);
  shape(g.gain, t, peak, attack, dur);
  s.connect(f); f.connect(g); g.connect(out);
  s._tail = g; s.onended = cut;
  s.start(t, Math.random() * (buf.duration - 0.1)); s.stop(t + dur + 0.05);
}

/** Inharmonic sine partials: steel clangs and bells. */
function partials(out, t, base, ratios, dur, peak, attack = 0.002) {
  for (let i = 0; i < ratios.length; i++) {
    tone(out, 'sine', base * ratios[i], base * ratios[i] * 0.997, t, dur * (1 - i * 0.09), peak / (1 + i * 0.5), attack);
  }
}
const BELL = [0.5, 1, 1.19, 1.5, 2, 2.51, 3.01];
const STEEL = [1, 1.61, 2.29, 3.38, 4.4];

/** Throat-like voice: saws (+noise) through two sliding formant band-passes. Roars, grunts, bleats, whinnies. */
function formant(out, t, dur, o) {
  const mix = ctx.createGain(), env = ctx.createGain();
  mix.gain.value = 0.6;
  shape(env.gain, t, o.peak, o.attack || 0.03, dur, o.hold || 0);
  for (let i = 0; i < 2; i++) {
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    const det = i ? 1.013 : 1;
    osc.frequency.setValueAtTime(o.f0 * det, t);
    osc.frequency.exponentialRampToValueAtTime(o.f1 * det, t + dur);
    if (o.vib) {
      const lfo = ctx.createOscillator(), lg = ctx.createGain();
      lfo.frequency.value = o.vib; lg.gain.value = o.vibDepth || o.f0 * 0.05;
      lfo.connect(lg); lg.connect(osc.frequency);
      lfo.start(t); lfo.stop(t + dur + 0.05);
    }
    if (i === 0) { osc._tail = env; osc.onended = cut; }
    osc.connect(mix); osc.start(t); osc.stop(t + dur + 0.05);
  }
  if (o.growl) {                                   // amplitude roughness
    const lfo = ctx.createOscillator(), lg = ctx.createGain();
    lfo.type = 'sawtooth'; lfo.frequency.value = o.growl; lg.gain.value = 0.4;
    lfo.connect(lg); lg.connect(mix.gain);
    lfo.start(t); lfo.stop(t + dur + 0.05);
  }
  if (o.noise) {
    const s = ctx.createBufferSource(), ng = ctx.createGain();
    s.buffer = whiteBuf; s.loop = true; ng.gain.value = o.noise;
    s.connect(ng); ng.connect(mix);
    s.start(t, Math.random()); s.stop(t + dur + 0.05);
  }
  const fs = [o.a0, o.a1, o.b0, o.b1];
  for (let i = 0; i < 2; i++) {
    const bp = ctx.createBiquadFilter(), bg = ctx.createGain();
    bp.type = 'bandpass'; bp.Q.value = o.q || 4;
    bp.frequency.setValueAtTime(fs[i * 2], t);
    bp.frequency.exponentialRampToValueAtTime(fs[i * 2 + 1], t + dur);
    bg.gain.value = i ? 0.7 : 1;
    mix.connect(bp); bp.connect(bg); bg.connect(env);
  }
  env.connect(out);
}

/** Brass-like tone: detuned saws through a low-pass that opens with the attack. */
function brass(out, t, f, dur, peak, attack = 0.06) {
  const lp = ctx.createBiquadFilter(), g = ctx.createGain();
  lp.type = 'lowpass'; lp.Q.value = 1.2;
  lp.frequency.setValueAtTime(f * 1.2, t);
  lp.frequency.linearRampToValueAtTime(f * 5, t + attack * 1.5);
  lp.frequency.exponentialRampToValueAtTime(f * 2, t + dur);
  shape(g.gain, t, peak, attack, dur, dur * 0.55);
  for (let i = 0; i < 2; i++) {
    const o = ctx.createOscillator();
    o.type = 'sawtooth'; o.frequency.value = f * (i ? 1.006 : 0.996);
    if (i === 0) { o._tail = g; o.onended = cut; }
    o.connect(lp); o.start(t); o.stop(t + dur + 0.05);
  }
  lp.connect(g); g.connect(out);
}

function timpani(out, t, f, peak) {
  tone(out, 'sine', f * 1.25, f, t, 1.1, peak, 0.004, 0.08);
  tone(out, 'sine', f * 1.5, f * 1.5, t, 0.5, peak * 0.3);
  noise(out, brownBuf, t, 0.25, peak * 0.6, 'lowpass', 500, 120);
}

// ------------------------------------------------------------------ SFX definitions
// fn(out, t, pitch) builds a short-lived graph into `out` and returns its duration (s).
// gain: level into the sfx bus · wet: reverb send · ref: distance (m) at which a positioned sound is half as loud.
const SFX = {
  // Phone speakers roll off below ~200 Hz, so every "heavy" sound carries a mid-band body as well as its sub.
  hoof: { gain: 0.36, wet: 0.06, ref: 9, fn(out, t, p) {
    const v = rnd(0.9, 1.1);
    tone(out, 'sine', 84 * p * v, 44 * p, t, 0.17, 0.9, 0.003, 0.06);                  // weight (headphones)
    tone(out, 'triangle', 330 * p * v, 170 * p, t, 0.07, 0.42, 0.003, 0.04);            // hollow clop (phone)
    noise(out, brownBuf, t, 0.11, 0.55, 'lowpass', 320, 110);
    noise(out, whiteBuf, t, 0.05, 0.2, 'bandpass', 1500 * p * v, 800, 1.4);            // dirt scuff
    return 0.2;
  } },
  lanceHit: { gain: 0.8, wet: 0.25, ref: 30, pri: 1, fn(out, t, p) {
    noise(out, whiteBuf, t, 0.09, 0.8, 'bandpass', 2600, 800, 0.8);
    tone(out, 'triangle', 430 * p, 170, t, 0.13, 0.5);
    partials(out, t, 1370 * p, STEEL, 0.55, 0.16);
    tone(out, 'sine', 125, 38, t, 0.38, 0.9, 0.004, 0.12);
    return 0.6;
  } },
  critRing: { gain: 0.5, wet: 0.4, ref: 30, fn(out, t, p) {
    partials(out, t, 2090 * p, [1, 1.5, 2.01, 2.74], 1.3, 0.22, 0.004);
    return 1.3;
  } },
  lanceShatter: { gain: 0.8, wet: 0.2, ref: 30, pri: 1, fn(out, t) {
    noise(out, whiteBuf, t, 0.12, 0.9, 'bandpass', 2200, 600, 0.7);
    tone(out, 'triangle', 320, 85, t, 0.2, 0.6);
    for (let i = 0; i < 14; i++) {
      const k = Math.pow(Math.random(), 1.5), f = rnd(1400, 5500);
      noise(out, whiteBuf, t + 0.02 + k * 0.5, rnd(0.015, 0.05), 0.5 * (1 - k * 0.7), 'bandpass', f, f * 0.6, 3, 0.001);
    }
    return 0.75;
  } },
  giantRoar: { gain: 0.85, wet: 0.5, ref: 90, pri: 1, fn(out, t, p) {
    formant(out, t, 2.5, { f0: 78 * p, f1: 44 * p, peak: 1.6, attack: 0.25, hold: 1.2, a0: 520, a1: 300, b0: 1150, b1: 640, q: 3, noise: 0.35, growl: 27 });
    formant(out, t + 0.05, 2.4, { f0: 117 * p, f1: 62 * p, peak: 0.7, attack: 0.4, hold: 0.9, a0: 800, a1: 420, b0: 2300, b1: 1300, q: 5, noise: 0.5, growl: 19 });
    tone(out, 'sine', 52, 30, t, 2.5, 0.55, 0.3);
    return 2.6;
  } },
  giantStep: { gain: 0.8, wet: 0.3, ref: 50, fn(out, t, p) {
    tone(out, 'sine', 72 * p, 27, t, 0.75, 1.0, 0.005, 0.22);
    tone(out, 'triangle', 190 * p, 62, t, 0.3, 0.5, 0.004, 0.14);                       // body knock
    noise(out, brownBuf, t, 1.3, 0.7, 'lowpass', 240, 55, 0.7, 0.01);
    noise(out, whiteBuf, t, 0.22, 0.3, 'bandpass', 700, 240, 0.8, 0.004);               // earth crunch
    noise(out, whiteBuf, t, 0.08, 0.15, 'lowpass', 1200, 300);
    return 1.35;
  } },
  giantSwing: { gain: 0.7, wet: 0.2, ref: 45, fn(out, t, p) {
    noise(out, brownBuf, t, 0.95, 1.0, 'bandpass', 130 * p, 560 * p, 1.4, 0.42);
    noise(out, whiteBuf, t + 0.15, 0.7, 0.2, 'bandpass', 400, 1500, 1.2, 0.3);
    return 1.0;
  } },
  giantSlam: { gain: 0.85, wet: 0.4, ref: 60, pri: 1, fn(out, t) {
    tone(out, 'sine', 95, 23, t, 1.1, 1.0, 0.004, 0.3);
    tone(out, 'triangle', 240, 58, t, 0.42, 0.6, 0.004, 0.2);                           // mid crack of the impact
    noise(out, whiteBuf, t, 0.5, 0.4, 'bandpass', 900, 220, 0.7, 0.004);                // rolling rubble
    noise(out, whiteBuf, t, 0.14, 0.6, 'lowpass', 3200, 380);
    noise(out, brownBuf, t, 1.9, 0.8, 'lowpass', 420, 60, 0.7, 0.01);
    for (let i = 0; i < 7; i++) noise(out, whiteBuf, t + rnd(0.25, 1.3), 0.04, 0.12, 'bandpass', rnd(900, 3000), 700, 2, 0.001);
    return 2.0;
  } },
  giantFall: { gain: 0.85, wet: 0.45, ref: 90, pri: 1, fn(out, t) {
    noise(out, brownBuf, t, 4.0, 0.8, 'lowpass', 190, 55, 0.7, 0.7);
    for (let i = 0; i < 10; i++) {                         // cracking timbers
      const ti = t + rnd(0, 2.4), f = rnd(900, 2600);
      noise(out, whiteBuf, ti, rnd(0.04, 0.1), 0.45, 'bandpass', f, f * 0.5, 1.5, 0.001);
      tone(out, 'triangle', rnd(160, 260), 70, ti, 0.14, 0.3);
    }
    tone(out, 'sine', 64, 21, t + 2.2, 1.6, 1.0, 0.006, 0.4);   // the body lands
    tone(out, 'triangle', 210, 55, t + 2.2, 0.5, 0.6, 0.005, 0.25);
    noise(out, whiteBuf, t + 2.2, 0.7, 0.45, 'bandpass', 800, 200, 0.7, 0.005);
    noise(out, brownBuf, t + 2.2, 1.7, 0.8, 'lowpass', 500, 60, 0.7, 0.01);
    for (let i = 0; i < 22; i++) {                         // debris rain
      const f = rnd(700, 3800);
      noise(out, whiteBuf, t + rnd(2.3, 3.9), 0.035, rnd(0.06, 0.18), 'bandpass', f, f * 0.7, 2.5, 0.001);
    }
    return 4.1;
  } },
  transform: { gain: 0.6, wet: 0.5, ref: 110, pri: 1, fn(out, t) {
    const lp = ctx.createBiquadFilter(), env = ctx.createGain(), trem = ctx.createOscillator(), tg = ctx.createGain();
    lp.type = 'lowpass'; lp.Q.value = 2;
    lp.frequency.setValueAtTime(260, t); lp.frequency.exponentialRampToValueAtTime(2600, t + 3.3);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(0.5, t + 3.1);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 3.5);
    trem.frequency.setValueAtTime(5, t); trem.frequency.linearRampToValueAtTime(11, t + 3.3);
    const tremAmp = ctx.createGain();                       // 1 ± 0.3, multiplies the swell
    tg.gain.value = 0.3; trem.connect(tg); tg.connect(tremAmp.gain); trem.start(t); trem.stop(t + 3.6);
    const fr = [82.4, 87.3, 123.5, 130.8, 174.6, 233.1];     // E + F, B + C, F, Bb: stacked semitone rubs
    for (let i = 0; i < fr.length; i++) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sawtooth'; g.gain.value = 0.2;
      o.frequency.setValueAtTime(fr[i], t);
      o.frequency.exponentialRampToValueAtTime(fr[i] * (1.34 + i * 0.03), t + 3.4);
      o.connect(g); g.connect(lp); o.start(t); o.stop(t + 3.6);
    }
    lp.connect(env); env.connect(tremAmp); tremAmp.connect(out);
    for (let i = 0; i < 7; i++) {                          // creaking wood: stick-slip squeals
      const ti = t + rnd(0.1, 2.9), f = rnd(170, 420);
      formant(out, ti, rnd(0.18, 0.4), { f0: f, f1: f * rnd(0.6, 1.5), peak: 0.35, attack: 0.02, a0: 700, a1: 1100, b0: 1900, b1: 1500, q: 7, growl: rnd(30, 60) });
    }
    noise(out, brownBuf, t, 3.5, 0.5, 'lowpass', 120, 400, 0.7, 2.8);
    tone(out, 'sine', 40, 62, t, 3.5, 0.5, 2.9);
    return 3.7;
  } },
  thunder: { gain: 0.8, wet: 0.5, ref: 400, fn(out, t) {
    noise(out, whiteBuf, t, 0.16, 0.8, 'lowpass', 4200, 280);
    noise(out, brownBuf, t, 3.4, 0.9, 'lowpass', 520, 48, 0.7, 0.06);
    for (let i = 0; i < 3; i++) noise(out, brownBuf, t + rnd(0.4, 1.8), 1.2, 0.5, 'lowpass', 260, 55, 0.7, 0.15);
    return 3.6;
  } },
  hurt: { gain: 0.75, wet: 0.15, ref: 20, pri: 1, fn(out, t, p) {
    partials(out, t, 820 * p, [1, 2.11, 3.23], 0.2, 0.25);
    noise(out, whiteBuf, t, 0.05, 0.5, 'bandpass', 3000, 1500, 1);
    tone(out, 'sine', 140, 50, t, 0.22, 0.7);
    formant(out, t + 0.03, 0.3, { f0: 150 * p, f1: 96 * p, peak: 0.9, attack: 0.02, a0: 640, a1: 480, b0: 1150, b1: 900, q: 5, noise: 0.15 });
    return 0.4;
  } },
  block: { gain: 0.75, wet: 0.15, ref: 20, pri: 1, fn(out, t, p) {
    tone(out, 'sine', 200 * p, 105, t, 0.15, 0.9, 0.003, 0.05);
    noise(out, whiteBuf, t, 0.045, 0.45, 'bandpass', 950, 600, 1.5);
    partials(out, t, 1240 * p, [1, 1.7], 0.14, 0.1);
    return 0.2;
  } },
  sheep: { gain: 0.4, wet: 0.15, ref: 14, fn(out, t, p) {
    formant(out, t, 0.6, { f0: 430 * p, f1: 340 * p, peak: 0.8, attack: 0.05, hold: 0.3, a0: 950, a1: 1150, b0: 2400, b1: 2200, q: 5, vib: 9.5, vibDepth: 34, noise: 0.08 });
    return 0.65;
  } },
  whoosh: { gain: 0.45, wet: 0.1, ref: 20, fn(out, t, p) {
    noise(out, whiteBuf, t, 0.36, 0.7, 'bandpass', 480 * p, 2300 * p, 1.3, 0.13);
    return 0.4;
  } },
  ui: { gain: 0.4, wet: 0.05, ref: 10, fn(out, t, p) {
    tone(out, 'triangle', 640 * p, 470 * p, t, 0.06, 0.6, 0.002);
    noise(out, whiteBuf, t, 0.02, 0.2, 'bandpass', 2400, 1800, 2, 0.001);
    return 0.1;
  } },
  click: { gain: 0.25, wet: 0, ref: 10, fn(out, t, p) {
    tone(out, 'triangle', 520 * p, 420 * p, t, 0.05, 0.5, 0.002);
    return 0.08;
  } },
  chapter: { gain: 0.8, wet: 0.6, ref: 100, pri: 1, fn(out, t) {
    tone(out, 'sine', 98, 54, t, 0.7, 1.0, 0.004, 0.1);
    noise(out, brownBuf, t, 0.35, 0.7, 'lowpass', 600, 150);
    partials(out, t + 0.55, 493.88, BELL, 3.6, 0.12, 0.006);   // B: fifth of E, third of G — sits in the cadence
    return 4.2;
  } },
  death: { gain: 0.8, wet: 0.6, ref: 100, pri: 1, fn(out, t) {
    for (let i = 0; i < 3; i++) partials(out, t + 0.2 + i * 1.9, 164.8, BELL, 3.4, 0.2 - i * 0.03, 0.008);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 170;
    lp.connect(out);
    tone(lp, 'sawtooth', 41.2, 41.2, t, 6.4, 0.45, 1.6);
    tone(lp, 'sawtooth', 61.9, 61.4, t, 6.4, 0.3, 2.2);
    return 7.2;
  } },
  victory: { gain: 0.6, wet: 0.45, ref: 100, pri: 1, fn(out, t) {
    const seq = [64, 68, 71];                               // E major rising, then the held chord
    for (let i = 0; i < 3; i++) brass(out, t + i * 0.19, mtof(seq[i]), 0.26, 0.3, 0.03);
    const ch = [52, 64, 68, 71, 76];
    for (let i = 0; i < ch.length; i++) brass(out, t + 0.6, mtof(ch[i]), 1.9, 0.2, 0.07);
    timpani(out, t + 0.6, 82.4, 0.9);
    timpani(out, t, 61.7, 0.5);
    return 2.8;
  } },
  spur: { gain: 0.45, wet: 0.15, ref: 14, fn(out, t, p) {
    noise(out, whiteBuf, t, 0.2, 0.5, 'bandpass', 1500, 600, 0.9, 0.02);                    // snort
    formant(out, t + 0.1, 0.62, { f0: 1250 * p, f1: 560 * p, peak: 0.55, attack: 0.05, hold: 0.15, a0: 1900, a1: 1000, b0: 3200, b1: 1700, q: 4, vib: 13, vibDepth: 110, noise: 0.25 });
    return 0.8;
  } },
  lanceReady: { gain: 0.5, wet: 0.25, ref: 14, fn(out, t, p) {
    tone(out, 'triangle', 310 * p, 205, t, 0.09, 0.8, 0.002);
    noise(out, whiteBuf, t, 0.03, 0.3, 'bandpass', 1300, 900, 2, 0.001);
    partials(out, t + 0.07, 1900 * p, [1, 1.5, 2.21], 0.7, 0.16);
    return 0.8;
  } },
  lark: { gain: 0.1, wet: 0.5, ref: 60, fn(out, t) {
    let ti = t;
    for (let i = 0; i < 9; i++) {
      const f = rnd(2600, 4600), d = rnd(0.05, 0.11);
      tone(out, 'sine', f, f * rnd(0.75, 1.3), ti, d, 0.5, 0.01);
      ti += d + rnd(0.01, 0.07);
    }
    return ti - t + 0.1;
  } },
};

// ------------------------------------------------------------------ play()
function playInner(name, opts) {
  if (!unlocked || muted || ctx.state !== 'running') return;
  const def = SFX[name] || SFX.click;
  const key = (opts && opts.key) || name;
  const nowMs = performance.now();
  const last = lastPlayed.get(key);
  if (last !== undefined && nowMs - last < DEDUPE_MS) return;
  if (voices.length >= (def.pri ? MAX_VOICES + 6 : MAX_VOICES)) return;
  lastPlayed.set(key, nowMs);

  let vol = opts && opts.volume !== undefined ? opts.volume : 1;
  const pitch = clamp(opts && opts.pitch ? opts.pitch : 1, 0.4, 2.5);
  let pan = opts && opts.pan ? opts.pan : 0;
  const pos = opts && opts.pos;
  if (pos && game.player) {
    const pp = game.player.pos;
    const dx = pos.x - pp.x, dy = pos.y - pp.y, dz = pos.z - pp.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    vol *= def.ref / (def.ref + Math.max(0, d - 3));        // inverse-distance rolloff
    const e = game.camera ? game.camera.matrixWorld.elements : null;   // column 0 = camera right
    if (e && d > 0.5) pan = clamp((dx * e[0] + dy * e[1] + dz * e[2]) / (d + 6), -0.85, 0.85);
  }
  vol = clamp(vol, 0, 1.6) * def.gain;
  if (vol < 0.004) return;

  const t = ctx.currentTime + 0.006;
  const out = ctx.createGain();
  out.gain.value = vol;
  let panner = null, wet = null;
  if (pan && ctx.createStereoPanner) {
    panner = ctx.createStereoPanner();
    panner.pan.value = pan;
    out.connect(panner); panner.connect(sfxBus);
  } else out.connect(sfxBus);
  if (def.wet > 0) {
    wet = ctx.createGain(); wet.gain.value = def.wet;
    out.connect(wet); wet.connect(reverbIn);
  }
  const dur = def.fn(out, t, pitch);
  voices.push({ out, panner, wet, end: t + dur + 0.25 });
}

function play(name, opts) {
  if (!ctx || failed) return;
  try { playInner(name, opts); } catch (err) { warnOnce(err); }
}

function reapVoices(now) {
  for (let i = voices.length - 1; i >= 0; i--) {
    const v = voices[i];
    if (now < v.end) continue;
    v.out.disconnect();
    if (v.panner) v.panner.disconnect();
    if (v.wet) v.wet.disconnect();
    voices[i] = voices[voices.length - 1];
    voices.pop();
  }
}

// ------------------------------------------------------------------ graph / unlock
function loopSource(buf, dest, rate = 1) {
  const s = ctx.createBufferSource();
  s.buffer = buf; s.loop = true; s.playbackRate.value = rate;
  s.connect(dest); s.start();
  return s;
}

function buildGraph() {
  master = ctx.createGain();
  comp = ctx.createDynamicsCompressor();
  trim = ctx.createGain();
  // Gentle limiter. The WebAudio compressor adds ~4 dB (x1.58) of make-up gain at these settings, so the
  // 0.62 trim nets x0.98 below threshold: a full-scale transient that slips past the 3 ms attack still
  // lands under 0 dBFS, and a sustained +6 dB overload settles near -6 dBFS.
  comp.threshold.value = -8; comp.knee.value = 6; comp.ratio.value = 6;
  comp.attack.value = 0.003; comp.release.value = 0.25;
  trim.gain.value = 0.62;
  master.gain.value = muted ? 0 : 0.9;
  master.connect(comp); comp.connect(trim);
  // Final safety: a soft-knee clipper (linear below 0.7, tanh shoulder, ceiling 0.93) so a transient that
  // beats the compressor's attack saturates smoothly instead of hard-clipping the phone's DAC.
  let last = trim;
  if (ctx.createWaveShaper) {
    const clip = ctx.createWaveShaper(), N = 1025, curve = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const x = (i / (N - 1)) * 2 - 1, a = Math.abs(x);
      curve[i] = (x < 0 ? -1 : 1) * (a < 0.7 ? a : 0.7 + 0.3 * Math.tanh((a - 0.7) / 0.3));
    }
    clip.curve = curve;
    trim.connect(clip); last = clip;
  }
  last.connect(ctx.destination);

  sfxBus = ctx.createGain(); sfxBus.gain.value = 0.9 * sfxVol; sfxBus.connect(master);
  ambBus = ctx.createGain(); ambBus.gain.value = 0.9 * sfxVol; ambBus.connect(master);
  musicBus = ctx.createGain(); musicBus.gain.value = 0.34 * musicVol; musicBus.connect(master);

  whiteBuf = makeNoise(2, false);
  brownBuf = makeNoise(3, true);

  reverbIn = ctx.createGain();
  const conv = ctx.createConvolver(), revOut = ctx.createGain();
  conv.buffer = makeImpulse();
  revOut.gain.value = 0.9;
  reverbIn.connect(conv); conv.connect(revOut); revOut.connect(master);
  const mSend = ctx.createGain(); mSend.gain.value = 0.3;
  musicBus.connect(mSend); mSend.connect(reverbIn);

  // --- beds (all start silent; update() drives the gains)
  const bed = (dest = ambBus) => { const g = ctx.createGain(); g.gain.value = 0; g.connect(dest); return g; };
  beds.wind = bed();
  beds.windLp = ctx.createBiquadFilter();
  beds.windLp.type = 'lowpass'; beds.windLp.frequency.value = 350; beds.windLp.Q.value = 0.6;
  const gust = ctx.createGain(); gust.gain.value = 0.75;        // slow gusting: 0.75 ± 0.25
  const gl = ctx.createOscillator(), glg = ctx.createGain();
  gl.frequency.value = 0.11; glg.gain.value = 0.25; gl.connect(glg); glg.connect(gust.gain); gl.start();
  loopSource(brownBuf, beds.windLp, 1.7); loopSource(whiteBuf, beds.windLp, 0.6);
  beds.windLp.connect(gust); gust.connect(beds.wind);

  beds.crickets = bed();
  loopSource(makeCrickets(), beds.crickets);
  const cw = ctx.createGain(); cw.gain.value = 0.3; beds.crickets.connect(cw); cw.connect(reverbIn);

  beds.drone = bed();
  const dlp = ctx.createBiquadFilter(); dlp.type = 'lowpass'; dlp.frequency.value = 210; dlp.Q.value = 1.5;
  dlp.connect(beds.drone);
  const dfr = [41.2, 41.55, 61.74, 82.9];                        // E1 pair beating, B1, E2
  for (let i = 0; i < dfr.length; i++) {
    const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = dfr[i];
    o.connect(dlp); o.start();
  }
  beds.sub = bed();
  const so = ctx.createOscillator(); so.frequency.value = 34;
  const sl = ctx.createOscillator(), slg = ctx.createGain(), sg = ctx.createGain();
  sg.gain.value = 0.6; sl.frequency.value = 0.23; slg.gain.value = 0.4;
  sl.connect(slg); slg.connect(sg.gain); so.connect(sg); sg.connect(beds.sub);
  so.start(); sl.start();
  loopSource(brownBuf, dlp, 0.5);

  // horse breathing: band-passed noise pulsed 0..1 by an LFO at gallop-stride rate
  beds.breath = bed();
  const bbp = ctx.createBiquadFilter(); bbp.type = 'bandpass'; bbp.frequency.value = 850; bbp.Q.value = 1.1;
  const bpulse = ctx.createGain(); bpulse.gain.value = 0.5;
  const bl = ctx.createOscillator(), blg = ctx.createGain();
  bl.frequency.value = 2.35; blg.gain.value = 0.5; bl.connect(blg); blg.connect(bpulse.gain); bl.start();
  loopSource(whiteBuf, bbp, 0.8); bbp.connect(bpulse); bpulse.connect(beds.breath);

  // --- music layers
  for (const k in L) { L[k] = ctx.createGain(); L[k].gain.value = k === 'cue' ? 1.25 : 0; L[k].connect(musicBus); }
}

function resume() {
  if (!ctx || document.hidden || (game && game.state === 'paused')) return;
  if (ctx.state !== 'running') { const p = ctx.resume(); if (p && p.catch) p.catch(() => {}); }
}
function suspend() {
  if (ctx && ctx.state === 'running') { const p = ctx.suspend(); if (p && p.catch) p.catch(() => {}); }
}

function unlock() {
  if (failed) return;
  try {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { failed = true; warnOnce('AudioContext unavailable'); return; }
      // iPhone: Web Audio obeys the ringer switch unless the session is 'playback' (Safari 16.4+/17)
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* optional API */ }
      ctx = new AC({ latencyHint: 'interactive' });
      buildGraph();
      ctx.addEventListener('statechange', () => { if (ctx.state === 'interrupted' || ctx.state === 'suspended') resume(); });
    }
    const wasRunning = ctx.state === 'running';
    resume();
    if (!unlocked || !wasRunning) {                  // iOS: a buffer must start inside the gesture. pointerdown
      const s = ctx.createBufferSource();            // does not count there, so repeat on touchend / click
      if (!silentBuf) silentBuf = ctx.createBuffer(1, 1, ctx.sampleRate);   // until the context reports running.
      s.buffer = silentBuf;
      s.connect(ctx.destination); s.start(0);
      if (!unlocked) { unlocked = true; music.next = 0; }
    }
  } catch (err) { failed = true; ctx = null; unlocked = false; warnOnce(err); }
}

function setMuted(m) {
  muted = !!m;
  try { localStorage.setItem('dq.muted', muted ? '1' : '0'); } catch (e) { /* storage may be unavailable */ }
  if (ctx && master) master.gain.setTargetAtTime(muted ? 0 : 0.9, ctx.currentTime, 0.05);
}
function setMusicVolume(v) {
  musicVol = clamp01(v);
  if (ctx && musicBus) musicBus.gain.setTargetAtTime(0.34 * musicVol, ctx.currentTime, 0.08);
}
function setSfxVolume(v) {
  sfxVol = clamp01(v);
  if (!ctx || !sfxBus) return;
  sfxBus.gain.setTargetAtTime(0.9 * sfxVol, ctx.currentTime, 0.08);
  ambBus.gain.setTargetAtTime(0.9 * sfxVol, ctx.currentTime, 0.08);
}

// ------------------------------------------------------------------ music voices
function pluck(t, midi, vel, dest) {
  const s = ctx.createBufferSource(), g = ctx.createGain();
  s.buffer = pluckBuffer(midi);
  g.gain.value = vel;
  s.connect(g); g.connect(dest);
  s._tail = g; s._m = 1; s.onended = cut;
  s.start(t);
  music.scheduled++; music.pending++;
}
function strum(t, notes, vel, up, dest = L.strum, spread = 0.011) {
  const n = notes.length;
  for (let i = 0; i < n; i++) pluck(t + i * spread, notes[up ? n - 1 - i : i], vel * rnd(0.75, 1), dest);
}
/** Run-start flourish: a rasgueado triplet on E, the big chord with a horn fifth and a drum — then the
 *  ride theme enters on A minor one beat later. Fired from update() once the context is really running. */
function runCue(now) {
  const t = now + 0.06, E = CHORDS[3].strum;
  strum(t, E, 0.32, false, L.cue); strum(t + 0.13, E, 0.42, true, L.cue); strum(t + 0.26, E, 0.52, false, L.cue);
  strum(t + 0.5, E, 0.8, false, L.cue, 0.02);
  timpani(L.cue, t + 0.5, 82.41, 0.75);
  brass(L.cue, t + 0.5, mtof(52), 1.5, 0.15, 0.09);
  brass(L.cue, t + 0.5, mtof(59), 1.5, 0.12, 0.09);
  brass(L.cue, t + 0.74, mtof(64), 1.25, 0.11, 0.09);
  music.next = t + 1.08; music.step = 0; music.bar = 0; music.entry = true;
}
function palma(t, vel) {
  noise(L.perc, whiteBuf, t, 0.04, vel, 'bandpass', 2100, 1500, 2.2, 0.001);
  noise(L.perc, whiteBuf, t + 0.012, 0.035, vel * 0.7, 'bandpass', 1700, 1300, 2.2, 0.001);
}
function cajon(t, vel) {
  tone(L.perc, 'sine', 118, 56, t, 0.2, vel, 0.003, 0.07);
  noise(L.perc, brownBuf, t, 0.09, vel * 0.5, 'lowpass', 700, 200);
}
function stringPulse(t, midi, dur, vel, attack = 0.025, cutoff = 950) {
  const lp = ctx.createBiquadFilter(), g = ctx.createGain();
  lp.type = 'lowpass'; lp.frequency.value = cutoff; lp.Q.value = 0.8;
  shape(g.gain, t, vel, attack, dur, attack > 0.2 ? dur * 0.45 : 0);
  const f = mtof(midi);
  for (let i = 0; i < 2; i++) {
    const o = ctx.createOscillator();
    o.type = 'sawtooth'; o.frequency.value = f * (i ? 1.007 : 0.995);
    if (i === 0) { o._tail = g; o.onended = cut; }
    o.connect(lp); o.start(t); o.stop(t + dur + 0.05);
  }
  lp.connect(g); g.connect(L.strings);
}

/** One eighth-note of the 12-count bar. Layers that are silent are not synthesized at all. */
function scheduleStep(step, bar, t, stepDur) {
  const ch = CHORDS[bar & 3], I = music.intensity, mode = music.mode;
  if (mode === 'dead') {                              // solo lament: bass, one falling melody note, a sigh of chord
    if (step === 0) { pluck(t, ch.bass, 0.8, L.guitar); pluck(t + 0.03, LAMENT[bar & 3] + 12, 0.55, L.guitar); }
    else if (step === 6) pluck(t, ch.tones[1], 0.4, L.guitar);
    else if (step === 9) pluck(t, LAMENT[bar & 3], 0.5, L.guitar);
    return;
  }
  const calm = mode === 'title' || I < 0.2;
  // --- arpeggio guitar (always)
  const a = ARP[step];
  const fall = (bar & 3) === 3 && step >= 8;          // E bar ends with the Phrygian run
  const theme = mode === 'title' || I < 0.3;          // the calm ride / title theme sings over the arpeggio
  if (fall) pluck(t, RUN[step - 8] + (I > 0.5 || theme ? 12 : 0), 0.62, L.guitar);
  else if (a === 9) pluck(t, ch.bass, 0.85, L.guitar);
  else if (a === 8) pluck(t, ch.bass + 7, 0.6, L.guitar);
  else if (a >= 0 && !(calm && Math.random() < 0.3)) pluck(t, ch.tones[a], rnd(0.4, 0.55), L.guitar);
  if (theme) {
    const m = MELODY[bar & 3][step];
    // full phrase on the first pass, only its long notes on the answer (bars 4-7), and so on
    if (m > 0 && ((bar & 4) === 0 || step === 0 || step === 6)) pluck(t + 0.012, m, mode === 'title' ? 0.62 : 0.56, L.guitar);
    if (step === 0) {                                  // soft sustained string pad: root + fifth, slow bow
      stringPulse(t, ch.bass + 12, stepDur * 12.5, 0.34, stepDur * 3, 700);
      stringPulse(t, ch.bass + 19, stepDur * 12.5, 0.22, stepDur * 4, 700);
    }
  }
  if (music.entry && step === 0) { music.entry = false; strum(t, ch.strum, 0.6, false, L.cue, 0.018); cajon(t, 0.5); }

  const acc = ACCENT[step];
  if (I > 0.28) {                                     // rasgueado on the compás accents
    if (acc) strum(t, ch.strum, step === 0 ? 0.5 : 0.36, step === 8);
    else if (I > 0.7 && (step & 1)) strum(t, ch.strum, 0.16, true);
  }
  if (I > 0.22) {                                     // palmas + cajón
    if (step === 0 || step === 6) cajon(t, 0.9);
    if (acc) palma(t, 0.5);
    else if (I > 0.5) palma(t, 0.18);
    if (I > 0.75 && step === 11) { palma(t + stepDur * 0.5, 0.3); cajon(t + stepDur * 0.5, 0.5); }
  }
  if (I > 0.42) stringPulse(t, ch.bass + (step % 3 === 2 ? 7 : 0), stepDur * 0.9, acc ? 0.5 : 0.32);
  if (I > 0.58) {
    if (step === 0) timpani(L.brass, t, mtof(ch.bass), 0.8);
    if ((bar & 3) === 3 && step === 0) {              // brass swell on the E major resolution
      const bn = [40, 52, 56, 59, 64];
      for (let i = 0; i < bn.length; i++) brass(L.brass, t, mtof(bn[i]), stepDur * 11, 0.16, stepDur * 4);
    }
  }
}

/** setTargetAtTime only when the target really moved: keeps every AudioParam timeline short (WebKit walks the
 *  whole event list each render quantum, so per-frame automation calls slowly cost more and more). */
const _aim = new Float32Array(16).fill(-1);
function aim(i, param, v, now, tc) {
  const d = v - _aim[i];
  if ((d < 0 ? -d : d) <= 0.012 * (v < 0.02 ? 0.02 : v)) return;
  _aim[i] = v;
  param.setTargetAtTime(v, now, tc);
}

function updateMusic(now, rawDt) {
  const st = game.state;
  music.mode = st === 'dead' ? 'dead' : st === 'title' || st === 'loading' ? 'title' : st === 'victory' ? 'victory' : 'play';

  // intensity = max(madness, nearby threat, combo) — quick to rise, slow to relax
  let target = 0;
  if (music.mode === 'play') {
    target = Math.max(game.world.madness, game.combo / 9);
    const pp = game.player.pos, es = game.enemies;
    for (let i = 0; i < es.length; i++) {
      const e = es[i];
      if (!e.alive || !e.pos || e.type === 'sheep') continue;
      const dx = e.pos.x - pp.x, dz = e.pos.z - pp.z;
      const range = e.type === 'giant' ? 160 : 70;
      const f = (1 - Math.sqrt(dx * dx + dz * dz) / range) * (e.type === 'giant' ? 1 : 0.65);
      if (f > target) target = f;
    }
  } else if (music.mode === 'victory') target = 0.5;
  target = clamp01(target);
  music.intensity = damp(music.intensity, target, target > music.intensity ? 0.9 : 0.3, rawDt);
  const I = music.intensity;

  // layer crossfades (~2 s: time constant 0.6 s)
  const dead = music.mode === 'dead';
  const pad = music.mode === 'title' ? 0.5 : 0.45 * (1 - smoothstep(0.25, 0.4, I));
  aim(0, L.guitar.gain, dead ? 0.9 : 1 - 0.25 * I, now, 0.6);
  aim(1, L.strum.gain, dead ? 0 : smoothstep(0.28, 0.5, I), now, 0.6);
  aim(2, L.perc.gain, dead ? 0 : smoothstep(0.22, 0.45, I) * 0.9, now, 0.6);
  aim(3, L.strings.gain, dead ? 0 : Math.max(pad, smoothstep(0.42, 0.7, I) * 0.5), now, 0.6);
  aim(4, L.brass.gain, dead ? 0 : smoothstep(0.58, 0.8, I) * 0.8, now, 0.6);
  if (music.cue) { music.cue = false; if (music.mode === 'play') runCue(now); }

  // look-ahead scheduler. After a stall or pause, restart just ahead of "now" instead of bursting.
  const bpm = dead ? 60 : music.mode === 'title' ? 88 : 104 + 28 * I;
  const stepDur = 30 / bpm;                           // eighth note
  if (music.next < now - 0.05) music.next = now + 0.06;
  let guard = 0;
  while (music.next < now + LOOKAHEAD && guard++ < 6) {
    scheduleStep(music.step, music.bar, music.next, stepDur);
    music.next += stepDur;
    if (++music.step >= 12) { music.step = 0; music.bar++; }
  }
}

// ------------------------------------------------------------------ beds
function updateBeds(now) {
  const p = game.player, w = game.world;
  const st = game.state;
  const live = st === 'playing' || st === 'title' || st === 'victory';
  const sp = clamp01(p.speed / p.sprintSpeed);
  const mad = clamp01(w.madness);
  const amb = Math.hypot(w.wind.x, w.wind.y);
  aim(5, beds.wind.gain, 0.035 + amb * 0.03 + sp * sp * 0.26 + mad * 0.06, now, 0.25);
  aim(6, beds.windLp.frequency, 300 + sp * sp * 2300 + mad * 400, now, 0.25);
  aim(7, beds.crickets.gain, live ? 0.055 * (1 - mad) * (1 - mad) * (1 - sp * 0.5) : 0, now, 0.5);
  aim(8, beds.drone.gain, st === 'dead' ? 0.05 : mad * 0.16, now, 0.6);
  aim(9, beds.sub.gain, mad * 0.3, now, 0.6);
  const sprint = st === 'playing' ? smoothstep(p.maxSpeed, p.sprintSpeed, p.speed) : 0;
  aim(10, beds.breath.gain, sprint * 0.07, now, 0.3);
}

// ------------------------------------------------------------------ module
const _hoofOpts = { volume: 1, pitch: 1, pan: 0, pos: null, key: '' };
const _evOpts = { volume: 1, pitch: 1, pos: null };
function ev(name, pos, volume = 1, pitch = 1) {
  _evOpts.pos = pos || null; _evOpts.volume = volume; _evOpts.pitch = pitch;
  play(name, _evOpts);
}

export default {
  name: 'audio',

  init(g) {
    game = g;
    try { muted = localStorage.getItem('dq.muted') === '1'; } catch (e) { muted = false; }

    const api = game.audio;                           // keep the object identity other modules may hold
    api.play = play; api.unlock = unlock; api.setMuted = setMuted;
    api.setMusicVolume = setMusicVolume; api.setSfxVolume = setSfxVolume;
    Object.defineProperty(api, 'muted', { get: () => muted, set: setMuted, enumerable: true, configurable: true });

    game.debug.audioInfo = () => ({
      state: ctx ? ctx.state : failed ? 'unavailable' : 'locked',
      voices: voices.length, intensity: music.intensity, scheduled: music.scheduled,
      pending: music.pending, muted, unlocked, mode: music.mode, plucks: pluckCache.size,
      sampleRate: ctx ? ctx.sampleRate : 0, now: ctx ? ctx.currentTime : 0, next: music.next,
    });

    // Test hook (analyser is created lazily, so it costs nothing in normal play): pre-clipper output peak.
    let an = null, anBuf = null;
    game.debug.audioPeak = () => {
      if (!ctx || !trim || !ctx.createAnalyser) return 0;
      if (!an) { an = ctx.createAnalyser(); an.fftSize = 2048; anBuf = new Float32Array(2048); trim.connect(an); }
      if (!an.getFloatTimeDomainData) return 0;
      an.getFloatTimeDomainData(anBuf);
      let m = 0;
      for (let i = 0; i < anBuf.length; i++) { const v = anBuf[i] < 0 ? -anBuf[i] : anBuf[i]; if (v > m) m = v; }
      return m;
    };

    // Safety net: any first gesture unlocks audio even if no other module calls unlock().
    const gesture = () => { if (!unlocked) unlock(); else resume(); };
    for (const type of ['pointerdown', 'touchend', 'keydown', 'click']) {
      window.addEventListener(type, gesture, { passive: true, capture: true });
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) suspend(); else resume(); });
    window.addEventListener('pageshow', resume);

    const on = game.events.on.bind(game.events);
    on('state', ({ from, to }) => {
      if (to === 'paused') suspend();
      else if (from === 'paused') resume();
      if (to === 'dead') play('death');
      else if (to === 'victory') play('victory');
    });
    on('run:start', () => {
      music.intensity = 0; music.step = 0; music.bar = 0; music.next = 0;
      music.cue = true;                               // flourish fires from update() once the context runs
      beds.lark = 9;
      resume();
    });
    on('footfall', (e) => {
      if (!e) return;
      const s = clamp01(e.strength === undefined ? 0.7 : e.strength);
      const o = _hoofOpts;
      o.pitch = rnd(0.9, 1.12);
      if (e.who === 'player') {
        hoofSide = -hoofSide;
        o.pos = null; o.pan = hoofSide * 0.22; o.volume = 0.35 + 0.65 * s; o.key = 'hoof';
      } else {
        o.pos = e.pos || null; o.pan = 0; o.volume = 0.3 + 0.4 * s; o.key = 'hoof:other';
      }
      play('hoof', o);
    });
    on('lance:hit', (e) => {
      const dmg = e && e.damage ? e.damage : 20;
      ev('lanceHit', e && e.point, clamp(0.6 + dmg / 90, 0.6, 1.3), rnd(0.94, 1.06));
      if (e && e.crit) ev('critRing', e.point, 1, rnd(0.97, 1.04));
    });
    on('lance:shatter', (e) => ev('lanceShatter', e && e.point));
    on('lance:restore', () => play('lanceReady'));
    on('player:hurt', (e) => play(e && e.blocked ? 'block' : 'hurt'));
    on('giant:step', (e) => ev('giantStep', e && e.pos, 0.6 + 0.4 * clamp01(e && e.strength !== undefined ? e.strength : 1), rnd(0.9, 1.1)));
    on('giant:slam', (e) => ev('giantSlam', e && e.pos));
    on('giant:transform', (e) => { ev('transform', e && e.pos); ev('thunder', null, 0.5); });
    on('enemy:death', (e) => {
      const en = e && e.enemy;
      if (en && en.type === 'giant') ev('giantFall', e.pos);
      else if (en && en.type === 'sheep') ev('sheep', e.pos, 0.8, 1.15);
    });
    on('chapter:start', () => play('chapter'));
  },

  update(dt, g) {
    if (!ctx || !unlocked || failed) return;
    try {
      if (ctx.state !== 'running') {                  // iOS 'interrupted' (call, Siri, tab switch) or a resume that
        retryT -= g.rawDt;                            // has not landed yet: nudge it about once a second
        if (retryT <= 0) { retryT = 1; resume(); }
        return;
      }
      const now = ctx.currentTime;
      reapVoices(now);
      // pre-render one pluck buffer per frame after unlock so no note ever renders mid-phrase
      if (music.prewarm < ALL_NOTES.length) pluckBuffer(ALL_NOTES[music.prewarm++]);
      updateMusic(now, g.rawDt);
      beds.t += g.rawDt;
      if (beds.t > 0.06) {                            // ~16 Hz is plenty for smoothed bed gains
        beds.t = 0;
        updateBeds(now);
      }
      // a far lark over the calm plain
      if ((g.state === 'playing' || g.state === 'title') && g.world.madness < 0.25) {
        beds.lark -= g.rawDt;
        if (beds.lark <= 0) { beds.lark = rnd(7, 16); _evOpts.pos = null; _evOpts.volume = rnd(0.5, 1); _evOpts.pitch = 1; play('lark', _evOpts); }
      }
    } catch (err) { warnOnce(err); }
  },
};
