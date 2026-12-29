// INPUT — touch (floating joystick + medallion buttons), keyboard and gamepad.
// Writes game.input every frame. Builds its own DOM inside #ui; nothing here touches the 3D scene.
//
//   Touch     left half: floating stick (x = steer, y = pace) · right thumb arc: LANCE / SPUR / SHIELD · pause top-right
//   Keyboard  A/D or arrows steer · W/S or arrows pace · Space lance · Shift spur · F/K shield · Esc/P pause
//   Gamepad   left stick / d-pad · A lance · RT or B spur · LB or X shield · Start pause
//   Lefty     localStorage 'dq.lefty' = '1' mirrors the layout; game.debug.setLefty(bool) switches at runtime.
import { clamp, damp } from './util.js';

const STICK_R = 56;          // joystick travel radius in layout units (1 unit = 1 px on a 390 px wide phone)
const TOP_EXCLUDE = 0.22;    // the stick never spawns in the top band (HUD lives there)

const ICONS = {
  lance: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M5.5 42.5l5-5" stroke-width="3.4"/>'
    + '<path d="M9 34l5 5 6.5-2.2-9.3-9.3z" fill="currentColor" stroke="none"/><path d="M15.5 32.5L41 7" stroke-width="2.3"/>'
    + '<path d="M43 5l-7.6 2.4 5.2 5.2z" fill="currentColor" stroke="none"/>'
    + '<path d="M31.5 16.5c3.6 2.2 7.2 2.6 11 1.2-2.6 2-4 4.3-4.6 7.4z" fill="currentColor" stroke="none" opacity=".5"/></svg>',
  spur: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M13 41V24a11 11 0 0 1 22 0v17h-6.5V24a4.5 4.5 0 0 0-9 0v17z" '
    + 'fill="currentColor" fill-opacity=".22" stroke-width="2"/><g fill="currentColor" stroke="none">'
    + '<circle cx="16.2" cy="36" r="1.1"/><circle cx="16.2" cy="29.5" r="1.1"/><circle cx="18.4" cy="19.8" r="1.1"/>'
    + '<circle cx="31.8" cy="36" r="1.1"/><circle cx="31.8" cy="29.5" r="1.1"/><circle cx="29.6" cy="19.8" r="1.1"/></g></svg>',
  shield: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M10 8h28v13c0 10.5-6.5 16.5-14 21-7.5-4.5-14-10.5-14-21z" '
    + 'fill="currentColor" fill-opacity=".2" stroke-width="2.2"/><path d="M24 8.5v33M10.5 20h27" stroke-width="1.6" opacity=".75"/></svg>',
  pause: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M17.5 13v22M30.5 13v22" stroke-width="5"/></svg>',
};

const CSS = `
#dq-input{position:absolute;inset:0;pointer-events:none;z-index:2;opacity:0;transition:opacity .35s ease;
  --u:1px;font-family:var(--font-display,serif);color:var(--gold,#e9c77b);-webkit-user-select:none;user-select:none}
/* above the HUD layer (z 20) only while playing, so letterbox bars never cover the controls; menus exist only in other states */
#dq-input.on{opacity:1;z-index:21}
#dq-input *{box-sizing:border-box;touch-action:none;-webkit-tap-highlight-color:transparent}
#dq-input svg{display:block;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
.dqi-zone{position:absolute;left:0;top:${TOP_EXCLUDE * 100}%;bottom:0;width:50%}
.lefty .dqi-zone{left:50%}
#dq-input.on .dqi-zone,#dq-input.on .dqi-btn,#dq-input.on .dqi-pause{pointer-events:auto}

/* resting hint: where the left thumb belongs */
.dqi-hint{position:absolute;left:calc(var(--sal,0px) + var(--u)*30);bottom:calc(var(--sab,0px) + var(--u)*30);
  width:calc(var(--u)*108);height:calc(var(--u)*108);border-radius:50%;border:1px solid rgba(233,199,123,.3);
  box-shadow:inset 0 0 calc(var(--u)*22) rgba(233,199,123,.07);opacity:.75;transition:opacity .25s ease}
.dqi-hint::before{content:'';position:absolute;inset:34%;border-radius:50%;border:1px solid rgba(233,199,123,.26);
  background:radial-gradient(circle,rgba(233,199,123,.14),rgba(233,199,123,0) 70%)}
.lefty .dqi-hint{left:auto;right:calc(var(--sar,0px) + var(--u)*30)}
.stick-on .dqi-hint{opacity:0}

/* floating stick: zero-size anchors moved with transforms only (no layout while dragging) */
.dqi-stick,.dqi-knob{position:absolute;left:0;top:0;width:0;height:0;will-change:transform}
.dqi-stick{opacity:0;transition:opacity .16s ease}
.stick-on .dqi-stick{opacity:1}
.dqi-ring{position:absolute;left:calc(var(--u)*-62);top:calc(var(--u)*-62);width:calc(var(--u)*124);height:calc(var(--u)*124);
  border-radius:50%;border:1.5px solid rgba(233,199,123,.62);
  background:radial-gradient(circle,rgba(11,9,6,0) 52%,rgba(11,9,6,.3) 100%);
  box-shadow:0 0 calc(var(--u)*16) rgba(0,0,0,.35),inset 0 0 calc(var(--u)*14) rgba(233,199,123,.12)}
.dqi-ring::before{content:'';position:absolute;inset:calc(var(--u)*7);border-radius:50%;border:1px dashed rgba(233,199,123,.22)}
.dqi-nub{position:absolute;left:calc(var(--u)*-23);top:calc(var(--u)*-23);width:calc(var(--u)*46);height:calc(var(--u)*46);
  border-radius:50%;border:1px solid rgba(255,236,190,.85);
  background:radial-gradient(circle at 38% 32%,rgba(255,240,205,.8),rgba(201,160,84,.55) 46%,rgba(70,48,20,.6) 100%);
  box-shadow:0 calc(var(--u)*3) calc(var(--u)*10) rgba(0,0,0,.5),0 0 calc(var(--u)*14) rgba(233,199,123,.3)}

/* engraved medallions */
.dqi-btn,.dqi-pause{position:absolute;border-radius:50%;display:flex;flex-direction:column;align-items:center;justify-content:center;
  color:var(--gold,#e9c77b);border:1.5px solid rgba(233,199,123,.72);
  background:radial-gradient(circle at 36% 28%,rgba(96,72,38,.62),rgba(30,21,11,.6) 58%,rgba(11,9,6,.7) 100%);
  box-shadow:0 calc(var(--u)*4) calc(var(--u)*14) rgba(0,0,0,.5),inset 0 0 0 calc(var(--u)*3) rgba(11,9,6,.5),
    inset 0 0 0 calc(var(--u)*4) rgba(233,199,123,.28),inset 0 calc(var(--u)*-8) calc(var(--u)*14) rgba(0,0,0,.35);
  transition:transform .09s ease-out,box-shadow .14s ease,color .14s ease,border-color .14s ease,opacity .2s ease}
.dqi-btn{width:calc(var(--u)*var(--s));height:calc(var(--u)*var(--s));
  right:calc(var(--sar,0px) + var(--u)*var(--ox));bottom:calc(var(--sab,0px) + var(--u)*var(--oy))}
.lefty .dqi-btn{right:auto;left:calc(var(--sal,0px) + var(--u)*var(--ox))}
.dqi-btn svg{width:50%;height:50%;filter:drop-shadow(0 1px 1px rgba(0,0,0,.7))}
.dqi-btn b{font-weight:700;font-size:calc(var(--u)*8.5);letter-spacing:.2em;margin:calc(var(--u)*1) 0 0 .2em;opacity:.78;
  text-shadow:0 1px 1px rgba(0,0,0,.8);pointer-events:none}
.dqi-lance{--s:96;--ox:18;--oy:22}
.dqi-lance b{font-size:calc(var(--u)*10)}
.dqi-spur{--s:66;--ox:122;--oy:12}
.dqi-shield{--s:66;--ox:46;--oy:128}
.dqi-btn.down,.dqi-pause.down{transform:scale(.93);color:#fff3d2;border-color:#fff0c4;
  box-shadow:0 0 calc(var(--u)*26) rgba(255,205,120,.75),0 0 calc(var(--u)*6) rgba(255,236,190,.9),
    inset 0 0 calc(var(--u)*20) rgba(255,196,96,.5),inset 0 0 0 calc(var(--u)*4) rgba(255,236,190,.4)}
.dqi-lance.broken{opacity:.5;color:#b9a680;border-color:rgba(185,166,128,.5)}
/* stamina arc around the spur medallion */
.dqi-spur::after{content:'';position:absolute;inset:calc(var(--u)*-5);border-radius:50%;pointer-events:none;
  background:conic-gradient(from 180deg,rgba(255,226,160,.95) calc(var(--st,1)*360deg),rgba(233,199,123,.12) 0);
  -webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 2.5px),#000 calc(100% - 2px));
  mask:radial-gradient(farthest-side,transparent calc(100% - 2.5px),#000 calc(100% - 2px))}
.dqi-pause{top:calc(var(--sat,0px) + 10px);right:calc(var(--sar,0px) + 10px);width:44px;height:44px;opacity:.82}
.dqi-pause svg{width:56%;height:56%}
`;

// ---------------------------------------------------------------------------------------------- module state
let gameRef = null;
let root = null, stickEl = null, knobEl = null, lanceEl = null, spurEl = null;
let unit = 1;                 // px per layout unit
let layoutW = 0, layoutH = 0; // viewport size at the last real layout change
let shown = false;            // controls visible (state === 'playing')
let lefty = false;

// floating stick (touch)
const stick = { id: -1, bx: 0, by: 0, x: 0, y: 0, steer: 0, pace: 0, dirty: false };
// hold buttons: one tracked pointer each
const btn = {
  lance: { id: -1, el: null },
  spur: { id: -1, el: null },
  shield: { id: -1, el: null },
  pause: { id: -1, el: null },
};
const keys = { left: false, right: false, up: false, down: false, lance: false, spur: false, shield: false };
const pad = { steer: 0, pace: 0, lance: false, spur: false, shield: false, prevAny: false, prevStart: false };
let padCount = 0;
let kbSteer = 0, kbPace = 0;                    // smoothed keyboard axes (digital keys -> analogue feel)
let anyFlag = false, pauseFlag = false;          // one-frame latches, consumed in update()
let unlockDown = true, unlockUp = true;          // audio unlock still owed on the next gesture start / end
let lastStamina = -1, lastIntact = true;

/** Dead zone + power curve: fine control near the centre, full lock at the rim. */
function shape(v, dead, power) {
  const a = Math.abs(v);
  if (a <= dead) return 0;
  const t = Math.min(1, (a - dead) / (1 - dead));
  return (v < 0 ? -1 : 1) * Math.pow(t, power);
}

function unlockAudio() {
  try { gameRef.audio.unlock(); } catch (err) { /* audio is optional */ }
}

// ---------------------------------------------------------------------------------------------- touch: stick
function setStick(clientX, clientY) {
  const r = STICK_R * unit;
  let dx = clientX - stick.bx, dy = clientY - stick.by;
  const d = Math.hypot(dx, dy);
  if (d > r) {
    // the base trails the thumb so a drifting hand never runs out of travel
    const k = (d - r) / d;
    stick.bx += dx * k; stick.by += dy * k;
    dx -= dx * k; dy -= dy * k;
  }
  stick.x = dx; stick.y = dy;
  stick.steer = shape(dx / r, 0.1, 1.4);
  stick.pace = shape(-dy / r, 0.22, 1.2);        // wider dead band: pure steering must not change pace
  stick.dirty = true;
}

function releaseStick() {
  if (stick.id === -1) return;
  stick.id = -1; stick.x = stick.y = 0; stick.steer = stick.pace = 0;
  stick.dirty = true;
  root.classList.remove('stick-on');
}

function onZoneDown(e) {
  if (!shown || stick.id !== -1) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  stick.id = e.pointerId;
  stick.bx = e.clientX; stick.by = e.clientY;
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* synthetic or already released pointer */ }
  setStick(e.clientX, e.clientY);
  root.classList.add('stick-on');
  if (e.cancelable) e.preventDefault();
}
function onZoneMove(e) {
  if (e.pointerId !== stick.id) return;
  setStick(e.clientX, e.clientY);
  if (e.cancelable) e.preventDefault();
}
function onZoneUp(e) {
  if (e.pointerId === stick.id) releaseStick();
}

// ---------------------------------------------------------------------------------------------- touch: buttons
function releaseButton(b) {
  if (b.id === -1) return;
  b.id = -1;
  b.el.classList.remove('down');
}

function bindHold(b) {
  const el = b.el;
  el.addEventListener('pointerdown', (e) => {
    if (!shown || b.id !== -1) return;
    b.id = e.pointerId;
    try { el.setPointerCapture(e.pointerId); } catch (err) { /* synthetic or already released pointer */ }
    el.classList.add('down');
    if (e.cancelable) e.preventDefault();
  });
  const up = (e) => { if (e.pointerId === b.id) releaseButton(b); };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('lostpointercapture', up);
}

function bindPause(b) {
  const el = b.el;
  el.addEventListener('pointerdown', (e) => {
    if (!shown || b.id !== -1) return;
    b.id = e.pointerId;
    try { el.setPointerCapture(e.pointerId); } catch (err) { /* synthetic or already released pointer */ }
    el.classList.add('down');
    if (e.cancelable) e.preventDefault();
  });
  // fires on release so the lifting finger cannot land on the pause menu that appears underneath
  el.addEventListener('pointerup', (e) => {
    if (e.pointerId !== b.id) return;
    releaseButton(b);
    requestPause();
  });
  const cancel = (e) => { if (e.pointerId === b.id) releaseButton(b); };
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('lostpointercapture', cancel);
}

function requestPause() {
  const g = gameRef;
  if (g.state === 'playing') {
    pauseFlag = true;
    g.audio.play('ui');
    g.pause();
  }
}
function togglePause() {
  const g = gameRef;
  if (g.state === 'playing') requestPause();
  else if (g.state === 'paused') { g.audio.play('ui'); g.resume(); }
}

function releaseTouches() {
  releaseStick();
  releaseButton(btn.lance); releaseButton(btn.spur); releaseButton(btn.shield); releaseButton(btn.pause);
}
/** Window lost focus / tab hidden: nothing may stay held. */
function releaseAll() {
  releaseTouches();
  keys.left = keys.right = keys.up = keys.down = keys.lance = keys.spur = keys.shield = false;
  kbSteer = kbPace = 0;
  pad.prevAny = pad.prevStart = false;
}

// ---------------------------------------------------------------------------------------------- keyboard
function setKey(code, down) {
  switch (code) {
    case 'KeyA': case 'ArrowLeft': keys.left = down; return true;
    case 'KeyD': case 'ArrowRight': keys.right = down; return true;
    case 'KeyW': case 'ArrowUp': keys.up = down; return true;
    case 'KeyS': case 'ArrowDown': keys.down = down; return true;
    case 'Space': keys.lance = down; return true;
    case 'ShiftLeft': case 'ShiftRight': keys.spur = down; return true;
    case 'KeyF': case 'KeyK': keys.shield = down; return true;
    default: return false;
  }
}
function isTyping(e) {
  const t = e.target;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable === true);
}
function onKeyDown(e) {
  if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!e.repeat) {
    anyFlag = true;
    if (unlockDown) { unlockDown = false; unlockAudio(); }
    if (e.code === 'Escape' || e.code === 'KeyP') { togglePause(); e.preventDefault(); return; }
  }
  if (setKey(e.code, true)) e.preventDefault();       // stop Space / arrows from scrolling the page
}
function onKeyUp(e) {
  setKey(e.code, false);
}

// ---------------------------------------------------------------------------------------------- gamepad
function pressed(buttons, i) {
  const b = buttons[i];
  return !!b && (b.pressed || b.value > 0.4);
}
function pollPad() {
  pad.steer = pad.pace = 0; pad.lance = pad.spur = pad.shield = false;
  if (padCount <= 0 || !navigator.getGamepads) return;
  let pads = null;
  try { pads = navigator.getGamepads(); } catch (err) { return; }
  let gp = null;
  for (let i = 0; pads && i < pads.length; i++) { if (pads[i] && pads[i].connected) { gp = pads[i]; break; } }
  if (!gp) return;
  const b = gp.buttons;
  let sx = shape(gp.axes[0] || 0, 0.16, 1.5);
  let sy = shape(-(gp.axes[1] || 0), 0.24, 1.2);
  if (pressed(b, 14)) sx = -1; else if (pressed(b, 15)) sx = 1;     // d-pad
  if (pressed(b, 12)) sy = 1; else if (pressed(b, 13)) sy = -1;
  pad.steer = sx; pad.pace = sy;
  pad.lance = pressed(b, 0);
  pad.spur = pressed(b, 7) || pressed(b, 1);
  pad.shield = pressed(b, 4) || pressed(b, 2);
  const start = pressed(b, 9);
  const any = pad.lance || pad.spur || pad.shield || start;
  if (any && !pad.prevAny) anyFlag = true;
  if (start && !pad.prevStart) togglePause();
  pad.prevAny = any; pad.prevStart = start;
}

// ---------------------------------------------------------------------------------------------- DOM
function layout() {
  const w = window.innerWidth || 390, h = window.innerHeight || 844;
  unit = clamp(Math.min(w, h) / 390, 0.82, 1.5);
  root.style.setProperty('--u', unit.toFixed(3) + 'px');
  // 'resize' is also emitted for pixel-ratio-only changes (render.js adaptive resolution, quality tier):
  // the CSS geometry is unchanged then, and dropping a held stick / lance mid-charge would be a bug.
  if (w === layoutW && h === layoutH) return;
  layoutW = w; layoutH = h;
  // geometry changed under any finger that is down: start clean
  releaseTouches();
}

function setLefty(on) {
  lefty = !!on;
  if (root) { root.classList.toggle('lefty', lefty); releaseTouches(); }
  try { localStorage.setItem('dq.lefty', lefty ? '1' : '0'); } catch (err) { /* storage may be unavailable */ }
  return lefty;
}

function syncState() {
  const playing = gameRef.state === 'playing';
  if (playing === shown) return;
  shown = playing;
  root.classList.toggle('on', playing);
  if (!playing) releaseTouches();
}

function build(ui) {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  root = document.createElement('div');
  root.id = 'dq-input';
  root.innerHTML =
    '<div class="dqi-zone"></div><div class="dqi-hint"></div>'
    + '<div class="dqi-stick"><div class="dqi-ring"></div><div class="dqi-knob"><div class="dqi-nub"></div></div></div>'
    + `<div class="dqi-btn dqi-shield" role="button" aria-label="Shield">${ICONS.shield}<b>SHIELD</b></div>`
    + `<div class="dqi-btn dqi-spur" role="button" aria-label="Spur">${ICONS.spur}<b>SPUR</b></div>`
    + `<div class="dqi-btn dqi-lance" role="button" aria-label="Lance">${ICONS.lance}<b>LANCE</b></div>`
    + `<div class="dqi-pause" role="button" aria-label="Pause">${ICONS.pause}</div>`;
  ui.appendChild(root);

  const zone = root.querySelector('.dqi-zone');
  stickEl = root.querySelector('.dqi-stick');
  knobEl = root.querySelector('.dqi-knob');
  btn.lance.el = lanceEl = root.querySelector('.dqi-lance');
  btn.spur.el = spurEl = root.querySelector('.dqi-spur');
  btn.shield.el = root.querySelector('.dqi-shield');
  btn.pause.el = root.querySelector('.dqi-pause');

  zone.addEventListener('pointerdown', onZoneDown);
  zone.addEventListener('pointermove', onZoneMove);
  zone.addEventListener('pointerup', onZoneUp);
  zone.addEventListener('pointercancel', onZoneUp);
  zone.addEventListener('lostpointercapture', onZoneUp);
  bindHold(btn.lance); bindHold(btn.spur); bindHold(btn.shield);
  bindPause(btn.pause);
}

// ---------------------------------------------------------------------------------------------- module
export default {
  name: 'input',

  init(game) {
    gameRef = game;
    try { lefty = localStorage.getItem('dq.lefty') === '1'; } catch (err) { lefty = false; }

    let ui = document.getElementById('ui');
    if (!ui) { ui = document.body; console.warn('[input] #ui not found — attaching controls to <body>'); }
    build(ui);
    root.classList.toggle('lefty', lefty);
    layout();

    // any gesture, anywhere: title "tap to begin" + audio unlock (iOS only honours the gesture END, so arm both)
    window.addEventListener('pointerdown', () => {
      anyFlag = true;
      if (unlockDown) { unlockDown = false; unlockAudio(); }
    }, { capture: true, passive: true });
    const onGestureEnd = () => { if (unlockUp) { unlockUp = false; unlockAudio(); } };
    window.addEventListener('pointerup', onGestureEnd, { capture: true, passive: true });
    window.addEventListener('touchend', onGestureEnd, { capture: true, passive: true });

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseAll);
    window.addEventListener('pagehide', releaseAll);
    document.addEventListener('visibilitychange', () => {
      releaseAll();
      if (!document.hidden) unlockDown = unlockUp = true;     // iOS suspends audio in the background: unlock again
    });
    window.addEventListener('gamepadconnected', () => { padCount++; });
    window.addEventListener('gamepaddisconnected', () => { padCount = Math.max(0, padCount - 1); });

    game.events.on('resize', layout);
    game.events.on('state', syncState);
    game.events.on('run:start', () => { releaseTouches(); kbSteer = kbPace = 0; syncState(); });

    game.debug.setLefty = setLefty;
    syncState();
  },

  update(dt, game) {
    const rdt = game.rawDt > 0 ? game.rawDt : 1 / 60;
    syncState();
    pollPad();

    // keyboard: ramp toward the held direction, snap back faster on release
    const kx = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
    const ky = (keys.up ? 1 : 0) - (keys.down ? 1 : 0);
    kbSteer = damp(kbSteer, kx, kx === 0 ? 16 : 9, rdt);
    kbPace = damp(kbPace, ky, 12, rdt);
    if (kx === 0 && Math.abs(kbSteer) < 0.002) kbSteer = 0;
    if (ky === 0 && Math.abs(kbPace) < 0.002) kbPace = 0;

    const inp = game.input;
    inp.steer = clamp(stick.steer + kbSteer + pad.steer, -1, 1);
    inp.pace = clamp(stick.pace + kbPace + pad.pace, -1, 1);
    inp.lance = btn.lance.id !== -1 || keys.lance || pad.lance;
    inp.spur = btn.spur.id !== -1 || keys.spur || pad.spur;
    inp.shield = btn.shield.id !== -1 || keys.shield || pad.shield;
    inp.pause = pauseFlag;
    inp.any = anyFlag;
    pauseFlag = false; anyFlag = false;

    // DOM writes only when something actually changed
    if (stick.dirty) {
      stick.dirty = false;
      stickEl.style.transform = `translate3d(${stick.bx.toFixed(1)}px,${stick.by.toFixed(1)}px,0)`;
      knobEl.style.transform = `translate3d(${stick.x.toFixed(1)}px,${stick.y.toFixed(1)}px,0)`;
    }
    if (shown) {
      const p = game.player;
      const st = Math.round(clamp(p.stamina, 0, 1) * 48);
      if (st !== lastStamina) { lastStamina = st; spurEl.style.setProperty('--st', (st / 48).toFixed(3)); }
      const intact = p.lance.intact !== false;
      if (intact !== lastIntact) { lastIntact = intact; lanceEl.classList.toggle('broken', !intact); }
    }
  },
};
