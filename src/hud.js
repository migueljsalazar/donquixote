// HUD, menus and title screen — all DOM, living inside #ui.
// Visual language: an engraved 17th-century title page meeting a minimal modern game HUD.
// Rules of the house: animate only transform/opacity, touch the DOM only when a value changes,
// allocate nothing per frame except the short transform strings of things that are actually moving.
import * as THREE from './three.js';
import { clamp, clamp01 } from './util.js';

const CSS = `
/* z-index: menus must sit above input.js's touch controls so their buttons take the tap */
.dq{position:absolute;inset:0;z-index:20;pointer-events:none;font-family:var(--font-text);color:var(--parchment);overflow:hidden}
.dq *{box-sizing:border-box}
.dq-safe{position:absolute;top:var(--sat);right:var(--sar);bottom:var(--sab);left:var(--sal)}
.dq-fill{position:absolute;inset:0}
.dq-caps{font-family:var(--font-display);text-transform:uppercase;letter-spacing:.22em}
.dq-shadow{text-shadow:0 1px 2px rgba(0,0,0,.9),0 0 14px rgba(0,0,0,.65)}

/* ---------- play layer */
.dq-play{opacity:0;transition:opacity .5s ease}
.dq-play.on{opacity:1}
.dq-play.on.cine{opacity:0}
.dq-topgrad{position:absolute;left:0;right:0;top:0;height:120px;background:linear-gradient(rgba(11,9,6,.55),rgba(11,9,6,0))}
.dq-vitals{position:absolute;left:12px;top:10px;width:clamp(112px,30vw,190px)}
.dq-row{display:flex;align-items:center;height:16px;margin-bottom:3px}
.dq-row svg{width:13px;height:13px;flex:none;margin-right:6px;fill:none;stroke:var(--gold);stroke-width:1.6;filter:drop-shadow(0 1px 1px rgba(0,0,0,.8))}
.dq-bar{position:relative;flex:1;height:5px;background:rgba(11,9,6,.62);border:1px solid rgba(233,199,123,.55);overflow:hidden}
.dq-bar.thin{height:4px}
.dq-bar i{position:absolute;inset:0;transform-origin:0 50%;will-change:transform}
.dq-hp i{background:linear-gradient(#f3ddb0,#c9a35a)}
.dq-hp i.lag{background:#b3261e;transition:transform .7s ease .25s}
.dq-hp.low i.now{background:linear-gradient(#e5674f,#b3261e)}
.dq-st i{background:linear-gradient(#cfd6d2,#8f9c98)}
.dq-st.spent i{background:#8a6a4a}
.dq-lance{display:flex;align-items:center;margin-top:5px;font-size:9px;opacity:.92;white-space:nowrap}
.dq-lance svg{width:34px;height:10px;margin-right:6px;stroke:var(--gold);stroke-width:1.5;fill:none;filter:drop-shadow(0 1px 1px rgba(0,0,0,.8))}
.dq-lance .brk{display:none}
.dq-lance.broken{color:#ff9d8a;animation:dqPulse .8s ease-in-out infinite}
.dq-lance.broken svg{stroke:#ff9d8a}
.dq-lance.broken .brk{display:inline}.dq-lance.broken .okp{display:none}
.dq-sigil{position:absolute;left:12px;top:78px;width:30px;height:30px;opacity:.16;will-change:transform,opacity}
.dq-sigil svg{width:100%;height:100%;fill:none;stroke:var(--gold);stroke-width:1.4}
.dq-sigil .glow{position:absolute;inset:-8px;border-radius:50%;background:radial-gradient(rgba(255,96,40,.85),rgba(255,96,40,0) 68%);opacity:0}
.dq-sigil.lit .glow{animation:dqPulse 1.3s ease-in-out infinite}
.dq-sigil.lit svg{stroke:#ffb27a}
.dq-score{position:absolute;right:72px;top:9px;text-align:right;white-space:nowrap}
.dq-score b{font-family:var(--font-display);font-weight:700;font-size:20px;letter-spacing:.08em;color:var(--parchment)}
.dq-score .lab{display:block;font-size:8px;opacity:.7;color:var(--gold)}
.dq-combo{display:inline-block;margin-right:10px;transform-origin:100% 50%;font-family:var(--font-display);font-weight:700;font-size:13px;color:var(--gold);opacity:0;transition:opacity .25s}
.dq-combo.on{opacity:1}
.dq-combo.pop{animation:dqPop .35s ease-out}
.dq-mid{position:absolute;left:50%;top:8px;width:min(44vw,420px);margin-left:calc(min(44vw,420px) / -2);text-align:center}
.dq-obj{font-size:14px;font-style:italic;line-height:1.2;opacity:0;transition:opacity .4s}
.dq-obj.on{opacity:1}
.dq-obj:before{content:'';display:inline-block;width:6px;height:6px;margin:0 8px 2px 0;background:var(--gold);transform:rotate(45deg)}
.dq-boss{margin-top:6px;opacity:0;transition:opacity .5s}
.dq-boss.on{opacity:1}
.dq-boss .nm{font-size:11px;font-weight:700;color:var(--gold);letter-spacing:.34em;margin-right:-.34em}
.dq-bossbar{position:relative;height:6px;margin:4px 9px 0;background:rgba(11,9,6,.7);border:1px solid rgba(233,199,123,.7)}
.dq-bossbar i{position:absolute;inset:0;transform-origin:0 50%;background:linear-gradient(#d9442f,#7d1611);will-change:transform}
.dq-bossbar i.lag{background:#f1e3c2;transition:transform .8s ease .2s}
.dq-bossbar:before,.dq-bossbar:after{content:'';position:absolute;top:50%;width:8px;height:8px;margin-top:-4px;background:var(--gold);transform:rotate(45deg);z-index:1}
.dq-bossbar:before{left:-9px}.dq-bossbar:after{right:-9px}
.dq-speed{position:absolute;left:50%;bottom:8px;width:120px;margin-left:-60px;text-align:center;font-size:9px;opacity:.62;display:none}
.dq-speed b{font-size:15px;font-weight:500;letter-spacing:.06em;margin-right:4px}
@media (orientation:landscape){.dq-speed{display:block}}
@media (orientation:portrait){
  .dq-mid{top:78px;width:66vw;margin-left:-33vw}
  .dq-boss .nm{font-size:10px;letter-spacing:.2em;margin-right:-.2em}
  .dq-sigil{left:auto;right:20px;top:70px}
}

/* ---------- world markers + floating numbers */
.dq-mk{position:absolute;left:0;top:0;width:0;height:0;opacity:0;will-change:transform}
.dq-mk.on{opacity:1}
.dq-mk .dia{position:absolute;left:-6px;top:-6px;width:12px;height:12px;border:1.5px solid var(--gold);background:rgba(11,9,6,.55);transform:rotate(45deg);box-shadow:0 0 8px rgba(233,199,123,.6)}
.dq-mk .dia:after{content:'';position:absolute;inset:3px;background:var(--gold)}
.dq-mk .chev{position:absolute;left:-17px;top:-17px;width:34px;height:34px;opacity:0}
.dq-mk.off .chev{opacity:1}
.dq-mk .chev:after{content:'';position:absolute;right:0;top:12px;border-left:8px solid var(--gold);border-top:5px solid transparent;border-bottom:5px solid transparent}
.dq-mk .txt{position:absolute;left:-70px;bottom:12px;width:140px;text-align:center;font-size:9px;line-height:1.35;color:var(--parchment)}
.dq-mk .txt em{display:block;font-family:var(--font-text);font-style:italic;letter-spacing:.02em;text-transform:none;font-size:11px;opacity:.85}
.dq-fl{position:absolute;left:0;top:0;width:0;height:0;opacity:0;will-change:transform,opacity}
.dq-fl span{position:absolute;left:-110px;bottom:0;width:220px;text-align:center;font-family:var(--font-display);font-weight:700;font-size:17px;letter-spacing:.06em;color:var(--parchment)}
.dq-fl small{display:block;font-size:10px;letter-spacing:.3em;margin-right:-.3em;font-weight:700}
.dq-fl.big span{font-size:26px;color:#ffd98a;text-shadow:0 1px 2px #000,0 0 18px rgba(255,170,60,.8)}

/* ---------- vignettes */
.dq-hurt{background:radial-gradient(ellipse at 50% 50%,rgba(120,8,4,0) 38%,rgba(120,8,4,.62) 78%,rgba(40,0,0,.92) 100%);opacity:0;will-change:opacity}
.dq-hurt.blocked{background:radial-gradient(ellipse at 50% 50%,rgba(233,199,123,0) 50%,rgba(233,199,123,.3) 100%)}
.dq-lowhp{background:radial-gradient(ellipse at 50% 50%,rgba(90,0,0,0) 45%,rgba(90,0,0,.55) 100%);opacity:0}
.dq-lowhp.on{animation:dqLow 1.1s ease-in-out infinite}

/* ---------- toast / dialogue / chapter card */
.dq-msg{transition:opacity .4s ease}
.dq-msg.cine{opacity:0}
.dq-toast{position:absolute;left:50%;top:23%;width:min(80vw,460px);margin-left:calc(min(80vw,460px) / -2);text-align:center;font-size:12px;color:var(--gold);opacity:0;transform:translateY(8px);transition:opacity .35s,transform .35s}
.dq-toast.on{opacity:1;transform:none}
.dq-toast span{display:inline-block;padding:6px 18px;background:linear-gradient(90deg,rgba(11,9,6,0),rgba(11,9,6,.66) 18%,rgba(11,9,6,.66) 82%,rgba(11,9,6,0));border-top:1px solid rgba(233,199,123,.4);border-bottom:1px solid rgba(233,199,123,.4)}
.dq-dlg{position:absolute;left:50%;bottom:34px;width:min(46vw,520px);margin-left:calc(min(46vw,520px) / -2);text-align:center;opacity:0;transition:opacity .3s;padding:8px 14px 10px;background:radial-gradient(ellipse at 50% 50%,rgba(11,9,6,.72),rgba(11,9,6,0) 72%)}
.dq-dlg.on{opacity:1}
.dq-dlg .who{font-size:10px;font-weight:700;color:var(--gold);letter-spacing:.34em;margin-right:-.34em}
.dq-dlg .say{font-style:italic;font-size:clamp(14px,2.2vw,18px);line-height:1.28;margin-top:2px;min-height:1.28em}
/* portrait: subtitles stay above the thumb cluster (its top is ~160-195px from the bottom), toast clears the objective/boss block */
@media (orientation:portrait){.dq-dlg{bottom:max(25%,172px);width:88vw;margin-left:-44vw}.dq-toast{top:max(21%,172px)}}
.dq-card{z-index:0;pointer-events:none}
.dq-lb{position:absolute;left:0;right:0;height:7vh;pointer-events:none;opacity:0;transition:opacity .8s ease}
.dq-lb.t{top:0;background:linear-gradient(rgba(11,9,6,.82),rgba(11,9,6,.4) 55%,rgba(11,9,6,0))}
.dq-lb.b{bottom:0;background:linear-gradient(rgba(11,9,6,0),rgba(11,9,6,.4) 45%,rgba(11,9,6,.82))}
.dq-card.on .dq-lb{opacity:1;transition:opacity .6s ease}
.dq-card .in{position:absolute;left:0;right:0;top:18%;transform:scale(.97);pointer-events:none;text-align:center;opacity:0;transition:opacity .8s ease,transform .8s ease;padding:22px 16px;background:radial-gradient(ellipse 44% 50% at 50% 50%,rgba(11,9,6,.66),rgba(11,9,6,.3) 55%,rgba(11,9,6,0) 100%)}
.dq-card.on .in{opacity:1;transform:none;transition:opacity .6s ease,transform 4.5s cubic-bezier(.1,.6,.2,1)}
.dq-card h2{margin:0;font-family:var(--font-display);font-weight:700;font-size:clamp(22px,6vw,46px);letter-spacing:.3em;margin-right:-.3em;color:var(--parchment);line-height:1.15}
.dq-card p{margin:6px 0 0;font-style:italic;font-size:clamp(14px,3.4vw,20px);color:var(--gold)}
.dq-orn{display:block;margin:8px auto 0;width:min(60vw,240px);height:12px;stroke:var(--gold);fill:var(--gold);stroke-width:1}

/* ---------- screens */
.dq-screen{position:absolute;inset:0;opacity:0;visibility:hidden;transition:opacity .45s ease,visibility 0s linear .45s;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center}
.dq-screen.on{opacity:1;visibility:visible;pointer-events:auto;transition:opacity .45s ease}
.dq-pad{padding:calc(var(--sat) + 10px) calc(var(--sar) + 14px) calc(var(--sab) + 10px) calc(var(--sal) + 14px)}
.dq-title{cursor:pointer;justify-content:space-between;background:linear-gradient(rgba(11,9,6,.72),rgba(11,9,6,0) 46%,rgba(11,9,6,0) 58%,rgba(11,9,6,.8))}
.dq-logo{position:relative;margin:2vh 0 0;font-family:var(--font-display);font-weight:900;line-height:1.02;font-size:min(7vw,19vh);letter-spacing:.16em;margin-right:-.16em}
.dq-logo .g{display:block;background:linear-gradient(#fff0c4 8%,#e9c77b 42%,#9c7230 78%,#e2bb6a);-webkit-background-clip:text;background-clip:text;color:transparent;-webkit-text-fill-color:transparent;filter:drop-shadow(0 3px 10px rgba(0,0,0,.75))}
.dq-logo .s{position:absolute;inset:0;background:linear-gradient(100deg,rgba(255,255,255,0) 30%,#fffbe8 50%,rgba(255,255,255,0) 70%);-webkit-background-clip:text;background-clip:text;color:transparent;-webkit-text-fill-color:transparent;opacity:0;animation:dqSheen 5.5s ease-in-out infinite}
.dq-logo i{font-style:normal}
.dq-sub{font-size:clamp(11px,2.5vw,17px);color:var(--parchment);letter-spacing:.42em;margin:4px -.42em 0 0}
.dq-epi{font-style:italic;font-size:clamp(12px,1.9vw,15px);opacity:.82;max-width:min(88vw,520px);margin:6px auto 0;line-height:1.3}
.dq-title>div:nth-child(2){margin-top:auto;margin-bottom:clamp(8px,3vh,30px)}
.dq-tap{display:inline-block;padding:9px 34px 9px calc(34px + .5em);font-size:clamp(14px,2.6vw,19px);font-weight:700;color:#ffe9b4;letter-spacing:.5em;background:linear-gradient(90deg,rgba(11,9,6,0),rgba(11,9,6,.62) 22%,rgba(11,9,6,.62) 78%,rgba(11,9,6,0));border-top:1px solid rgba(233,199,123,.45);border-bottom:1px solid rgba(233,199,123,.45);animation:dqTap 1.9s ease-in-out infinite}
.dq-best{font-size:10px;margin-top:6px;opacity:.85;min-height:12px}
.dq-opts{display:flex;justify-content:center;flex-wrap:wrap;gap:8px}
.dq-btn{pointer-events:auto;min-height:44px;min-width:44px;padding:0 16px;font-family:var(--font-display);font-weight:700;font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:var(--parchment);background:rgba(11,9,6,.58);border:1px solid rgba(233,199,123,.5);border-radius:0;-webkit-appearance:none;appearance:none;cursor:pointer;touch-action:manipulation;transition:transform .12s,opacity .12s}
.dq-btn:active{transform:scale(.95);opacity:.8}
.dq-btn.pri{color:var(--ink);background:linear-gradient(#f4dfa6,#c99d4d);border-color:#f7e7bd}
.dq-btn em{font-style:normal;color:var(--gold);margin-left:.5em}
.dq-credit{font-size:8px;opacity:.6;margin-top:6px}
.dq-dim{background:rgba(11,9,6,.74)}
.dq-panel{width:min(92vw,400px);max-height:100%;overflow:auto;padding:16px 18px 18px;background:linear-gradient(rgba(28,20,12,.94),rgba(11,9,6,.94));border:1px solid rgba(233,199,123,.55);outline:1px solid rgba(233,199,123,.18);outline-offset:4px;-webkit-overflow-scrolling:touch;touch-action:pan-y}
.dq-panel h3{margin:0;font-family:var(--font-display);font-weight:700;font-size:clamp(17px,4.6vw,24px);letter-spacing:.3em;margin-right:-.3em;color:var(--gold)}
.dq-panel .col{display:flex;flex-direction:column;gap:8px;margin-top:12px}
.dq-panel .two{display:flex;gap:8px}.dq-panel .two .dq-btn{flex:1;padding:0 6px}
.dq-how{text-align:left;font-size:14px;line-height:1.3;margin:10px 0 0;padding:0;list-style:none}
.dq-how li{margin:0 0 7px;padding-left:16px;position:relative}
.dq-how li:before{content:'';position:absolute;left:1px;top:6px;width:6px;height:6px;background:var(--gold);transform:rotate(45deg)}
.dq-how b{font-family:var(--font-display);font-size:11px;letter-spacing:.16em;color:var(--gold)}
.dq-dead{background:radial-gradient(ellipse at 50% 45%,rgba(20,6,4,.7),rgba(6,3,2,.96))}
.dq-dead.on{transition:opacity 2.2s ease .5s}
.dq-screen:not(.on) .dq-btn{pointer-events:none}
.dq-vic{background:radial-gradient(ellipse at 50% 45%,rgba(46,30,8,.82),rgba(11,9,6,.96))}
.dq-end{width:min(92vw,440px);max-height:100%;overflow:auto}
.dq-end h3{margin:0;font-family:var(--font-display);font-weight:900;font-size:clamp(22px,6vw,38px);letter-spacing:.26em;margin-right:-.26em;color:var(--gold)}
.dq-dead h3{color:#d9c7a4}
.dq-end .epi{font-style:italic;font-size:clamp(13px,3.3vw,16px);line-height:1.3;opacity:.86;margin:6px 0 0}
.dq-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px 6px;margin:12px 0 14px;padding:10px 0;border-top:1px solid rgba(233,199,123,.35);border-bottom:1px solid rgba(233,199,123,.35)}
.dq-stats div{font-size:8px;color:var(--gold)}
.dq-stats b{display:block;font-size:19px;font-weight:700;letter-spacing:.04em;color:var(--parchment)}
@media (orientation:portrait){
  .dq-logo{font-size:13vw;margin-top:6vh}
  .dq-logo i{display:block}
  .dq-card .in{top:16%;background:radial-gradient(ellipse 50% 50% at 50% 50%,rgba(11,9,6,.66),rgba(11,9,6,.3) 55%,rgba(11,9,6,0) 100%)}
  .dq-lb{height:5vh}
  .dq-title{background:linear-gradient(rgba(11,9,6,.8),rgba(11,9,6,0) 40%,rgba(11,9,6,0) 62%,rgba(11,9,6,.86))}
}
@media (max-height:340px){.dq-epi{display:none}}
/* short landscape phones: keep the chapter block compact so it clears the rider's head */
@media (orientation:landscape) and (max-height:480px){.dq-card .in{top:15%;padding:12px 16px}.dq-card h2{font-size:clamp(22px,4.6vw,38px)}.dq-card .dq-orn{display:none}}
/* iPhone landscape with Safari's bar showing (~300-350px tall): panels cannot scroll (touch-action:none), so compact them to fit */
@media (max-height:372px){.dq-panel{padding:9px 16px 11px}.dq-how{font-size:12.5px;line-height:1.22;margin-top:6px}.dq-how li{margin-bottom:4px}.dq-panel .col{margin-top:7px;gap:6px}.dq-panel .dq-btn,.dq-end .dq-btn{min-height:40px}.dq-stats{margin:7px 0 9px;padding:6px 0}.dq-end .epi{margin-top:3px}}
@keyframes dqTap{0%,100%{opacity:.66}50%{opacity:1}}
@keyframes dqPulse{0%,100%{opacity:.45}50%{opacity:1}}
@keyframes dqLow{0%,100%{opacity:.25}50%{opacity:.9}}
@keyframes dqSheen{0%,62%,100%{opacity:0}78%{opacity:.75}}
@keyframes dqPop{0%{transform:scale(1.7)}100%{transform:scale(1)}}
`;

const ORN = '<svg class="dq-orn" viewBox="0 0 240 12"><path d="M0 6H104M136 6H240" fill="none"/><path d="M120 1l5 5-5 5-5-5z"/><path d="M108 6l3-3 3 3-3 3zM126 6l3-3 3 3-3 3z"/></svg>';
const EPITAPHS = [
  'Here lies a gentleman bold, whose courage rose so high that death itself could not prevail.',
  'He had the luck, with much ado, to live a fool and die a sage.',
  'He reck’d the world of little prize, and was a bugbear in men’s eyes.',
];
const QUALITY = ['Low', 'Med', 'High'];
const MAX_FLOAT = 8;

// ---- module state (everything hoisted: update() allocates nothing but short strings on change)
const S = {
  game: null, root: null, el: {},
  muted: false, howOpen: false,
  hp: -1, hpLow: false, st: -1, stSpent: false, lance: true, score: -1, combo: -1, kmh: -1, mad: -1, madLit: false,
  objective: null, bossManual: null, bossFrac: -1, bossName: '', bossOn: false,
  toastT: 0, hurtA: 0,
  dlgQueue: [], dlg: null, dlgShown: -1,
  cardT: 0,
  markers: new Map(), markerList: [],
  floats: [], floatNext: 0,
  playOn: false,
};
const _v = new THREE.Vector3();
const _proj = { x: 0, y: 0, behind: false };

function h(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
}
function setText(e, t) { if (e.textContent !== t) e.textContent = t; }

/** Project a world point to CSS pixels. Points behind the camera come back mirrored so the edge clamp points the right way. */
function project(pos) {
  const g = S.game, cam = g.camera;
  _v.copy(pos).applyMatrix4(cam.matrixWorldInverse);
  const behind = _v.z > -0.05;
  _v.applyMatrix4(cam.projectionMatrix);
  let x = _v.x, y = _v.y;
  if (behind) { x = -x; y = -y; }
  if (!isFinite(x) || !isFinite(y)) { x = 0; y = 0; }
  _proj.x = (x * 0.5 + 0.5) * g.view.w;
  _proj.y = (-y * 0.5 + 0.5) * g.view.h;
  _proj.behind = behind;
  return _proj;
}

// ------------------------------------------------------------------ build
function build(game) {
  const ui = document.getElementById('ui') || document.body;
  const style = h('style');
  style.textContent = CSS;
  document.head.appendChild(style);
  const root = h('div', 'dq');
  const E = S.el;

  // vignettes (full bleed, under everything)
  E.hurt = h('div', 'dq-fill dq-hurt');
  E.lowhp = h('div', 'dq-fill dq-lowhp');
  root.append(E.lowhp, E.hurt);

  // world layer: markers + floating numbers (full bleed, view-pixel coordinates)
  E.world = h('div', 'dq-fill');
  for (let i = 0; i < MAX_FLOAT; i++) {
    const e = h('div', 'dq-fl', '<span class="dq-shadow"><i></i><small></small></span>');
    E.world.appendChild(e);
    S.floats.push({ el: e, num: e.querySelector('i'), lab: e.querySelector('small'), pos: new THREE.Vector3(), t: 0, life: 0, big: false });
  }
  root.appendChild(E.world);

  // play layer
  E.play = h('div', 'dq-fill dq-play');
  E.play.innerHTML = `<div class="dq-topgrad"></div><div class="dq-safe">
    <div class="dq-vitals">
      <div class="dq-row"><svg viewBox="0 0 16 16"><path d="M8 1.5l5.5 2v4.2c0 3.2-2.3 5.6-5.5 6.8-3.2-1.2-5.5-3.6-5.5-6.8V3.5z"/></svg><div class="dq-bar dq-hp"><i class="lag"></i><i class="now"></i></div></div>
      <div class="dq-row"><svg viewBox="0 0 16 16"><path d="M4 14V7.5a4 4 0 018 0V14M2.5 14h3M10.5 14h3"/></svg><div class="dq-bar thin dq-st"><i></i></div></div>
      <div class="dq-lance dq-caps dq-shadow"><svg viewBox="0 0 34 10"><path class="okp" d="M1 5h32M7 2v6M33 5l-5-2M33 5l-5 2"/><path class="brk" d="M1 5h12l2-2M7 2v6M19 7l2-2h4"/></svg><span class="okp">Lance</span><span class="brk">Shattered</span></div>
    </div>
    <div class="dq-sigil"><div class="glow"></div><svg viewBox="0 0 30 30"><path d="M2 15c4-6.5 8.5-9 13-9s9 2.5 13 9c-4 6.5-8.5 9-13 9s-9-2.5-13-9z"/><circle cx="15" cy="15" r="2"/><path d="M15 15l5.5-5.5M15 15l5.5 5.5M15 15l-5.5 5.5M15 15l-5.5-5.5"/></svg></div>
    <div class="dq-mid dq-shadow"><div class="dq-obj"></div><div class="dq-boss"><div class="nm dq-caps"></div><div class="dq-bossbar"><i class="lag"></i><i class="now"></i></div></div></div>
    <div class="dq-score dq-shadow"><span class="lab dq-caps">Glory</span><span class="dq-combo"></span><b>0</b></div>
    <div class="dq-speed dq-caps dq-shadow"><b>0</b>km/h</div>
  </div>`;
  root.appendChild(E.play);
  const q = (sel) => E.play.querySelector(sel);
  E.hpBar = q('.dq-hp'); E.hpNow = q('.dq-hp .now'); E.hpLag = q('.dq-hp .lag');
  E.stBar = q('.dq-st'); E.stNow = q('.dq-st i');
  E.lance = q('.dq-lance'); E.sigil = q('.dq-sigil');
  E.obj = q('.dq-obj'); E.boss = q('.dq-boss'); E.bossName = q('.dq-boss .nm');
  E.bossNow = q('.dq-bossbar .now'); E.bossLag = q('.dq-bossbar .lag');
  E.score = q('.dq-score b'); E.combo = q('.dq-combo'); E.speed = q('.dq-speed b');

  // transient text
  E.msg = h('div', 'dq-safe dq-msg');
  E.toast = h('div', 'dq-toast dq-caps dq-shadow', '<span></span>');
  E.dlg = h('div', 'dq-dlg dq-shadow', '<div class="who dq-caps"></div><div class="say"></div>');
  E.msg.append(E.toast, E.dlg);
  root.appendChild(E.msg);
  E.toastText = E.toast.firstChild; E.dlgWho = E.dlg.querySelector('.who'); E.dlgSay = E.dlg.querySelector('.say');

  // chapter card
  E.card = h('div', 'dq-fill dq-card', `<div class="dq-lb t"></div><div class="dq-lb b"></div><div class="in dq-shadow"><h2></h2><p></p>${ORN}</div>`);
  root.appendChild(E.card);
  E.cardTitle = E.card.querySelector('h2'); E.cardSub = E.card.querySelector('p');

  // title
  E.title = h('div', 'dq-screen dq-title dq-pad', `
    <div><h1 class="dq-logo"><span class="g"><i>DON </i><i>QUIXOTE</i></span><span class="s" aria-hidden="true"><i>DON </i><i>QUIXOTE</i></span></h1>
      <div class="dq-sub dq-caps dq-shadow">The Giants of La Mancha</div>${ORN}
      <div class="dq-epi dq-shadow">&ldquo;Fortune is arranging matters for us better than we could have shaped our desires.&rdquo;</div></div>
    <div><div class="dq-tap dq-caps dq-shadow">Tap to ride</div><div class="dq-best dq-caps dq-shadow"></div></div>
    <div><div class="dq-opts">
      <button class="dq-btn" data-a="sound">Sound<em></em></button>
      <button class="dq-btn" data-a="quality">Quality<em></em></button>
      <button class="dq-btn" data-a="how">How to play</button></div>
      <div class="dq-credit dq-caps dq-shadow">after Miguel de Cervantes, 1605</div></div>`);
  E.best = E.title.querySelector('.dq-best');

  // how to play
  E.how = h('div', 'dq-screen dq-dim dq-pad', `<div class="dq-panel"><h3>How to ride</h3>${ORN}<ul class="dq-how">
    <li><b>LEFT THUMB</b> &mdash; steer Rocinante; push forward to gallop, pull back to rein in.</li>
    <li><b>LANCE</b> &mdash; hold to couch it, then strike the glowing weak points at a gallop. Damage grows with the square of your speed.</li>
    <li><b>SPUR</b> &mdash; sprint. It drains stamina.</li>
    <li><b>SHIELD</b> &mdash; raise it to turn a blow aside.</li>
    <li>When your lance shatters, <b>ride to Sancho</b> for a new one.</li></ul>
    <div class="col"><button class="dq-btn pri" data-a="howclose">Onward</button></div></div>`);

  // pause
  E.pause = h('div', 'dq-screen dq-dim dq-pad', `<div class="dq-panel"><h3>Paused</h3>${ORN}<div class="col">
    <button class="dq-btn pri" data-a="resume">Resume</button>
    <button class="dq-btn" data-a="restart">Restart</button>
    <div class="two"><button class="dq-btn" data-a="sound">Sound<em></em></button><button class="dq-btn" data-a="quality">Quality<em></em></button></div>
    <button class="dq-btn" data-a="quit">Quit to title</button></div></div>`);

  // dead / victory share a stats block
  const stats = '<div class="dq-stats dq-caps"><div><b data-s="kills">0</b>Giants slain</div><div><b data-s="hit">0</b>Best hit</div><div><b data-s="speed">0</b>Top km/h</div><div><b data-s="lances">0</b>Lances broken</div><div><b data-s="score">0</b>Glory</div><div><b data-s="best">0</b>Best</div></div>';
  E.dead = h('div', 'dq-screen dq-dead dq-pad', `<div class="dq-end"><h3>Here he lies</h3>${ORN}<p class="epi"></p>${stats}
    <div class="dq-opts"><button class="dq-btn pri" data-a="again">Ride again</button><button class="dq-btn" data-a="quit">Title</button></div></div>`);
  E.vic = h('div', 'dq-screen dq-vic dq-pad', `<div class="dq-end"><h3>Victory</h3>${ORN}<p class="epi">&ldquo;The giants are fallen, Sancho &mdash; and all La Mancha shall know whose arm it was.&rdquo;</p>${stats}
    <div class="dq-opts"><button class="dq-btn pri" data-a="continue">Continue</button><button class="dq-btn" data-a="quit">Title</button></div></div>`);
  E.epitaph = E.dead.querySelector('.epi');

  root.append(E.title, E.dead, E.vic, E.pause, E.how);
  ui.appendChild(root);
  S.root = root;

  root.addEventListener('click', onClick);
  // main.js cancels every touchmove at document level (no page scroll); keep it from reaching there for the
  // scrollable panels, or their overflow can never be scrolled on a short landscape phone (buttons unreachable)
  root.addEventListener('touchmove', (e) => {
    if (e.target && e.target.closest && e.target.closest('.dq-panel,.dq-end')) e.stopPropagation();
  }, { passive: true });
  window.addEventListener('keydown', (e) => {
    if ((e.code === 'Enter' || e.code === 'Space') && S.game.state === 'title' && !e.repeat) {
      if (S.howOpen) setHow(false); else ride();
    }
  });
  refreshOptions();
}

// ------------------------------------------------------------------ actions
function ui(name) { try { S.game.audio.play('ui'); } catch (e) { /* audio is optional */ } return name; }

function ride() {
  const g = S.game;
  if (g.state !== 'title') return;
  try { g.audio.unlock(); } catch (e) { /* optional */ }
  g.startRun(0);
}
function setHow(open) {
  S.howOpen = open;
  S.el.how.classList.toggle('on', open);
}
function refreshOptions() {
  const g = S.game, tier = g.quality ? g.quality.tier : 1;
  const btns = S.root.querySelectorAll('.dq-btn[data-a]');
  for (let i = 0; i < btns.length; i++) {
    const a = btns[i].getAttribute('data-a');
    if (a === 'sound') btns[i].lastChild.textContent = S.muted ? 'Off' : 'On';
    else if (a === 'quality') btns[i].lastChild.textContent = QUALITY[clamp(tier | 0, 0, 2)];
  }
}
function onClick(e) {
  const g = S.game;
  const btn = e.target && e.target.closest ? e.target.closest('[data-a]') : null;
  if (!btn) {
    if (g.state === 'title' && !S.howOpen) ride();
    return;
  }
  try { g.audio.unlock(); } catch (err) { /* optional */ }
  switch (ui(btn.getAttribute('data-a'))) {
    case 'sound':
      S.muted = !S.muted;
      g.audio.setMuted(S.muted);
      try { localStorage.setItem('dq.muted', S.muted ? '1' : '0'); } catch (err) { /* storage may be unavailable */ }
      refreshOptions();
      break;
    case 'quality':
      g.setQualityTier(((g.quality.tier | 0) + 1) % 3);
      try { localStorage.setItem('dq.quality', String(g.quality.tier)); } catch (err) { /* storage may be unavailable */ }
      refreshOptions();
      break;
    case 'how': setHow(true); break;
    case 'howclose': setHow(false); break;
    case 'resume': g.resume(); break;
    case 'restart': case 'again': g.startRun(g.chapter || 0); break;
    case 'continue':
      // the director may advance chapters itself; otherwise ride on from the next one
      if (g.state === 'victory') g.startRun((g.chapter || 0) + 1);
      break;
    case 'quit': g.setState('title'); break;
    default: break;
  }
}

// ------------------------------------------------------------------ state screens
function fillStats(rootEl) {
  const g = S.game, s = g.stats;
  const vals = {
    kills: s.kills | 0, hit: Math.round(s.bestHit || 0), speed: Math.round((s.topSpeed || 0) * 3.6),
    lances: s.lancesBroken | 0, score: g.score | 0, best: Math.max(g.best | 0, g.score | 0),
  };
  const nodes = rootEl.querySelectorAll('[data-s]');
  for (let i = 0; i < nodes.length; i++) nodes[i].textContent = String(vals[nodes[i].getAttribute('data-s')]);
}
function onState(to) {
  const E = S.el;
  E.title.classList.toggle('on', to === 'title');
  E.pause.classList.toggle('on', to === 'paused');
  E.dead.classList.toggle('on', to === 'dead');
  E.vic.classList.toggle('on', to === 'victory');
  S.playOn = to === 'playing' || to === 'paused';
  E.play.classList.toggle('on', S.playOn);
  if (to !== 'title') setHow(false);
  // updateVitals() only runs while the play layer is up, so drop the low-health pulse here or it loops forever over the dead / title screens
  if (to !== 'playing' && S.lowOn) { S.lowOn = false; E.lowhp.classList.remove('on'); }
  if (to === 'title') {
    const best = S.game.best | 0;
    setText(E.best, best > 0 ? 'Best  ' + best : '');
    clearTransient();
  } else if (to === 'dead') {
    setText(E.epitaph, '“' + EPITAPHS[(S.game.stats.kills + S.game.stats.lancesBroken) % EPITAPHS.length] + '”');
    fillStats(E.dead);
    clearTransient();
    S.hurtA = 1;                                   // the killing blow lingers under the fade
  } else if (to === 'victory') {
    fillStats(E.vic);
    clearTransient();
  }
  if (to === 'paused' || to === 'title') refreshOptions();
}
function hideCard() { S.cardT = 0; S.el.card.classList.remove('on'); S.el.play.classList.remove('cine'); S.el.msg.classList.remove('cine'); }
function clearTransient() {
  const E = S.el;
  S.toastT = 0; E.toast.classList.remove('on');
  S.dlgQueue.length = 0; S.dlg = null; E.dlg.classList.remove('on');
  hideCard();
  S.hurtA = 0; E.hurt.style.opacity = '0';
  for (let i = 0; i < S.floats.length; i++) { S.floats[i].t = 0; S.floats[i].life = 0; S.floats[i].el.style.opacity = '0'; }
}

// ------------------------------------------------------------------ service API (game.hud.*)
const api = {
  toast(text, seconds = 2.6) {
    if (!text) { S.toastT = 0; S.el.toast.classList.remove('on'); return; }
    setText(S.el.toastText, String(text));
    S.el.toast.classList.add('on');
    S.toastT = seconds;
  },
  dialogue(speaker, text, seconds = 4.5) {
    if (!text) return;
    if (S.dlgQueue.length > 5) S.dlgQueue.shift();
    S.dlgQueue.push({ who: String(speaker || ''), text: String(text), dur: seconds, t: 0 });
  },
  chapterCard(title, subtitle, seconds = 3.8) {
    if (!title || !(seconds > 0)) { hideCard(); return; }
    setText(S.el.cardTitle, String(title || ''));
    setText(S.el.cardSub, String(subtitle || ''));
    S.el.card.classList.add('on');
    S.el.play.classList.add('cine');
    S.el.msg.classList.add('cine');
    S.cardT = seconds;
  },
  objective(text) {
    S.objective = text || null;
    if (text) setText(S.el.obj, String(text));
    S.el.obj.classList.toggle('on', !!text);
  },
  bossBar(name, fraction = 1) {
    if (!name) { S.bossManual = null; return; }
    if (!S.bossManual) S.bossManual = { name: '', frac: 1 };
    S.bossManual.name = String(name);
    S.bossManual.frac = clamp01(fraction);
  },
  marker(id, pos, label) {
    let m = S.markers.get(id);
    if (!pos) {
      if (m) { m.el.remove(); S.markers.delete(id); S.markerList.splice(S.markerList.indexOf(m), 1); }
      return;
    }
    if (!m) {
      const el = h('div', 'dq-mk', '<div class="chev"></div><div class="dia"></div><div class="txt dq-caps dq-shadow"><span></span><em></em></div>');
      m = { el, chev: el.firstChild, lab: el.querySelector('span'), dist: el.querySelector('em'), pos: new THREE.Vector3(), x: -1, y: -1, d: -1, off: false, ang: 0 };
      S.el.world.appendChild(el);
      S.markers.set(id, m);
      S.markerList.push(m);
    }
    m.pos.copy(pos);
    if (label !== undefined) setText(m.lab, String(label || ''));
  },
};

// ------------------------------------------------------------------ events
function onScore(p) {
  if (!p || !p.pos || !(p.points > 0)) return;
  const f = S.floats[S.floatNext];
  S.floatNext = (S.floatNext + 1) % MAX_FLOAT;
  f.pos.copy(p.pos);
  f.big = p.points >= 400;
  f.t = 0; f.life = f.big ? 1.9 : 1.3;
  f.num.textContent = '+' + p.points;
  f.lab.textContent = p.label || '';
  f.el.classList.toggle('big', f.big);
}
function onHurt(p) {
  const blocked = !!(p && p.blocked);
  S.el.hurt.classList.toggle('blocked', blocked);
  S.hurtA = blocked ? 0.55 : clamp(0.6 + ((p && p.amount) || 0) / 60, 0.6, 1);
}

// ------------------------------------------------------------------ per-frame pieces
function updateVitals(g) {
  const E = S.el, p = g.player;
  const hp = Math.round(clamp01(p.hp / (p.maxHp || 100)) * 200) / 200;
  if (hp !== S.hp) {
    S.hp = hp;
    E.hpNow.style.transform = E.hpLag.style.transform = 'scaleX(' + hp + ')';
    const low = hp < 0.3;
    if (low !== S.hpLow) { S.hpLow = low; E.hpBar.classList.toggle('low', low); }
  }
  const lowOn = S.hpLow && g.state === 'playing' && p.alive;
  if (lowOn !== S.lowOn) { S.lowOn = lowOn; E.lowhp.classList.toggle('on', lowOn); }
  const st = Math.round(clamp01(p.stamina) * 100) / 100;
  if (st !== S.st) {
    S.st = st;
    E.stNow.style.transform = 'scaleX(' + st + ')';
    const spent = st < 0.15;
    if (spent !== S.stSpent) { S.stSpent = spent; E.stBar.classList.toggle('spent', spent); }
  }
  const intact = !!p.lance.intact;
  if (intact !== S.lance) { S.lance = intact; E.lance.classList.toggle('broken', !intact); }

  if (g.score !== S.score) { S.score = g.score; E.score.textContent = String(g.score | 0); }
  if (g.combo !== S.combo) {
    const up = g.combo > S.combo;
    S.combo = g.combo;
    E.combo.classList.toggle('on', g.combo > 0);
    if (g.combo > 0) {
      E.combo.textContent = '×' + (1 + g.combo * 0.25);
      if (up) { E.combo.classList.remove('pop'); void E.combo.offsetWidth; E.combo.classList.add('pop'); }
    }
  }
  const kmh = Math.round(p.speed * 3.6);
  if (kmh !== S.kmh) { S.kmh = kmh; E.speed.textContent = String(kmh); }

  const mad = Math.round(clamp01(g.world.madness) * 40) / 40;
  if (mad !== S.mad) {
    S.mad = mad;
    E.sigil.style.opacity = String(0.16 + mad * 0.84);
    E.sigil.style.transform = 'scale(' + (1 + mad * 0.35) + ') rotate(' + Math.round(mad * 90) + 'deg)';
    const lit = mad > 0.45;
    if (lit !== S.madLit) { S.madLit = lit; E.sigil.classList.toggle('lit', lit); }
  }
}

function updateBoss(g) {
  const E = S.el;
  let name = null, frac = 0;
  if (S.bossManual) { name = S.bossManual.name; frac = S.bossManual.frac; }
  else {
    // auto: the nearest living boss
    let best = Infinity;
    const list = g.enemies, pp = g.player.pos;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!e || !e.isBoss || !e.alive || !e.pos) continue;
      const dx = e.pos.x - pp.x, dz = e.pos.z - pp.z, d = dx * dx + dz * dz;
      if (d < best) { best = d; name = e.name || 'Giant'; frac = clamp01(e.hp / (e.maxHp || 1)); }
    }
  }
  const on = !!name;
  if (on !== S.bossOn) { S.bossOn = on; E.boss.classList.toggle('on', on); }
  if (!on) return;
  if (name !== S.bossName) { S.bossName = name; E.bossName.textContent = name; }
  frac = Math.round(frac * 250) / 250;
  if (frac !== S.bossFrac) { S.bossFrac = frac; E.bossNow.style.transform = E.bossLag.style.transform = 'scaleX(' + frac + ')'; }
}

function updateDialogue(dt) {
  const E = S.el;
  let d = S.dlg;
  if (!d) {
    if (!S.dlgQueue.length) return;
    d = S.dlg = S.dlgQueue.shift();
    S.dlgShown = -1;
    setText(E.dlgWho, d.who);
    E.dlgSay.textContent = '';
    E.dlg.classList.add('on');
  }
  d.t += dt;
  // typewriter: ~55 characters a second, never slower than a third of the line's time
  const n = Math.min(d.text.length, Math.floor(d.t * Math.max(55, d.text.length / (d.dur * 0.33))));
  if (n !== S.dlgShown) { S.dlgShown = n; E.dlgSay.textContent = d.text.slice(0, n); }
  const end = S.dlgQueue.length ? Math.min(d.dur, Math.max(1.6, d.text.length / 28)) : d.dur;
  if (d.t >= end) {
    S.dlg = null;
    if (!S.dlgQueue.length) E.dlg.classList.remove('on');
  }
}

function updateWorld(g, dt) {
  const w = g.view.w, hgt = g.view.h;
  // floating numbers rise ~46 px, ease out, fade over the last 40%
  for (let i = 0; i < S.floats.length; i++) {
    const f = S.floats[i];
    if (f.life <= 0) continue;
    f.t += dt;
    const k = f.t / f.life;
    if (k >= 1) { f.life = 0; f.el.style.opacity = '0'; continue; }
    const pr = project(f.pos);
    if (pr.behind) { f.el.style.opacity = '0'; continue; }
    const fx = w > 232 ? clamp(pr.x, 116, w - 116) : pr.x;
    const rise = (1 - (1 - k) * (1 - k)) * 46;
    const pop = k < 0.12 ? 0.6 + (k / 0.12) * 0.55 : 1.15 - Math.min(1, (k - 0.12) / 0.15) * 0.15;
    f.el.style.transform = 'translate3d(' + fx.toFixed(1) + 'px,' + Math.max(70, pr.y - rise).toFixed(1) + 'px,0) scale(' + pop.toFixed(2) + ')';
    f.el.style.opacity = k > 0.6 ? ((1 - k) / 0.4).toFixed(2) : '1';
  }
  // objective markers: on-screen at the point, otherwise pinned to an inset frame with a chevron
  const show = g.state === 'playing' && S.cardT <= 0;
  // inset frame keeps labels unclipped and clear of the thumb controls (lower part of the screen)
  const x0 = 74, x1 = w - 74, y0 = 96, y1 = Math.max(y0 + 40, hgt * (w > hgt ? 0.46 : 0.54)), cx = w * 0.5, cy = (y0 + y1) * 0.5;
  const pp = g.player.pos;
  for (let i = 0; i < S.markerList.length; i++) {
    const m = S.markerList[i];
    if (show !== m.shown) { m.shown = show; m.el.classList.toggle('on', show); }
    if (!show) continue;
    const pr = project(m.pos);
    let x = pr.x, y = pr.y;
    const off = pr.behind || x < x0 || x > x1 || y < y0 || y > y1;
    if (off) {
      let dx = x - cx, dy = y - cy;
      if (pr.behind && Math.abs(dx) < 1 && Math.abs(dy) < 1) dy = 1;
      const t = Math.min((x1 - cx) / Math.max(1e-3, Math.abs(dx)), (y1 - cy) / Math.max(1e-3, Math.abs(dy)));
      x = cx + dx * t; y = cy + dy * t;
      const ang = Math.round(Math.atan2(dy, dx) * 57.2958);
      if (ang !== m.ang) { m.ang = ang; m.chev.style.transform = 'rotate(' + ang + 'deg)'; }
    }
    if (off !== m.off) { m.off = off; m.el.classList.toggle('off', off); }
    if (Math.abs(x - m.x) > 0.4 || Math.abs(y - m.y) > 0.4) {
      m.x = x; m.y = y;
      m.el.style.transform = 'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0)';
    }
    const d = Math.round(Math.hypot(m.pos.x - pp.x, m.pos.z - pp.z));
    if (d !== m.d) { m.d = d; m.dist.textContent = d + ' m'; }
  }
}

// ------------------------------------------------------------------ module
export default {
  name: 'hud',

  init(game) {
    S.game = game;
    try { S.muted = localStorage.getItem('dq.muted') === '1'; } catch (e) { S.muted = false; }
    build(game);
    if (S.muted) game.audio.setMuted(true);
    // restore the player's quality choice unless the URL forces one
    try {
      const qs = localStorage.getItem('dq.quality');
      if (qs !== null && game.params.get('q') === null) game.setQualityTier(parseInt(qs, 10) || 0);
    } catch (e) { /* storage may be unavailable */ }
    refreshOptions();

    Object.assign(game.hud, api);
    const ev = game.events;
    ev.on('state', (p) => onState(p.to));
    ev.on('score', onScore);
    ev.on('player:hurt', onHurt);
    ev.on('lance:shatter', () => api.toast('Lance shattered — ride to Sancho', 3));
    ev.on('lance:restore', () => api.toast('A fresh lance', 1.8));
    ev.on('quality', refreshOptions);
    ev.on('run:start', () => {
      clearTransient();
      S.bossManual = null;
      api.objective(null);
      for (let i = S.markerList.length - 1; i >= 0; i--) S.markerList[i].el.remove();
      S.markerList.length = 0; S.markers.clear();
    });
    onState(game.state);
  },

  update(dt, game) {
    if (!S.root) return;
    const st = game.state;
    // UI timers run on real time, but stand still while paused
    const ut = st === 'paused' ? 0 : Math.min(game.rawDt || 0, 0.1);
    const E = S.el;

    // toast and subtitles wait (hidden, timers frozen) while a chapter card owns the screen
    const cine = S.cardT > 0;
    if (S.cardT > 0) { S.cardT -= ut; if (S.cardT <= 0) hideCard(); }
    if (!cine && S.toastT > 0) { S.toastT -= ut; if (S.toastT <= 0) E.toast.classList.remove('on'); }
    if (S.hurtA > 0) {
      S.hurtA = Math.max(0, S.hurtA - ut * 1.5);
      E.hurt.style.opacity = S.hurtA.toFixed(2);
    }
    if (!cine) updateDialogue(ut);
    if (S.playOn) {
      updateVitals(game);
      updateBoss(game);
    }
    updateWorld(game, ut);
  },
};
