/**
 * combat.js — combat resolution (pure logic; the only meshes are the debug quintain).
 *
 * Every 'playing' frame:
 *   1. LANCE    couched lance (swept tip + last 0.9 m of shaft) vs active enemy weak points
 *   2. HAZARDS  enemy hazard capsules vs the rider capsule -> game.player.hurt() + knockback
 *   3. TRAMPLE  weak points flagged `trample` are ridden down by the horse's body
 * plus combo decay, lance shatter / auto-restore and one-time coaching hints.
 *
 * Provides: game.debug.dummy(dist, opts), game.debug.combatLog (last 20 events).
 * Emits:    'lance:hit' {enemy, weakPoint, point, damage, speed, crit, killed, glancing, trample}
 */
import * as THREE from './three.js';
import { clamp, mulberry32 } from './util.js';

// ---- tuning
const AIM_ASSIST = 0.45;        // m added to every weak point radius
const SHAFT_REACH = 0.9;        // m of shaft behind the point that also counts
const WP_COOLDOWN = 0.7;        // s per weak point
const ENEMY_COOLDOWN = 0.3;     // s per enemy
const HAZARD_COOLDOWN = 0.5;    // s per hazard
const MIN_IMPACT = 3.0;         // m/s: below this the lance merely rests against the target
const GLANCE_SPEED = 5;
const CRIT_SPEED = 17;
const REF_SPEED = 15;           // m/s at which a x1 weak point takes BASE_DAMAGE
const BASE_DAMAGE = 30;
const SHATTER_SPEED = 9;       // m/s: a slower blow never breaks the lance
const SHATTER_GAP = 3;         // solid hits guaranteed between two shatters (<= 1 in 4)
const COMBO_TIME = 8;
const COMBO_CAP = 9;
const TRAMPLE_RADIUS = 1.3;
const TRAMPLE_SPEED = 6;
const MAX_SWEEP = 6;            // m: a longer tip jump is a teleport, not a sweep
const LOG_SIZE = 20;
let solidSinceShatter = 0;

// ---- per-run state (cooldowns are stored as the clock time at which the thing is ready again)
let clock = 0;
let wpReady = new WeakMap();
let wpLatched = new WeakSet();  // weak points the lance is still buried in: no re-hit until it pulls clear
let enemyReady = new WeakMap();
let hazardReady = new WeakMap();
let comboTimer = 0;
let lanceTimer = -1;            // counts down while the lance is broken
let hintSlow = false;
let rnd = mulberry32(1605);
let lastHurtBlocked = false;
let prevTipValid = false;
let takeHitWarned = false;
const dummies = [];
const log = [];

// ---- temps (no per-frame allocation)
const _prevTip = new THREE.Vector3();
const _shaft = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _point = new THREE.Vector3();
const _best = new THREE.Vector3();
const _riderA = new THREE.Vector3();
const _riderB = new THREE.Vector3();
const _c1 = new THREE.Vector3();
const _c2 = new THREE.Vector3();
const _v = new THREE.Vector3();

/** Squared distance from point c to segment a->b; writes the closest point into `out`. */
function closestOnSegment(a, b, c, out) {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
  const len2 = abx * abx + aby * aby + abz * abz;
  let t = 0;
  if (len2 > 1e-10) t = clamp(((c.x - a.x) * abx + (c.y - a.y) * aby + (c.z - a.z) * abz) / len2, 0, 1);
  out.set(a.x + abx * t, a.y + aby * t, a.z + abz * t);
  return out.distanceToSquared(c);
}

/**
 * Closest points between segments p1->q1 and p2->q2 (Ericson, Real-Time Collision Detection 5.1.9).
 * Handles segments that degenerate to points. Writes c1 (on the first) and c2 (on the second) and
 * returns the squared distance between them.
 */
function closestSegSeg(p1, q1, p2, q2, c1, c2) {
  const EPS = 1e-9;
  const d1x = q1.x - p1.x, d1y = q1.y - p1.y, d1z = q1.z - p1.z;
  const d2x = q2.x - p2.x, d2y = q2.y - p2.y, d2z = q2.z - p2.z;
  const rx = p1.x - p2.x, ry = p1.y - p2.y, rz = p1.z - p2.z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  let s = 0, t = 0;
  if (a <= EPS && e <= EPS) {
    s = 0; t = 0;
  } else if (a <= EPS) {
    t = clamp(f / e, 0, 1);
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= EPS) {
      s = clamp(-c / a, 0, 1);
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;                  // 0 when the segments are parallel
      s = denom > EPS ? clamp((b * f - c * e) / denom, 0, 1) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = clamp(-c / a, 0, 1); } else if (t > 1) { t = 1; s = clamp((b - c) / a, 0, 1); }
    }
  }
  c1.set(p1.x + d1x * s, p1.y + d1y * s, p1.z + d1z * s);
  c2.set(p2.x + d2x * t, p2.y + d2y * t, p2.z + d2z * t);
  return c1.distanceToSquared(c2);
}

function record(type, a, b, c) {
  if (log.length >= LOG_SIZE) log.shift();
  log.push({ t: +clock.toFixed(3), type, a, b, c });
}

function resetRun(game) {
  clock = 0;
  wpReady = new WeakMap();
  wpLatched = new WeakSet();
  enemyReady = new WeakMap();
  hazardReady = new WeakMap();
  comboTimer = 0;
  lanceTimer = -1;
  solidSinceShatter = 0;
  hintSlow = false;
  lastHurtBlocked = false;
  prevTipValid = false;
  rnd = mulberry32(((game.world && game.world.seed) | 0) ^ 0x51a7c0de);
  dummies.length = 0;           // startRun() already disposed them with the other enemies
  log.length = 0;
}

const ready = (map, key) => { const t = map.get(key); return t === undefined || clock >= t; };

// --------------------------------------------------------------------------- hit resolution
/**
 * Apply one strike. `trample` strikes are the horse riding something down: fixed damage, no shatter,
 * no hitstop. `point` is copied, so callers may pass a temp.
 */
function resolveHit(game, enemy, wp, point, impactSpeed, trample) {
  const p = game.player;
  let damage, glancing = false, crit = false;
  if (trample) {
    damage = 999;
  } else {
    // jousting physics: energy ~ v^2
    const v = impactSpeed / REF_SPEED;
    damage = BASE_DAMAGE * v * v * (wp.mult || 1) * (game.input.spur ? 1.12 : 1);
    glancing = impactSpeed < GLANCE_SPEED;
    if (glancing) damage *= 0.25;
    crit = impactSpeed >= CRIT_SPEED;
  }
  const hitPoint = _point.copy(point).clone();   // per-hit allocation: the payload outlives this frame
  const dir = _fwd.clone();

  let res;
  try { res = enemy.takeHit({ damage, point: hitPoint, weakPoint: wp, speed: impactSpeed, dir }); } catch (err) {
    if (!takeHitWarned) { takeHitWarned = true; console.warn(`[combat] ${enemy.type || 'enemy'}.takeHit threw — assuming the blow landed`, err); }
  }
  let dealt = damage, killed = !enemy.alive, shatter = false;
  if (res && typeof res === 'object') {
    if (Number.isFinite(res.damage)) dealt = res.damage;
    killed = res.killed !== undefined ? !!res.killed : !enemy.alive;
    shatter = !!res.shatter;
  }

  wpReady.set(wp, clock + WP_COOLDOWN);
  if (!trample) wpLatched.add(wp);
  enemyReady.set(enemy, clock + ENEMY_COOLDOWN);

  game.stats.hits++;
  const shown = trample ? 0 : dealt;
  if (shown > game.stats.bestHit) game.stats.bestHit = shown;
  game.combo = Math.min(COMBO_CAP, (game.combo || 0) + 1);
  comboTimer = COMBO_TIME;

  let label;
  if (trample) label = 'ROUTED';
  else if (killed) label = enemy.type === 'rival' ? 'UNHORSED' : (enemy.type === 'giant' || enemy.isBoss || !enemy.type) ? 'GIANT SLAIN' : 'FOE FELLED';
  else if (glancing) label = 'GLANCING BLOW';
  else if (crit) label = 'SHATTERING BLOW';
  else label = 'SOLID HIT';
  const points = trample ? 150 : Math.round(dealt * 10) + (killed ? 2500 : 0);
  game.addScore(points, hitPoint, label);

  game.events.emit('lance:hit', {
    enemy, weakPoint: wp, point: hitPoint, damage: dealt, speed: impactSpeed, crit, killed, glancing, trample,
  });

  // ---- feel
  const fx = game.fx;
  if (trample) {
    fx.shake(0.18, 0.2);
    fx.burst('dust', hitPoint, { count: 8, dir });
  } else {
    const strength = clamp(damage / 90, 0, 1);
    const isHeart = !!wp && wp.id === 'heart';
    if (isHeart && crit) {
      // THE moment: a full-gallop lance through the heart. Replaces the generic feel calls for this hit.
      fx.hitstop(0.14);
      fx.shake(1, 0.6);
      fx.impact(1);
      fx.slowmo(0.2, 0.9);
    } else {
      fx.hitstop(0.05 + 0.09 * strength);
      fx.shake(0.25 + 0.6 * strength, 0.35);
      fx.impact(strength);
      if (crit || killed) fx.slowmo(0.22, crit && killed ? 1.1 : 0.5);
    }
    fx.burst('sparks', hitPoint, { count: Math.round(10 + 30 * strength), dir });

    // The lance only breaks on a solid, fast blow, and never more often than one solid hit in four.
    if (!glancing) solidSinceShatter++;
    if (!glancing && !killed && !isHeart && enemy.alive !== false && impactSpeed >= SHATTER_SPEED && solidSinceShatter > SHATTER_GAP && (shatter || damage > 60) && rnd() < 0.5) {
      solidSinceShatter = 0;
      p.breakLance(hitPoint);
      fx.burst('splinters', hitPoint, { count: 24, dir });
      const hasSancho = !!(game.modules && game.modules.sancho);
      game.hud.toast(hasSancho ? 'Lance shattered — ride to Sancho for another!' : 'Lance shattered!', 3);
      record('shatter', enemy.name || enemy.type, 0, 0);
    }
    if (glancing && !hintSlow) {
      hintSlow = true;
      game.hud.toast('Too slow — strike at a full gallop!', 3);
    }
  }
  record(trample ? 'trample' : 'hit', label, +dealt.toFixed(2), +impactSpeed.toFixed(2));
}

// --------------------------------------------------------------------------- 1) lance
function updateLance(game) {
  const p = game.player, lance = p.lance;
  const couched = lance.intact && (lance.couched || lance.couch > 0.8);
  if (couched && prevTipValid) {
    // last 0.9 m of shaft: the tip pulled back toward the grip
    _v.subVectors(lance.base, lance.tip);
    const len = _v.length();
    if (len > 1e-4) _shaft.copy(lance.tip).addScaledVector(_v, Math.min(SHAFT_REACH, len) / len);
    else _shaft.copy(lance.tip);

    const enemies = game.enemies;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (!e || !e.alive || !e.weakPoints || typeof e.takeHit !== 'function') continue;
      if (!ready(enemyReady, e)) continue;
      // one strike per enemy per frame: pick the weak point the lance passes closest to
      let bestWp = null, bestRatio = 1;
      for (let j = 0; j < e.weakPoints.length; j++) {
        const wp = e.weakPoints[j];
        if (!wp || wp.active !== true || wp.trample === true || !wp.pos) continue;
        const r = (wp.radius || 0.5) + AIM_ASSIST, r2 = r * r;
        const dSweep = closestOnSegment(_prevTip, lance.tip, wp.pos, _c1);
        const dShaft = closestOnSegment(_shaft, lance.tip, wp.pos, _c2);
        const d = Math.min(dSweep, dShaft);
        if (d >= r2) { if (wpLatched.has(wp)) wpLatched.delete(wp); continue; }
        if (wpLatched.has(wp) || !ready(wpReady, wp)) continue;
        const ratio = d / r2;
        if (ratio < bestRatio || !bestWp) { bestRatio = ratio; bestWp = wp; _best.copy(dSweep <= dShaft ? _c1 : _c2); }
      }
      if (!bestWp) continue;
      // closing speed: our own speed plus the enemy's velocity toward us along our forward
      let closing = 0;
      if (e.vel) closing = -(e.vel.x * _fwd.x + e.vel.z * _fwd.z);
      const impactSpeed = Math.max(0, p.speed + closing);
      if (!(impactSpeed >= MIN_IMPACT)) continue;               // also rejects NaN (a bad enemy.vel must not poison hp / score)
      resolveHit(game, e, bestWp, _best, impactSpeed, false);
      if (!lance.intact) break;
    }
  }
  _prevTip.copy(lance.tip);
  prevTipValid = true;
}

// --------------------------------------------------------------------------- 2) hazards
function updateHazards(game) {
  const p = game.player;
  if (!p.alive) return;
  _riderA.set(p.pos.x, p.pos.y + 0.7, p.pos.z);
  _riderB.set(p.pos.x, p.pos.y + 2.4, p.pos.z);
  const enemies = game.enemies;
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    if (!e || !e.alive || !e.hazards) continue;
    for (let j = 0; j < e.hazards.length; j++) {
      const h = e.hazards[j];
      if (!h || h.active !== true || !h.a || !h.b || !ready(hazardReady, h)) continue;
      const reach = (h.radius || 0.4) + p.radius;
      if (!(closestSegSeg(h.a, h.b, _riderA, _riderB, _c1, _c2) < reach * reach)) continue;   // NaN-safe: a poisoned hazard must miss
      lastHurtBlocked = false;
      const amount = Number.isFinite(h.damage) ? h.damage : 10;
      const landed = p.hurt(amount, _c1, h.kind || 'hit');   // core emits 'player:hurt' synchronously
      if (!landed) continue;
      hazardReady.set(h, clock + HAZARD_COOLDOWN);
      // knock the horse away from the blow (horizontal); a blocked blow only shoves
      let kx = p.pos.x - _c1.x, kz = p.pos.z - _c1.z;
      const kl = Math.hypot(kx, kz);
      if (kl > 1e-3) { kx /= kl; kz /= kl; } else { kx = -_fwd.x; kz = -_fwd.z; }
      const knock = (Number.isFinite(h.knock) ? h.knock : 6) * (lastHurtBlocked ? 0.4 : 1);
      p.vel.x += kx * knock;
      p.vel.z += kz * knock;
      game.fx.shake(0.5, 0.4);
      game.fx.impact(0.5);
      record(lastHurtBlocked ? 'blocked' : 'hurt', h.kind || 'hit', lastHurtBlocked ? amount * 0.2 : amount, +p.hp.toFixed(1));
      if (!p.alive) return;
    }
  }
}

// --------------------------------------------------------------------------- 3) trample
function updateTrample(game) {
  const p = game.player;
  if (p.speed < TRAMPLE_SPEED) return;
  const enemies = game.enemies;
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    if (!e || !e.alive || !e.weakPoints || typeof e.takeHit !== 'function') continue;
    for (let j = 0; j < e.weakPoints.length; j++) {
      const wp = e.weakPoints[j];
      if (!wp || wp.trample !== true || wp.active === false || !wp.pos || !ready(wpReady, wp)) continue;
      const r = TRAMPLE_RADIUS + (wp.radius || 0.5);
      const dx = wp.pos.x - p.pos.x, dz = wp.pos.z - p.pos.z, dy = wp.pos.y - p.pos.y;
      if (dx * dx + dz * dz >= r * r || dy < -1.5 || dy > 2.6) continue;
      resolveHit(game, e, wp, wp.pos, p.speed, true);
      if (!e.alive) break;
    }
  }
}

// --------------------------------------------------------------------------- debug quintain
let dummyAssets = null;
function getDummyAssets() {
  if (dummyAssets) return dummyAssets;
  const wood = new THREE.MeshStandardMaterial({ color: 0x5b4330, roughness: 0.86, metalness: 0 });
  const hide = new THREE.MeshStandardMaterial({ color: 0x8c2f22, roughness: 0.7, metalness: 0.05 });
  const iron = new THREE.MeshStandardMaterial({ color: 0x3a3836, roughness: 0.5, metalness: 0.8 });
  dummyAssets = {
    wood, hide, iron,
    post: new THREE.CylinderGeometry(0.09, 0.15, 2.3, 8).translate(0, 1.15, 0),
    beam: new THREE.CylinderGeometry(0.05, 0.07, 1, 6).rotateX(Math.PI / 2).translate(0, 0, 0.5),
    // a jousting target: a shallow domed shield
    target: new THREE.SphereGeometry(0.62, 16, 6, 0, Math.PI * 2, 0, 0.9).rotateX(-Math.PI / 2).scale(1, 1, 0.35),
    flail: new THREE.IcosahedronGeometry(0.3, 1),
  };
  return dummyAssets;
}

/**
 * Adds a practice quintain `dist` metres ahead of the player. The post stands to the player's left so
 * the horse rides past it; the target hangs on the riding line at lance height.
 * opts { hp = 400, mult = 1, swing = true (rotating flail arm; false = a static bar across the path
 *        6 m beyond the target), hazardDamage = 20, hazard = true }
 */
function spawnDummy(game, dist = 30, opts = {}) {
  const p = game.player;
  const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
  const lx = fz, lz = -fx;                                    // player's left
  const ax = p.pos.x + fx * dist, az = p.pos.z + fz * dist;   // point on the riding line
  const px = ax + lx * 1.7, pz = az + lz * 1.7;               // post
  const ground = game.world.heightAt(px, pz);
  const lineY = game.world.heightAt(ax, az);
  const swing = opts.swing !== false;
  const A = getDummyAssets();

  const group = new THREE.Group();
  group.position.set(px, ground, pz);
  const post = new THREE.Mesh(A.post, A.wood);
  const targetArm = new THREE.Mesh(A.beam, A.wood);
  targetArm.position.y = 1.75; targetArm.scale.z = 1.7; targetArm.rotation.y = Math.atan2(-lx, -lz);
  const target = new THREE.Mesh(A.target, A.hide);
  target.position.set(ax - px, lineY + 1.7 - ground, az - pz);
  target.rotation.y = Math.atan2(-fx, -fz);                   // faces the oncoming rider
  const flailArm = new THREE.Group();
  flailArm.position.y = 2.2;
  const flailBeam = new THREE.Mesh(A.beam, A.wood); flailBeam.scale.z = 3.0;
  const flailHead = new THREE.Mesh(A.flail, A.iron); flailHead.position.z = 3.0;
  flailArm.add(flailBeam, flailHead);
  flailArm.visible = swing && opts.hazard !== false;
  group.add(post, targetArm, target, flailArm);
  group.traverse((o) => { if (o.isMesh) { o.castShadow = true; } });
  if (game.scene) game.scene.add(group);

  const hazard = {
    id: 'flail', a: new THREE.Vector3(), b: new THREE.Vector3(), radius: 0.35,
    damage: opts.hazardDamage !== undefined ? opts.hazardDamage : 20, knock: 6,
    active: opts.hazard !== false, kind: 'swing',
  };
  const e = {
    type: 'dummy', name: 'Quintain', isBoss: false,
    alive: true, hp: opts.hp || 400, maxHp: opts.hp || 400,
    pos: new THREE.Vector3(px, ground, pz), radius: 0.3, height: 2.3,
    madness: 0, vel: new THREE.Vector3(),
    weakPoints: [{ id: 'target', pos: new THREE.Vector3(ax, lineY + 1.7, az), radius: 0.6, mult: opts.mult || 1, active: true }],
    hazards: [hazard],
    group, angle: Math.PI * 0.5, hits: 0, wobble: 0,
    takeHit(hit) {
      const dmg = Math.min(e.hp, hit.damage);
      e.hp -= dmg; e.hits++; e.wobble = 1;
      const killed = e.hp <= 0;
      if (killed) { e.weakPoints[0].active = false; hazard.active = false; game.killEnemy(e); }
      return { damage: dmg, killed };
    },
    update(dt) {
      if (swing) {
        e.angle += dt * 1.6;
        flailArm.rotation.y = e.angle;
        const sx = Math.sin(e.angle), sz = Math.cos(e.angle);
        hazard.a.set(px + sx * 0.5, ground + 2.2, pz + sz * 0.5);
        hazard.b.set(px + sx * 3.0, ground + 2.2, pz + sz * 3.0);
      }
      // struck target shudders, then settles (decaying spring)
      e.wobble = Math.max(0, e.wobble - dt * 1.8);
      target.rotation.x = Math.sin(e.wobble * 14) * 0.5 * e.wobble * e.wobble;
      if (!e.alive) group.rotation.z = Math.min(1.35, group.rotation.z + dt * 2.2);
    },
    dispose() {
      if (group.parent) group.parent.remove(group);
      const i = dummies.indexOf(e);
      if (i >= 0) dummies.splice(i, 1);
      game.removeEnemy(e);
    },
  };
  if (!swing) {
    // static bar across the riding line, chest height, 6 m past the target
    const bx = ax + fx * 6, bz = az + fz * 6, by = game.world.heightAt(bx, bz) + 1.5;
    hazard.a.set(bx + lx * 1.5, by, bz + lz * 1.5);
    hazard.b.set(bx - lx * 1.5, by, bz - lz * 1.5);
  }
  e.update(0);
  dummies.push(e);
  game.addEnemy(e);
  return e;
}

// --------------------------------------------------------------------------- module
export default {
  name: 'combat',

  init(game) {
    resetRun(game);
    game.events.on('run:start', () => resetRun(game));
    game.events.on('player:hurt', (ev) => { lastHurtBlocked = !!(ev && ev.blocked); });
    game.debug.combatLog = log;
    game.debug.dummy = (dist = 30, opts = {}) => spawnDummy(game, dist, opts);
  },

  update(dt, game) {
    try {
      if (game.state !== 'playing') { prevTipValid = false; return; }
      const p = game.player;
      if (!p || !p.lance) return;
      clock += dt;
      _fwd.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));

      // a teleported lance (respawn, cutscene) must not sweep the map
      if (prevTipValid && _prevTip.distanceToSquared(p.lance.tip) > MAX_SWEEP * MAX_SWEEP) prevTipValid = false;

      for (let i = 0; i < dummies.length; i++) dummies[i].update(dt);

      updateLance(game);
      updateTrample(game);
      updateHazards(game);

      // combo runs out
      if (game.combo > 0) {
        comboTimer -= dt;
        if (comboTimer <= 0) game.combo = 0;
      }

      // broken lance: Sancho re-arms the knight; without him (or if he never arrives) it comes back by itself
      if (!p.lance.intact) {
        if (lanceTimer < 0) lanceTimer = game.modules && game.modules.sancho ? 8 : 4;
        lanceTimer -= dt;
        if (lanceTimer <= 0 && p.alive) {
          lanceTimer = -1;
          p.restoreLance();
          game.hud.toast('A fresh lance', 2);
          record('restore', 'auto', 0, 0);
        }
      } else {
        lanceTimer = -1;
      }
    } catch (err) {
      if (!this._warned) { this._warned = true; console.error('[module:combat] update failed', err); }
    }
  },
};
