// PLAYER CONTROLLER — Don Quixote on Rocinante.
// Owns game.player's motion (riding model, collisions, lance / shield state) and drives the horse + knight
// visuals. Uses game.factories.horse / knight when present, otherwise a built-in stand-in with the same
// interface so the game is always playable. See game.js for the contract.
import * as THREE from './three.js';
import { clamp, clamp01, lerp, damp, smoothstep, TAU } from './util.js';

const GAITS = ['idle', 'walk', 'trot', 'canter', 'gallop'];
const GRAVITY_ON_SLOPE = 4.2;         // m/s2 per unit slope: hills matter but never stall a gallop
const TOP = 21;

// ---- module state
const S = {
  game: null, root: null, horse: null, knight: null, standIn: false,
  steer: 0, recoil: 0, rear: 0, dead: false,
  winded: false, spurIdle: 0, prevSpur: false, bumpCd: 0,
  pitch: 0, roll: 0, deathT: 0,
};

// ---- hoisted temporaries (update() must not allocate)
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _back = new THREE.Vector3();
const _footPos = new THREE.Vector3();
const _footEvt = { who: 'player', pos: _footPos, strength: 0, hoof: 0 };
const _hoofFx = { count: 2, dir: _back, speed: 2, spread: 0.6, scale: 1 };
const _spurFx = { count: 8, dir: _back, speed: 3, spread: 0.9, scale: 1.2 };
const _hArgs = { speed: 0, turn: 0, rear: 0, dead: false };
const _kArgs = { couch: 0, shield: 0, speed: 0, turn: 0, recoil: 0, lanceIntact: true, dead: false };

// =========================================================================== stand-in models
function part(geo, mat, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true;
  return m;
}
function lathe(points, segs = 14) {
  const pts = [];
  for (let i = 0; i < points.length; i += 2) pts.push(new THREE.Vector2(points[i], points[i + 1]));
  return new THREE.LatheGeometry(pts, segs);
}

/** Lean, pale, rawboned horse. Same interface as game.factories.horse. */
function buildStandInHorse() {
  const coat = new THREE.MeshStandardMaterial({ color: 0x9a8a74, roughness: 0.82, metalness: 0 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x2a221b, roughness: 0.9, metalness: 0 });
  const leather = new THREE.MeshStandardMaterial({ color: 0x4a2c18, roughness: 0.7, metalness: 0.05 });
  const group = new THREE.Group();
  const body = new THREE.Group();          // everything that bobs / rears / falls
  group.add(body);

  const barrelGeo = lathe([0, -1.05, 0.25, -1.0, 0.37, -0.7, 0.34, -0.2, 0.38, 0.35, 0.33, 0.75, 0.2, 0.95, 0, 1.0], 16);
  barrelGeo.rotateX(Math.PI / 2);          // lathe axis Y -> Z (nose toward +Z)
  barrelGeo.scale(0.8, 1, 1);
  body.add(part(barrelGeo, coat, 0, 1.3, 0));

  const neck = new THREE.Group();
  neck.position.set(0, 1.48, 0.78);
  neck.rotation.x = 0.7;
  const neckGeo = new THREE.CylinderGeometry(0.12, 0.23, 0.95, 10);
  neckGeo.translate(0, 0.42, 0);
  neckGeo.scale(0.75, 1, 1.15);
  neck.add(part(neckGeo, coat));
  neck.add(part(new THREE.BoxGeometry(0.05, 0.86, 0.14), dark, 0, 0.45, -0.2));     // mane
  const head = new THREE.Group();
  head.position.set(0, 0.86, 0.02);
  head.rotation.x = 1.25;
  const headGeo = new THREE.CylinderGeometry(0.07, 0.14, 0.58, 8);
  headGeo.translate(0, 0.2, 0);
  headGeo.scale(0.8, 1, 1.1);
  head.add(part(headGeo, coat));
  const earGeo = new THREE.ConeGeometry(0.035, 0.13, 5);
  head.add(part(earGeo, coat, 0.07, -0.02, -0.14), part(earGeo, coat, -0.07, -0.02, -0.14));
  neck.add(head);
  body.add(neck);

  const tailGeo = new THREE.ConeGeometry(0.09, 0.95, 7);
  tailGeo.translate(0, -0.45, 0);
  const tail = part(tailGeo, dark, 0, 1.48, -1.02);
  tail.rotation.x = -0.3;
  body.add(tail);

  const saddleGeo = new THREE.SphereGeometry(0.3, 12, 8);
  saddleGeo.scale(0.95, 0.32, 1.3);
  body.add(part(saddleGeo, leather, 0, 1.62, -0.05));
  const saddle = new THREE.Object3D();
  saddle.position.set(0, 1.68, -0.05);
  body.add(saddle);

  // legs: hip -> upper -> knee -> lower + hoof.  order: 0 FL, 1 FR, 2 HL, 3 HR
  const upGeo = new THREE.CylinderGeometry(0.1, 0.06, 0.62, 8); upGeo.translate(0, -0.3, 0);
  const lowGeo = new THREE.CylinderGeometry(0.052, 0.042, 0.52, 7); lowGeo.translate(0, -0.26, 0);
  const hoofGeo = new THREE.CylinderGeometry(0.055, 0.075, 0.1, 8); hoofGeo.translate(0, -0.55, 0);
  const legs = [];
  const hips = [[0.19, 1.22, 0.62], [-0.19, 1.22, 0.62], [0.2, 1.22, -0.76], [-0.2, 1.22, -0.76]];
  for (let i = 0; i < 4; i++) {
    const hip = new THREE.Group();
    hip.position.set(hips[i][0], hips[i][1], hips[i][2]);
    const knee = new THREE.Group();
    knee.position.y = -0.6;
    const hoof = part(hoofGeo, dark);
    knee.add(part(lowGeo, coat), hoof);
    hip.add(part(upGeo, coat), knee);
    body.add(hip);
    legs.push({ hip, knee, hoof, hind: i >= 2, down: true });
  }

  // footfall order within one stride (fraction of the cycle each hoof lands at), per gait family
  const WALK = [0.5, 0.0, 0.25, 0.75], TROT = [0.0, 0.5, 0.5, 0.0], GALLOP = [0.42, 0.55, 0.0, 0.14];
  const horse = {
    group, saddle, phase: 0, onFootfall: null,
    _rear: 0, _fall: 0, _t: 0,
    update(dt, a) {
      const speed = a.speed || 0;
      this._t += dt;
      const moving = speed > 0.3;
      const freq = moving ? lerp(1.15, 2.5, clamp01(speed / TOP)) : 0;      // strides per second
      const prev = this.phase;
      this.phase = (this.phase + freq * dt) % 1;
      const offs = speed < 2 ? WALK : speed < 5.5 ? TROT : GALLOP;
      const amp = moving ? lerp(0.28, 0.85, clamp01(speed / 16)) : 0;
      for (let i = 0; i < 4; i++) {
        const L = legs[i];
        const ph = (this.phase - offs[i] + 1) % 1;                          // 0 = hoof strikes the ground
        const c = Math.cos(ph * TAU), s = Math.sin(ph * TAU);
        // stance (first ~45% of the cycle) sweeps back, swing folds the knee and reaches forward
        const swing = c * amp * (L.hind ? 0.9 : 1);
        const fold = Math.max(0, -s) * amp * 1.5;
        L.hip.rotation.x = damp(L.hip.rotation.x, -swing + (L.hind ? 0.08 : 0) - fold * 0.25, 30, dt);
        L.knee.rotation.x = damp(L.knee.rotation.x, L.hind ? -fold * 0.9 : fold, 30, dt);
        const pp = (prev - offs[i] + 1) % 1;
        if (moving && ph < pp && this.onFootfall) {                          // wrapped past 0 -> strike
          L.hoof.getWorldPosition(_v);
          this.onFootfall(i, _v, clamp01(speed / 16));
        }
      }
      // body: bob twice per stride at a trot, a single rocking surge per stride at canter / gallop
      const gallop = smoothstep(4.5, 8, speed);
      const bob = moving ? Math.sin(this.phase * TAU * lerp(2, 1, gallop)) * lerp(0.025, 0.07, gallop) : Math.sin(this._t * 1.3) * 0.006;
      this._rear = damp(this._rear, clamp01(a.rear || 0), 9, dt);
      this._fall = damp(this._fall, a.dead ? 1 : 0, 2.4, dt);
      // fallen: rolled onto the flank, resting on the barrel (shifted so it drops in place)
      body.position.y = bob * (1 - this._fall) + this._fall * 0.08;
      body.position.x = this._fall * 0.75;
      body.position.z = -this._rear * 0.35;
      body.rotation.x = (moving ? Math.cos(this.phase * TAU) * 0.05 * gallop : 0) - this._rear * 0.75;
      body.rotation.z = this._fall * 1.35;
      neck.rotation.x = 0.7 + gallop * 0.28 + Math.sin(this.phase * TAU + 0.6) * 0.07 * (moving ? 1 : 0)
        + Math.sin(this._t * 0.7) * 0.03 - this._rear * 0.3 + this._fall * 0.5;
      neck.rotation.z = -(a.turn || 0) * 0.18;
      tail.rotation.x = -0.3 - clamp01(speed / 14) * 0.75 + Math.sin(this._t * 2.1) * 0.06;
      tail.rotation.z = Math.sin(this._t * 1.7) * 0.12 + (a.turn || 0) * 0.3;
    },
    dispose() {
      group.removeFromParent();
      group.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
      coat.dispose(); dark.dispose(); leather.dispose();
    },
  };
  return horse;
}

/** Gaunt knight in rusty plate with Mambrino's brass basin and a 3.6 m lance. Interface of factories.knight. */
function buildStandInKnight() {
  const steel = new THREE.MeshStandardMaterial({ color: 0x8d9095, roughness: 0.48, metalness: 0.85 });
  const brass = new THREE.MeshStandardMaterial({ color: 0xb08d3c, roughness: 0.38, metalness: 0.9 });
  const cloth = new THREE.MeshStandardMaterial({ color: 0x3b2f2a, roughness: 0.9, metalness: 0 });
  const skin = new THREE.MeshStandardMaterial({ color: 0xb98b6c, roughness: 0.75, metalness: 0 });
  const wood = new THREE.MeshStandardMaterial({ color: 0x6b4a2a, roughness: 0.7, metalness: 0 });
  const paint = new THREE.MeshStandardMaterial({ color: 0x6e1f1a, roughness: 0.6, metalness: 0.2 });
  const group = new THREE.Group();
  const torso = new THREE.Group();
  group.add(torso);

  torso.add(part(lathe([0, 0, 0.2, 0, 0.23, 0.14, 0.18, 0.32, 0.25, 0.54, 0.2, 0.66, 0.08, 0.71, 0, 0.71], 12), steel));
  torso.add(part(new THREE.SphereGeometry(0.115, 10, 8), skin, 0, 0.85, 0.01));
  const beard = part(new THREE.ConeGeometry(0.06, 0.2, 6), new THREE.MeshStandardMaterial({ color: 0xb9b3a8, roughness: 0.95 }), 0, 0.74, 0.1);
  beard.rotation.x = Math.PI - 0.25;
  torso.add(beard);
  torso.add(part(lathe([0, 0.15, 0.09, 0.13, 0.14, 0.07, 0.15, 0, 0.27, -0.03, 0.28, -0.015], 16), brass, 0, 0.9, 0));
  // pauldrons + arms
  const pauldron = new THREE.SphereGeometry(0.1, 8, 6);
  torso.add(part(pauldron, steel, 0.27, 0.6, 0), part(pauldron, steel, -0.27, 0.6, 0));
  const armGeo = new THREE.CylinderGeometry(0.055, 0.045, 0.42, 7);
  const armR = part(armGeo, steel, -0.33, 0.43, 0.1); armR.rotation.set(-0.55, 0, -0.25);
  const armL = part(armGeo, steel, 0.33, 0.43, 0.1); armL.rotation.set(-0.55, 0, 0.25);
  torso.add(armR, armL);
  // legs hang down the horse's flanks
  const legGeo = new THREE.CylinderGeometry(0.085, 0.06, 0.82, 8);
  legGeo.translate(0, -0.38, 0);
  const legL = part(legGeo, cloth, 0.27, 0.06, 0.05); legL.rotation.set(-0.3, 0, 0.22);
  const legR = part(legGeo, cloth, -0.27, 0.06, 0.05); legR.rotation.set(-0.3, 0, -0.22);
  group.add(legL, legR);

  // shield on the left arm (+X): heater-ish oval, swings to the front when raised
  const shield = new THREE.Group();
  const shieldGeo = new THREE.SphereGeometry(0.34, 14, 8, 0, TAU, 0, 0.6);
  shieldGeo.rotateX(Math.PI / 2);          // dome bulging toward +Z
  shieldGeo.scale(0.85, 1.15, 0.6);
  shieldGeo.translate(0, 0, -0.17);
  shield.add(part(shieldGeo, paint), part(new THREE.SphereGeometry(0.05, 8, 6), brass, 0, 0, 0.04));
  torso.add(shield);

  // lance: pivot at the right hand; geometry along +Z, grip 0.8 m from the butt
  const pivot = new THREE.Group();
  torso.add(pivot);
  const shaftGeo = new THREE.CylinderGeometry(0.014, 0.034, 3.5, 8);
  shaftGeo.rotateX(Math.PI / 2);
  shaftGeo.translate(0, 0, 0.95);
  const shaft = part(shaftGeo, wood);
  const headGeo = new THREE.ConeGeometry(0.03, 0.24, 6);
  headGeo.rotateX(Math.PI / 2);
  const point = part(headGeo, steel, 0, 0, 2.78);
  const vampGeo = new THREE.ConeGeometry(0.1, 0.2, 12, 1, true);
  vampGeo.rotateX(Math.PI / 2);
  const vamplate = part(vampGeo, steel, 0, 0, 0.32);
  const stubGeo = new THREE.CylinderGeometry(0.026, 0.034, 1.3, 8);
  stubGeo.rotateX(Math.PI / 2);
  stubGeo.translate(0, 0, -0.15);
  const stub = part(stubGeo, wood);
  stub.visible = false;
  const lanceTip = new THREE.Object3D(); lanceTip.position.set(0, 0, 2.9);
  const lanceBase = new THREE.Object3D();
  pivot.add(shaft, point, vamplate, stub, lanceTip, lanceBase);

  const knight = {
    group, lanceTip, lanceBase, _slump: 0, _t: 0,
    update(dt, a) {
      this._t += dt;
      const couch = clamp01(a.couch || 0), sh = clamp01(a.shield || 0), rec = clamp01(a.recoil || 0);
      const sp = clamp01((a.speed || 0) / 16);
      this._slump = damp(this._slump, a.dead ? 1 : 0, 2.2, dt);
      // crouch into the charge, thrown back by recoil, slumped over the neck when dead
      const lean = sp * 0.16 + couch * 0.14 - rec * 0.42 + this._slump * 0.95 + Math.sin(this._t * 1.1) * 0.012;
      torso.rotation.x = lean;
      torso.rotation.z = -(a.turn || 0) * 0.14 + this._slump * 0.25;
      torso.rotation.y = couch * 0.1 - sh * 0.12;
      // lance: upright (resting on the stirrup) -> levelled, angled slightly across the horse's neck
      // (the couched angle cancels the torso's forward lean so the point stays level at chest height)
      pivot.position.set(-0.36 + couch * 0.06, 0.3 - couch * 0.04, 0.16 - rec * 0.3);
      pivot.rotation.x = lerp(-1.32, 0.05 - lean, couch) + rec * 0.1 - this._slump * 0.5;
      pivot.rotation.y = couch * 0.1;
      pivot.rotation.z = (1 - couch) * 0.1;
      const intact = a.lanceIntact !== false;
      shaft.visible = point.visible = intact;
      stub.visible = !intact;
      // shield: carried at the flank, raised across the chest
      shield.position.set(lerp(0.4, 0.2, sh), lerp(0.36, 0.52, sh), lerp(0.02, 0.36, sh));
      shield.rotation.y = lerp(1.35, 0.25, sh);
      shield.rotation.x = -sh * 0.15;
    },
    dispose() {
      group.removeFromParent();
      group.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
      steel.dispose(); brass.dispose(); cloth.dispose(); skin.dispose(); wood.dispose(); paint.dispose();
    },
  };
  return knight;
}

// =========================================================================== build / rebuild
function onFootfall(hoof, worldPos, strength) {
  const game = S.game, p = game.player;
  if (!worldPos) return;
  _footPos.copy(worldPos);
  _footEvt.strength = strength != null ? clamp01(strength) : clamp01(p.speed / 16);
  _footEvt.hoof = hoof | 0;
  game.events.emit('footfall', _footEvt);
  if (p.speed > 1.5) {
    _back.set(-Math.sin(p.yaw), 0.5, -Math.cos(p.yaw));
    _hoofFx.count = p.speed > 15 ? 4 : p.speed > 9 ? 3 : p.speed > 4 ? 2 : 1;
    _hoofFx.speed = 1 + p.speed * 0.15;
    game.fx.burst('hoof', _footPos, _hoofFx);
  }
}

function build(game) {
  if (S.knight) { try { S.knight.dispose && S.knight.dispose(); } catch (e) { /* stale model */ } }
  if (S.horse) { try { S.horse.dispose && S.horse.dispose(); } catch (e) { /* stale model */ } }
  if (!S.root) {
    S.root = new THREE.Group();
    S.root.name = 'player';
    S.root.rotation.order = 'YXZ';          // yaw, then pitch to the slope, then roll / lean
    game.scene.add(S.root);
  }
  S.root.clear();
  let horse = null, knight = null;
  S.standIn = false;
  try { horse = game.factories.horse ? game.factories.horse({ kind: 'rocinante' }) : null; } catch (err) { console.warn('[player] horse factory failed, using stand-in', err); }
  if (!horse || !horse.group || !horse.update) { horse = buildStandInHorse(); S.standIn = true; }
  try { knight = game.factories.knight ? game.factories.knight({ kind: 'quixote' }) : null; } catch (err) { console.warn('[player] knight factory failed, using stand-in', err); }
  if (!knight || !knight.group || !knight.update) { knight = buildStandInKnight(); S.standIn = true; }
  (horse.saddle || horse.group).add(knight.group);
  S.root.add(horse.group);
  horse.onFootfall = onFootfall;
  S.horse = horse; S.knight = knight;
  game.player.object = S.root;
  snap(game);
}

/** Hard-sync visuals and controller state to game.player (after a reset). */
function snap(game) {
  const p = game.player;
  S.steer = 0; S.recoil = 0; S.rear = 0; S.dead = false; S.deathT = 0;
  S.winded = false; S.spurIdle = 0; S.prevSpur = false; S.bumpCd = 0;
  S.pitch = 0; S.roll = 0;
  p.vel.set(0, 0, 0); p.turn = 0; p.gait = 'idle'; kbPending = false;
  p.pos.y = game.world.heightAt(p.pos.x, p.pos.z);
  placeRoot(p);
  // let the models settle into their rest pose instantly, then refresh the lance points
  // (the factory models clamp dt and smooth their inputs, so one big step leaves a fallen horse / slumped
  //  knight still lying down at the start of a retry: step them ~2 s with footfalls muted)
  driveModels(0, game);
  const ff = S.horse.onFootfall; S.horse.onFootfall = null;
  for (let i = 0; i < 40; i++) driveModels(0.05, game);
  S.horse.onFootfall = ff;
  readLance(game);
  p.lance.prevTip.copy(p.lance.tip);
}

function placeRoot(p) {
  S.root.position.copy(p.pos);
  S.root.rotation.set(S.pitch, p.yaw, S.roll);
}

function driveModels(dt, game) {
  const p = game.player;
  _hArgs.speed = p.speed; _hArgs.turn = p.turn; _hArgs.rear = S.rear; _hArgs.dead = S.dead;
  _kArgs.couch = p.lance.couch; _kArgs.shield = p.shield; _kArgs.speed = p.speed; _kArgs.turn = p.turn;
  _kArgs.recoil = clamp01(Math.max(S.recoil, p.stagger * 0.6)); _kArgs.lanceIntact = p.lance.intact; _kArgs.dead = S.dead;
  try { S.horse.update(dt, _hArgs); } catch (err) { warnOnce('horse', err); }
  try { S.knight.update(dt, _kArgs); } catch (err) { warnOnce('knight', err); }
  p.gaitPhase = S.horse.phase || 0;
}
const _warned = {};
function warnOnce(what, err) {
  if (_warned[what]) return;
  _warned[what] = true;
  console.warn(`[player] ${what} model update failed`, err);
}

function readLance(game) {
  const p = game.player, L = p.lance, k = S.knight;
  S.root.updateMatrixWorld(true);
  if (k && k.lanceTip && k.lanceBase) {
    k.lanceTip.getWorldPosition(L.tip);
    k.lanceBase.getWorldPosition(L.base);
  } else {
    // analytic fallback: levelled ahead when couched, raised when carried
    const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw), c = L.couch;
    L.base.set(p.pos.x + fx * 0.4, p.pos.y + 1.5, p.pos.z + fz * 0.4);
    L.tip.set(p.pos.x + fx * lerp(1.0, 3.4, c), p.pos.y + lerp(4.6, 1.7, c), p.pos.z + fz * lerp(1.0, 3.4, c));
  }
}

// =========================================================================== simulation
function ride(dt, game) {
  const p = game.player, inp = game.input, world = game.world;
  const control = game.state === 'playing' && p.alive && !S.dead;
  const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);

  // ground slope along the heading (positive = uphill) and across it (positive = left side higher)
  world.normalAt(p.pos.x, p.pos.z, _n);
  const ny = Math.max(0.2, _n.y);
  const slopeF = -(_n.x * fx + _n.z * fz) / ny;
  const slopeL = -(_n.x * fz - _n.z * fx) / ny;

  // ---- stamina / sprint
  const wantSpur = control && inp.spur && inp.pace > -0.5;
  if (S.winded && p.stamina > 0.3) S.winded = false;
  const sprinting = wantSpur && !S.winded && p.stamina > 0;
  if (sprinting) {
    p.stamina = Math.max(0, p.stamina - 0.22 * dt);
    S.spurIdle = 0;
    if (p.stamina <= 0) {
      S.winded = true;
      game.hud.toast('Rocinante is winded', 2.2);
    }
  } else {
    S.spurIdle += dt;
    if (S.spurIdle > 0.8) p.stamina = Math.min(1, p.stamina + 0.14 * dt);
  }
  if (wantSpur && !S.prevSpur && !S.winded) {
    game.audio.play('spur');
    _back.set(-fx, 0.6, -fz);
    game.fx.burst('dust', p.pos, _spurFx);
  }
  S.prevSpur = wantSpur;

  // ---- speed
  let target = 0;
  if (control) {
    const pace = clamp(inp.pace || 0, -1, 1);
    target = pace < 0 ? p.cruiseSpeed * (1 + pace) : p.cruiseSpeed + pace * (p.maxSpeed - p.cruiseSpeed);
    if (sprinting) target = p.sprintSpeed;
    target *= 1 - 0.15 * p.shield;
  }
  if (p.speed < target) {
    // strong launch off the hocks, tapering toward top speed
    const k = clamp01(p.speed / TOP);
    p.speed = Math.min(target, p.speed + 4.5 * lerp(1.5, 0.5, k) * (sprinting ? 1.25 : 1) * dt);
  } else {
    const brake = control ? (inp.pace < -0.3 ? 7 : 3.2) : S.dead ? 9 : 6;
    p.speed = Math.max(target, p.speed - brake * dt);
  }
  if (p.speed > 0.5) p.speed = Math.max(0, p.speed - slopeF * GRAVITY_ON_SLOPE * dt);
  p.speed = clamp(p.speed, 0, p.sprintSpeed * 1.15);

  // ---- steering: smoothed so the horse arcs; slower to turn at speed and with the lance couched
  S.steer = damp(S.steer, control ? clamp(inp.steer || 0, -1, 1) : 0, 6, dt);
  let rate = lerp(2.3, 0.7, clamp01(p.speed / TOP));
  if (p.lance.couch > 0.5) rate *= 0.72;
  const canTurn = clamp01(p.speed / 1.5 + 0.35);            // a standing horse pivots slowly
  p.yaw -= S.steer * rate * canTurn * dt;
  // ---- lance aim assist: with the lance couched the charge is gently drawn onto the nearest weak point
  // ahead (within 30 m and ~30 degrees), so a thumb on a phone lands solid hits without pixel steering.
  if (control && p.lance.couch > 0.6 && p.speed > 4) {
    const ens = game.enemies;
    let best = 1e9, bestD = 0;
    for (let i = 0; i < ens.length; i++) {
      const e = ens[i];
      if (!e || !e.alive || !e.weakPoints) continue;
      for (let j = 0; j < e.weakPoints.length; j++) {
        const w = e.weakPoints[j];
        if (!w || w.active !== true || w.trample || !w.pos) continue;
        const wx = w.pos.x - p.pos.x, wz = w.pos.z - p.pos.z;
        const dist = Math.sqrt(wx * wx + wz * wz);
        if (dist > 30 || dist < 2.5) continue;
        let dy = Math.atan2(wx, wz) - p.yaw;
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        const ady = dy < 0 ? -dy : dy;
        if (ady > (dist < 14 ? 0.85 : 0.55)) continue;        // wider cone up close, where thumbs over-steer
        const score = ady * 30 + dist - (w.mult || 1) * 4;
        if (score < best) { best = score; bestD = dy; }
      }
    }
    if (best < 1e9) p.yaw += bestD * (1 - Math.exp(-2.6 * dt));
  }
  p.turn = damp(p.turn, S.steer * clamp01(0.35 + p.speed / 12), 5, dt);

  // ---- knockback from a hurt since the last step: ours only if nobody else (combat) already threw us
  if (kbPending) {
    kbPending = false;
    if (!(Math.hypot(p.vel.x, p.vel.z) >= 1)) { p.vel.x = kbNx * kbK; p.vel.z = kbNz * kbK; }
    const kl = Math.hypot(p.vel.x, p.vel.z);
    if (kl > kbCap) { const s = kbCap / kl; p.vel.x *= s; p.vel.z *= s; }
  }

  // ---- integrate
  p.pos.x += (Math.sin(p.yaw) * p.speed + p.vel.x) * dt;
  p.pos.z += (Math.cos(p.yaw) * p.speed + p.vel.z) * dt;
  const decay = Math.exp(-4.5 * dt);
  p.vel.x *= decay; p.vel.z *= decay; p.vel.y = 0;
  if (!(p.vel.x * p.vel.x + p.vel.z * p.vel.z > 0.09)) { p.vel.x = 0; p.vel.z = 0; }   // dead within ~0.8 s (also clears NaN)

  collide(dt, game);

  const h = world.heightAt(p.pos.x, p.pos.z);
  p.pos.y = Math.abs(h - p.pos.y) > 3 ? h : damp(p.pos.y, h, 22, dt);

  // ---- attitude: follow the ground, lean into the turn
  const lean = p.turn * clamp01(p.speed / 14) * (S.standIn ? 0.22 : 0.1);
  S.pitch = damp(S.pitch, -Math.atan(clamp(slopeF, -0.7, 0.7)), 5, dt);
  S.roll = damp(S.roll, Math.atan(clamp(slopeL, -0.5, 0.5)) * 0.6 + lean, 5, dt);

  // ---- lance / shield
  const L = p.lance;
  const want = control && inp.lance && L.intact ? 1 : 0;
  L.couch = damp(L.couch, want, want ? 13 : 8, dt);        // ~0.18 s down, ~0.3 s up
  L.couched = L.couch > 0.8 && L.intact;
  p.shield = damp(p.shield, control && inp.shield ? 1 : 0, 12, dt);

  // ---- reactions decay
  S.recoil = Math.max(0, S.recoil - dt * 2.2);
  S.rear = Math.max(0, S.rear - dt * 1.8);
  if (S.bumpCd > 0) S.bumpCd -= dt;

  const s = p.speed;
  p.gait = GAITS[s < 0.3 ? 0 : s < 2 ? 1 : s < 5.5 ? 2 : s < 10 ? 3 : 4];
}

// deferred knockback request written by the 'player:hurt' listener, consumed by the next update()
let kbPending = false, kbNx = 0, kbNz = 0, kbK = 0, kbCap = 9;

/** Push the horse out of enemy bodies and scenery circles; bleed speed by how square the impact is. */
function collide(dt, game) {
  const p = game.player;
  const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
  const enemies = game.enemies;
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    if (!e || !e.alive || !(e.radius > 0) || !e.pos || e.trampleable) continue;
    const dx = p.pos.x - e.pos.x, dz = p.pos.z - e.pos.z;
    const min = e.radius + p.radius;
    const d2 = dx * dx + dz * dz;
    if (d2 >= min * min) continue;
    const d = Math.sqrt(d2) || 0.001;
    const nx = dx / d, nz = dz / d;
    p.pos.x = e.pos.x + nx * min; p.pos.z = e.pos.z + nz * min;
    const into = -(fx * nx + fz * nz);                      // 1 = dead-on
    if (into > 0) {
      // Rocinante shies round the obstacle instead of sticking to it: swing the heading toward the
      // tangent that best matches where we were already going, so a charge at an ankle becomes a pass.
      let tx = -nz, tz = nx;
      if (fx * tx + fz * tz < 0) { tx = nz; tz = -nx; }
      let dy = Math.atan2(tx, tz) - p.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      p.yaw += dy * (1 - Math.exp(-(3 + 5 * into) * dt));
    }
    if (into > 0.5 && p.speed > 4 && S.bumpCd <= 0) {
      p.speed *= 0.8;                                       // a head-on bump costs a fifth of the speed
      p.vel.x += nx * 1.5; p.vel.z += nz * 1.5;
      S.recoil = Math.max(S.recoil, 0.35);
      S.bumpCd = 0.8;
      game.fx.shake(0.18, 0.2);
    } else if (into > 0 && p.speed > 7) {
      p.speed = Math.max(7, p.speed - p.speed * into * Math.min(1, 1.2 * dt));
    }
  }
  const obs = game.world.obstacles;
  if (!obs) return;
  for (let i = 0; i < obs.length; i++) {
    const o = obs[i];
    if (!o || !(o.r > 0)) continue;
    const dx = p.pos.x - o.x, dz = p.pos.z - o.z;
    const min = o.r + p.radius * 0.7;
    const d2 = dx * dx + dz * dz;
    if (d2 >= min * min) continue;
    const d = Math.sqrt(d2) || 0.001;
    const nx = dx / d, nz = dz / d;
    p.pos.x = o.x + nx * min; p.pos.z = o.z + nz * min;     // slide along the surface
    const into = Math.max(0, -(fx * nx + fz * nz));
    p.speed = Math.max(Math.min(p.speed, 5.5), p.speed - p.speed * into * Math.min(1, 6 * dt));   // glance off scenery at a trot, never stall dead
  }
}

// =========================================================================== events
function bind(game) {
  const p = game.player, ev = game.events;
  ev.on('run:start', () => snap(game));
  ev.on('state', (e) => {
    if (e && e.to === 'title') {
      p.pos.set(0, 0, 0); p.yaw = 0; p.speed = 0;
      p.lance.couch = 0; p.lance.couched = false; p.shield = 0;
      snap(game);
    }
  });
  ev.on('player:hurt', (e) => {
    const blocked = !!(e && e.blocked);
    const from = e && e.from;
    let nx = -Math.sin(p.yaw), nz = -Math.cos(p.yaw);       // default: thrown straight back
    if (from) {
      const dx = p.pos.x - from.x, dz = p.pos.z - from.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.01) { nx = dx / d; nz = dz / d; }
    }
    // Knockback is resolved in the next update(), not here: combat.js adds its own hazard.knock to
    // p.vel right AFTER this synchronous event returns, so adding ours now would double the throw.
    kbPending = true;
    kbNx = nx; kbNz = nz;
    kbK = blocked ? 2.2 : lerp(4, 7, clamp01(((e && e.amount) || 0) / 40));
    kbCap = blocked ? 5 : 9;
    S.recoil = blocked ? 0.45 : 1;
    S.rear = Math.max(S.rear, blocked ? 0.25 : 0.7);
    if (!blocked) p.speed *= 0.7;
  });
  ev.on('lance:hit', (e) => {
    const dmg = clamp01(((e && e.damage) || 0) / 100);
    S.recoil = Math.max(S.recoil, 0.3 + dmg * 0.7);
    p.speed *= 1 - 0.35 * dmg * (e && e.killed ? 0.5 : 1);  // momentum goes into the target
  });
  ev.on('lance:shatter', () => { S.recoil = 1; S.rear = Math.max(S.rear, 0.3); });
  ev.on('player:death', () => { S.dead = true; S.rear = 1; });
}

// =========================================================================== module
export default {
  name: 'player',

  init(game) {
    S.game = game;
    build(game);
    bind(game);
    game.debug.rebuildPlayer = () => build(game);
    game.debug.playerInfo = () => {
      const p = game.player;
      return {
        standIn: S.standIn, state: game.state, gait: p.gait, speed: +p.speed.toFixed(2),
        pos: p.pos.toArray().map((v) => +v.toFixed(2)), yaw: +p.yaw.toFixed(3), turn: +p.turn.toFixed(2),
        stamina: +p.stamina.toFixed(2), winded: S.winded, shield: +p.shield.toFixed(2),
        couch: +p.lance.couch.toFixed(2), couched: p.lance.couched,
        tip: p.lance.tip.toArray().map((v) => +v.toFixed(2)), base: p.lance.base.toArray().map((v) => +v.toFixed(2)),
        recoil: +S.recoil.toFixed(2), dead: S.dead,
      };
    };
  },

  update(dt, game) {
    if (!S.root || !S.horse) return;
    const p = game.player;
    if (game.state === 'title' || game.state === 'loading') {
      // standing idle: only ambient animation runs
      p.speed = 0; p.turn = 0; p.gait = 'idle';
      p.lance.couch = damp(p.lance.couch, 0, 8, dt);
    } else {
      ride(dt, game);
    }
    placeRoot(p);
    driveModels(dt, game);
    p.lance.prevTip.copy(p.lance.tip);
    readLance(game);
  },
};
