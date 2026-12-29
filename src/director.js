// THE DIRECTOR — campaign flow, waves, objectives, dialogue. Pure logic: no meshes, no timers
// outside update(dt), so pause / slow motion / hit-stop all behave. Every other module is reached
// through `game` and may be missing: spawners are looked up at the moment of use.
import * as THREE from './three.js';
import { clamp, wrapAngle, mulberry32 } from './util.js';

const DQ = 'DON QUIXOTE';
const SANCHO = 'SANCHO';
const ENDLESS = 3;                     // chapter index of the endless mode
const CALM_SECONDS = 5;
const LINE_GAP = 5;                    // min seconds between dialogue lines
const SCRIPT_GAP = 4.5;                // spacing of scripted exchanges
const HINT_GAP = 6;
const AWAKE = 0.3;                     // enemy.madness above this = the vision has taken hold

// ----------------------------------------------------------------------------- campaign script
// Dialogue adapted from the public-domain Ormsby translation.
const CHAPTERS = [
  {
    title: 'CHAPTER VIII',
    subtitle: 'Of the Dreadful and Never-Imagined Adventure of the Windmills',
    needs: 'giant',
    objective: 'Ride to the windmills',
    lines: [
      [DQ, 'Fortune guides our affairs better than we could have wished. Look there, friend Sancho — thirty or more monstrous giants!'],
      [SANCHO, 'What giants?'],
      [DQ, 'Those you see there, with the long arms — some nearly two leagues long.'],
      [SANCHO, 'Look, your worship: those are not giants but windmills.'],
      [DQ, 'It is plain you know nothing of adventures. If you are afraid, go and pray — I ride to battle!'],
    ],
    waves: [
      [{ type: 'giant', tier: 0, name: 'Briareus' }],
      [{ type: 'giant', tier: 1, name: 'Brandabarbaran' }, { type: 'giant', tier: 1, name: 'Pandafilando' }],
      [{ type: 'giant', tier: 2, name: 'Caraculiambro, Lord of Malindrania' }],
    ],
  },
  {
    title: 'CHAPTER XVIII',
    subtitle: 'The Armies of Alifanfaron and Pentapolin',
    needs: 'army',
    objective: 'Charge the army in the dust',
    lines: [
      [DQ, 'Seest thou that cloud of dust, Sancho? It is churned up by a vast army marching this way.'],
      [SANCHO, 'Then there must be two, señor — for another rises just like it on the other side.'],
      [DQ, 'There rides the emperor Alifanfaron — and against him Pentapolin of the Naked Arm!'],
      [SANCHO, 'Señor, I hear nothing but the bleating of sheep.'],
      [DQ, 'Thy fear deceives thy ears. Stand aside — alone I suffice to bring victory!'],
    ],
    waves: [[{ type: 'army', tier: 0, count: 46, ahead: 230, name: 'The Host of Alifanfaron' }]],
  },
  {
    title: 'CHAPTER LXIV',
    subtitle: 'The Knight of the White Moon',
    needs: 'rival',
    objective: 'Unhorse the Knight of the White Moon',
    // the rival speaks his own challenge (rival.js); Quixote answers it
    lines: [
      [DQ, 'Take what ground thou wilt, Knight of the White Moon — and to whom God gives it, may Saint Peter bless it!'],
      [SANCHO, 'This one is no windmill, señor. Mind his lance!'],
    ],
    waves: [[{ type: 'rival', tier: 1, ahead: 150, name: 'The Knight of the White Moon' }]],
  },
];

const GIANT_NAMES = [
  'Morgante', 'Fierabras', 'Malambruno', 'Galafre', 'Brocabruno of the Great Strength', 'Micocolembo',
  'Timonel of Carcajona', 'Espartafilardo of the Wood', 'Laurcalco, Lord of the Silver Bridge',
  'Brandabarbaran de Boliche', 'Pandafilando of the Scowl', 'Caraculiambro', 'Briareus',
];
const ENDLESS_CARDS = [
  'Still the giants come', 'The enchanter Friston sends his worst', 'For Dulcinea del Toboso',
  'No rest for the Knight of the Rueful Countenance', 'The plain darkens',
];

// Sancho's voice: 51 short lines (each <= 95 characters), drawn from shuffled bags without repeats.
const VOICE = {
  firstHit: [
    'Mother of God, it felt that one!',
    'A fair blow, señor! I felt it in my own teeth!',
    'Holy Mary, the lance bit deep!',
    'Well struck! Though I still say it creaked like timber.',
  ],
  shatter: [
    'Your lance, señor! Come — I carry another!',
    'Splinters! Ride to me, your worship, I have a fresh lance!',
    'Broken clean through! Back to me, señor, I keep a spare!',
    'There goes another good ash pole. Here, take the next!',
  ],
  lowHp: [
    'Señor, you bleed! Fall back, I beg you!',
    'Your worship is all blood and dents! Raise your shield!',
    'Enough, señor! No island is worth your bones!',
    'Body of me! Ride clear and catch your breath!',
  ],
  stagger: [
    'It falls! Now, your worship, now!',
    'It is on its knees! Strike, strike!',
    'Down it comes! The heart, señor, the heart!',
    'It stumbles! God and Saint James — at it!',
  ],
  kill: [
    'I swear it was a windmill… and yet it bled stone.',
    'Dead as my grandmother — whatever it was.',
    'I saw sails, señor. I saw sails. And now I see rubble.',
    'God help the miller who comes home to this.',
    'One fewer giant, or one fewer mill. Either way, well done!',
    'If that was an enchanter, he is a flat one now.',
  ],
  calm: [
    'Breathe, señor. Even Rocinante needs a moment.',
    'A bite of bread and an onion, your worship, before the next one?',
    'Let me bind that, señor. A knight errant should not leak.',
    'The air clears. They look like honest windmills again.',
    'Rest your arm, señor. The road will still be there.',
  ],
  proverb: [
    'He who is forewarned is forearmed, as my grandmother used to say.',
    'There is a remedy for everything except death.',
    'Where one door shuts, another opens.',
    'A sparrow in the hand is worth more than a vulture on the wing.',
    'Tell me thy company, and I will tell thee what thou art.',
    'Until death, it is all life.',
    'God who sends the wound sends the medicine.',
    'He who sings scares away his woes.',
    'Every one is as God made him, and often a great deal worse.',
    'A good heart breaks bad luck.',
    'Not with whom thou art bred, but with whom thou art fed.',
    'Fear has many eyes, and can see things underground.',
    'The lance never blunted the pen, nor the pen the lance.',
    'Naked I was born, naked I find myself: I neither lose nor gain.',
    'Whether the pitcher hits the stone or the stone the pitcher, it is bad for the pitcher.',
    'Praying to God and plying the hammer, señor. That is the way.',
    'Let us not go looking for five feet on a cat, your worship.',
    'Blessed be the man who invented sleep. It covers a man like a cloak.',
    'When they give thee a heifer, run with the halter.',
    'About that island you promised me, señor…',
  ],
  death: [
    'Señor! Señor! Did I not tell you they were only windmills?',
    'God help us! Get up, your worship — the road is not done with you!',
    'Oh, flower of chivalry, laid low by a mill!',
    'Lie still, señor. I am coming with the balsam!',
  ],
  // Don Quixote
  dqKill: [
    'Thus fall the enemies of God and of chivalry!',
    'For thee, peerless Dulcinea del Toboso!',
    'This is righteous warfare — to sweep so evil a breed from the face of the earth!',
    'Witness, Sancho! The sage Friston himself could not save him!',
    'So perish all who trouble the roads of La Mancha!',
  ],
  dqWake: [
    'Fly not, cowards and vile beings — a single knight attacks you!',
    'Though ye flourish more arms than the giant Briareus, ye have to reckon with me!',
    'Stand, monstrous creature! Don Quixote of La Mancha defies thee!',
    'Now, Rocinante — now we shall see what thy bones are worth!',
  ],
};

// ----------------------------------------------------------------------------- module state
const S = {
  active: false,
  phase: 'idle',          // idle | intro | spawn | wave | calm | waiting
  chapter: 0, wave: 0, endlessWave: 0, wavesStarted: 0,
  t: 0,                   // seconds in the current phase
  carded: false,
  scoreMult: 1,
  furthest: 0,
  tracked: [],            // [{ enemy, req, woke, staggered, forceKill }]
  pending: null,          // spawn requests waiting for the 'spawn' phase
  siteWait: 0,
  farTimer: 0,
  objective: '',
  focus: null, focusLabel: '', focusNamed: false, markerT: 0, bossShown: false,
  anyAwake: false,
  sayCd: 0, queueLen: 0, lastLine: '',
  hintCd: 0, hints: {},
  wantShieldHint: false,
  firstHitSaid: false, lowHpSaid: false,
  proverbT: 40,
  checkT: 0,
  idleT: 0,
};

let G = null;
let rng = mulberry32(1605);
const queue = [];                       // pending dialogue: { speaker, text, gap }
const bags = {};                        // name -> { order: number[], i }
const used = [];                        // sites chosen for the wave being spawned
const _pos = new THREE.Vector3();

function draw(name) {
  const lines = VOICE[name];
  let b = bags[name];
  if (!b) { b = bags[name] = { order: lines.map((_, i) => i), i: lines.length }; }
  if (b.i >= b.order.length) {
    // Fisher–Yates reshuffle; keep the last spoken line from opening the new round
    const last = b.order[b.order.length - 1];
    for (let i = b.order.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = b.order[i]; b.order[i] = b.order[j]; b.order[j] = tmp;
    }
    if (b.order.length > 1 && b.order[0] === last) { b.order[0] = b.order[1]; b.order[1] = last; }
    b.i = 0;
  }
  return lines[b.order[b.i++]];
}

// ----------------------------------------------------------------------------- dialogue
function show(speaker, text, gap) {
  const seconds = clamp(2.4 + text.length * 0.045, 3, 6.5);
  G.hud.dialogue(speaker, text, seconds);
  G.events.emit('dialogue', { speaker, text });
  S.sayCd = gap;
  S.lastLine = text;
}
/** pri 2 = critical (pre-empts now), 1 = scripted (always queued), 0 = ambient (dropped when busy). */
function say(speaker, text, pri = 0, gap = LINE_GAP) {
  if (!G) return;
  if (pri === 2) { show(speaker, text, gap); return; }
  if (pri === 0 && queue.length > 1) return;
  queue.push({ speaker, text, gap });
  S.queueLen = queue.length;
}
function hint(key, text) {
  if (S.hints[key] || S.hintCd > 0) return false;
  S.hints[key] = true;
  S.hintCd = HINT_GAP;
  G.hud.toast(text, 4.5);
  return true;
}
function setObjective(text) {
  if (S.objective === text) return;
  S.objective = text;
  G.hud.objective(text || null);
}

// ----------------------------------------------------------------------------- siting
function siteTooClose(pos) {
  for (let i = 0; i < used.length; i++) {
    const u = used[i].pos;
    if (Math.hypot(u.x - pos.x, u.z - pos.z) < 60) return true;
  }
  return false;
}
/** Windmill for the next giant: the mill most nearly straight ahead, else any free mill nearby, else a hilltop. */
function pickSite(game) {
  const p = game.player, sites = game.world.windmillSites || [];
  const px = p.pos.x, pz = p.pos.z;
  let best = null, bestScore = Infinity;
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    if (!s || !s.pos || s.claimed || s.ruined || siteTooClose(s.pos)) continue;
    const dx = s.pos.x - px, dz = s.pos.z - pz, d = Math.hypot(dx, dz);
    if (d < 170 || d > 430) continue;
    const off = Math.abs(wrapAngle(Math.atan2(dx, dz) - p.yaw));
    if (off < 1.222 && off < bestScore) { best = s; bestScore = off; }     // within +-70 degrees
  }
  if (best) return best;
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    if (!s || !s.pos || s.claimed || s.ruined || siteTooClose(s.pos)) continue;
    const d = Math.hypot(s.pos.x - px, s.pos.z - pz);
    if (d > 60 && d < 600 && d < bestScore) { best = s; bestScore = d; }
  }
  if (best) return best;
  // no mill available: seat the giant on a rise ahead, fanning extra giants out sideways
  const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw), k = used.length;
  const side = k === 0 ? 0 : (k % 2 ? 1 : -1) * 130 * Math.ceil(k / 2);
  const top = game.world.findHilltop(px + fx * 260 + fz * side, pz + fz * 260 - fx * side, 90);
  return { pos: new THREE.Vector3(top.x, top.y, top.z) };
}
/** Flattest of a few candidate points around a spot `dist` metres ahead (room for an army). */
function flatSpotAhead(game, dist) {
  const p = game.player, w = game.world;
  const cx = p.pos.x + Math.sin(p.yaw) * dist, cz = p.pos.z + Math.cos(p.yaw) * dist;
  let bx = cx, bz = cz, bestN = -1;
  for (let i = 0; i < 9; i++) {
    const a = i * 2.399963, r = i === 0 ? 0 : 22 + i * 6;        // golden-angle spiral
    const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
    const ny = w.normalAt(x, z, _pos).y;
    if (ny > bestN) { bestN = ny; bx = x; bz = z; }
  }
  return new THREE.Vector3(bx, w.heightAt(bx, bz), bz);
}
function spawnOne(game, req) {
  if (!game.spawners[req.type]) return null;
  if (req.type === 'giant') {
    const site = pickSite(game);
    used.push(site);
    return game.spawn('giant', { site, tier: req.tier, name: req.name });
  }
  const pos = flatSpotAhead(game, req.ahead || 200);
  return game.spawn(req.type, { pos, count: req.count, tier: req.tier, name: req.name });
}

// ----------------------------------------------------------------------------- flow
function saveProgress(index) {
  if (index <= S.furthest) return;
  S.furthest = index;
  try { localStorage.setItem('dq.chapter', String(index)); } catch (e) { /* storage may be unavailable */ }
}
function clearTargets(game, dispose) {
  for (let i = 0; i < S.tracked.length; i++) {
    const e = S.tracked[i].enemy;
    if (dispose && e) {
      try { if (e.dispose) e.dispose(); } catch (err) { /* owner's problem */ }
      game.removeEnemy(e);
    }
  }
  S.tracked.length = 0;
  S.focus = null; S.focusLabel = '';
  game.hud.marker('target', null, '');
  if (S.bossShown) { game.hud.bossBar(null, 0); S.bossShown = false; }
}
function startChapter(game, index) {
  // silently skip chapters whose cast never loaded
  while (index < ENDLESS && !game.spawners[CHAPTERS[index].needs]) index++;
  index = Math.min(index, ENDLESS);
  S.chapter = index; game.chapter = index;
  S.wave = 0; S.t = 0; S.carded = false; S.phase = 'intro';
  S.pending = null;
  queue.length = 0; S.queueLen = 0;
  saveProgress(index);
}
function chapterWaves(game) {
  if (S.chapter < ENDLESS) return CHAPTERS[S.chapter].waves[S.wave] || null;
  return buildEndlessWave(game, S.endlessWave);
}
function buildEndlessWave(game, n) {
  const sp = game.spawners, out = [];
  const armyTurn = sp.army && n % 3 === 1, rivalTurn = sp.rival && n % 4 === 3;
  if (sp.giant && !(armyTurn && rivalTurn)) {
    const count = Math.min(3, 1 + Math.floor(n / 2)) - (armyTurn || rivalTurn ? 1 : 0);
    const tier = Math.min(3, 1 + Math.floor(n / 3));
    for (let i = 0; i < Math.max(1, count); i++) {
      // the last giant of a full wave is the strongest
      const t = i === count - 1 ? tier : Math.max(0, tier - 1);
      out.push({ type: 'giant', tier: t, name: GIANT_NAMES[(n * 3 + i) % GIANT_NAMES.length] });
    }
  }
  if (armyTurn) out.push({ type: 'army', tier: Math.min(3, 1 + Math.floor(n / 3)), count: Math.min(96, 52 + n * 6), ahead: 230, name: 'The Host of Pentapolin' });
  if (rivalTurn) out.push({ type: 'rival', tier: Math.min(3, 1 + Math.floor(n / 4)), ahead: 150, name: 'The Knight of the Mirrors' });
  if (!out.length && sp.army) out.push({ type: 'army', tier: Math.min(3, 1 + Math.floor(n / 3)), count: Math.min(96, 52 + n * 6), ahead: 230, name: 'The Host of Pentapolin' });
  if (!out.length && sp.rival) out.push({ type: 'rival', tier: Math.min(3, 1 + Math.floor(n / 4)), ahead: 150, name: 'The Knight of the Mirrors' });
  return out;
}
function beginWave(game) {
  const reqs = chapterWaves(game);
  if (!reqs || !reqs.length) {
    if (S.chapter >= ENDLESS) { S.phase = 'waiting'; S.t = 0; setObjective('Ride on — adventure awaits'); return; }
    completeChapter(game);
    return;
  }
  S.pending = reqs; S.phase = 'spawn'; S.t = 0; S.siteWait = 0;
}
function spawnWave(game) {
  const reqs = S.pending;
  S.pending = null;
  used.length = 0;
  S.tracked.length = 0;
  for (let i = 0; i < reqs.length; i++) {
    const e = spawnOne(game, reqs[i]);
    if (e) S.tracked.push({ enemy: e, req: reqs[i], woke: false, staggered: false, forceKill: -1 });
  }
  used.length = 0;
  S.wavesStarted++;
  S.farTimer = 0; S.markerT = 0; S.checkT = 0;
  game.events.emit('wave:start', { index: S.chapter >= ENDLESS ? S.endlessWave : S.wave, count: S.tracked.length });
  if (!S.tracked.length) {
    // nothing could be spawned: advance (endless waits and retries so it cannot spin)
    if (S.chapter >= ENDLESS) { S.phase = 'waiting'; S.t = 0; }
    else advanceWave(game);
    return;
  }
  S.phase = 'wave'; S.t = 0;
  if (S.chapter >= ENDLESS) {
    S.scoreMult = 1 + S.endlessWave * 0.25;
    setObjective('Wave ' + (S.endlessWave + 1) + ' — ride them down');
    if (S.endlessWave > 0 && S.endlessWave % 3 === 0) {
      game.hud.chapterCard('WAVE ' + (S.endlessWave + 1), ENDLESS_CARDS[(S.endlessWave / 3 - 1) % ENDLESS_CARDS.length], 3.5);
      game.audio.play('chapter', { volume: 0.7 });
    }
  } else {
    setObjective(CHAPTERS[S.chapter].objective);
  }
}
function onWaveClear(game) {
  const waveIdx = S.chapter >= ENDLESS ? S.endlessWave : S.wave;
  clearTargets(game, false);
  S.phase = 'calm'; S.t = 0;
  game.world.madnessBase = 0;
  const p = game.player;
  if (p.alive) p.heal(S.chapter >= ENDLESS ? 25 : 35);
  game.hud.toast('The vision fades…', 3.5);
  game.addScore(Math.round(500 * (1 + waveIdx * 0.5) * S.scoreMult), null, 'WAVE CLEARED');
  setObjective('');
  queue.length = 0;                     // drop any scripted lines the fight outran
  say(SANCHO, draw('calm'), 1);
}
function advanceWave(game) {
  if (S.chapter >= ENDLESS) { S.endlessWave++; beginWave(game); return; }
  S.wave++;
  if (S.wave < CHAPTERS[S.chapter].waves.length) beginWave(game);
  else completeChapter(game);
}
function completeChapter(game) {
  const index = S.chapter;
  game.events.emit('chapter:complete', { index });
  game.audio.play('victory', { volume: 0.8 });
  startChapter(game, index + 1);
}
function resetRun(game, chapter) {
  S.active = true;
  S.tracked.length = 0;                 // startRun already disposed every enemy
  S.focus = null; S.focusLabel = ''; S.bossShown = false; S.objective = '';
  S.endlessWave = 0; S.wavesStarted = 0; S.scoreMult = 1;
  S.farTimer = 0; S.anyAwake = false;
  S.sayCd = 1.6; S.hintCd = 3; S.lastLine = '';
  S.wantShieldHint = false; S.firstHitSaid = false; S.lowHpSaid = false;
  S.proverbT = 38 + rng() * 12; S.idleT = 0;
  if (!chapter) S.hints = {};          // a fresh campaign teaches again; a retry does not nag
  game.world.madnessBase = 0;
  game.hud.marker('target', null, '');
  game.hud.bossBar(null, 0);
  game.hud.objective(null);
  startChapter(game, clamp(chapter | 0, 0, ENDLESS));
}

// ----------------------------------------------------------------------------- per-frame pieces
function updateIntro(game) {
  if (!S.carded && S.t >= 0.6) {
    S.carded = true;
    if (S.chapter < ENDLESS) {
      const c = CHAPTERS[S.chapter];
      game.hud.chapterCard(c.title, c.subtitle, 4.5);
      game.events.emit('chapter:start', { index: S.chapter, title: c.title, subtitle: c.subtitle });
      S.sayCd = Math.max(S.sayCd, 2.2);
      for (let i = 0; i < c.lines.length; i++) say(c.lines[i][0], c.lines[i][1], 1, SCRIPT_GAP);
      setObjective(c.objective);
    } else {
      game.hud.chapterCard('THE ROAD GOES EVER ON', 'Endless adventures', 4.5);
      game.events.emit('chapter:start', { index: ENDLESS, title: 'THE ROAD GOES EVER ON', subtitle: 'Endless adventures' });
      say(DQ, 'Onward, Sancho! While one giant yet walks the earth, my arm shall know no rest!', 1);
    }
    // (audio.js plays the 'chapter' sting itself on 'chapter:start' — playing it here too doubled it)
  }
  if (S.t >= 1.0) beginWave(game);
}

function updateTargets(dt, game) {
  const p = game.player;
  let nearest = null, nearD = Infinity, awake = false, alive = 0;
  for (let i = 0; i < S.tracked.length; i++) {
    const tr = S.tracked[i], e = tr.enemy;
    if (tr.forceKill >= 0 && e.alive) {
      tr.forceKill -= dt;
      if (tr.forceKill < 0) game.killEnemy(e);          // owner never finished the debug kill
    }
    if (!e.alive) continue;
    alive++;
    const m = e.madness || 0;
    if (m > AWAKE) awake = true;
    const d = Math.hypot(e.pos.x - p.pos.x, e.pos.z - p.pos.z);
    if (d < nearD) { nearD = d; nearest = e; }
    if (!tr.woke && m > 0.5) {
      tr.woke = true;
      say(DQ, draw('dqWake'), 0);
      if (e.type === 'giant') setObjective('Fell the giant — strike its ankles');
    }
    if (e.staggered && !tr.staggered) say(SANCHO, draw('stagger'), 2);
    tr.staggered = !!e.staggered;
  }
  S.anyAwake = awake;

  // contextual one-time hints (the cooldown in hint() keeps them >= 6 s apart)
  if (nearest) {
    const m = nearest.madness || 0;
    if (nearest.staggered) hint('heart', 'It kneels — charge the burning heart!');
    else if (m > 0.5 && nearest.type === 'giant') hint('ankles', 'Strike the glowing ankles at a full gallop');
    else if (nearD < 150) hint('lance', 'Hold LANCE to couch your lance');
    else if (!game.chapter && nearD < 900) hint('steer', game.quality.mobile ? 'Drag the left side of the screen to steer' : 'Steer with A / D or the arrow keys');
    if (S.hints.lance && p.stamina > 0.5 && nearD < 320) hint('spur', 'SPUR for a shattering charge');
  }
  if (S.wantShieldHint && hint('shield', 'Raise your SHIELD against blows')) S.wantShieldHint = false;

  // objective marker follows the nearest living target; the label gives way to its name as it wakes
  S.markerT -= dt;
  if (nearest) {
    const m = nearest.madness || 0;
    const named = m > 0.5;
    if (nearest !== S.focus || named !== S.focusNamed) {
      // label strings are built only when the target or its waking state changes (no per-frame garbage)
      S.focus = nearest; S.focusNamed = named; S.markerT = 0;
      S.focusLabel = named ? String(nearest.name || 'GIANT').toUpperCase()
        : nearest.type === 'giant' ? 'WINDMILL' : nearest.type === 'rival' ? 'A KNIGHT' : 'DUST CLOUD';
    }
    game.hud.marker('target', nearest.pos, S.focusLabel);   // every frame: hud.js copies the position, so a throttle makes the marker lag a moving foe
    if (m > 0.5 && nearest.maxHp > 0 && nearest.type !== 'rival') {   // rival.js drives its own bar
      game.hud.bossBar(nearest.name || '', clamp(nearest.hp / nearest.maxHp, 0, 1));
      S.bossShown = true;
    } else if (S.bossShown) { game.hud.bossBar(null, 0); S.bossShown = false; }
  }

  // strayed far from every target: re-site the ones still asleep ahead of the rider
  if (alive > 0 && nearD > 900) {
    S.farTimer += dt;
    if (S.farTimer > 4) { S.farTimer = 0; resite(game); }
  } else S.farTimer = 0;

  // wave completion, checked a few times a second
  S.checkT -= dt;
  if (S.checkT <= 0) {
    S.checkT = 0.25;
    let done = true;
    for (let i = 0; i < S.tracked.length; i++) {
      const e = S.tracked[i].enemy;
      if (e.alive && game.enemies.indexOf(e) >= 0) { done = false; break; }
    }
    if (done) onWaveClear(game);
  }
}
function resite(game) {
  used.length = 0;
  for (let i = S.tracked.length - 1; i >= 0; i--) {
    const tr = S.tracked[i], e = tr.enemy;
    if (!e.alive || (e.madness || 0) > AWAKE) continue;
    try { if (e.dispose) e.dispose(); } catch (err) { /* owner's problem */ }
    game.removeEnemy(e);
    const fresh = spawnOne(game, tr.req);
    if (fresh) { tr.enemy = fresh; tr.woke = false; tr.staggered = false; tr.forceKill = -1; }
    else S.tracked.splice(i, 1);
  }
  used.length = 0;
  S.focus = null; S.markerT = 0;
}

// ----------------------------------------------------------------------------- events
function onLanceHit(ev) {
  if (!S.active || !ev || ev.killed) return;
  if (!S.firstHitSaid) { S.firstHitSaid = true; say(SANCHO, draw('firstHit'), 2); }
  else if (ev.crit && rng() < 0.35) say(SANCHO, draw('firstHit'), 0);
}
function onHurt(ev) {
  if (!S.active) return;
  const p = G.player;
  if (ev && !ev.blocked && !S.hints.shield) S.wantShieldHint = true;
  if (p.alive && p.hp < p.maxHp * 0.35 && !S.lowHpSaid) { S.lowHpSaid = true; say(SANCHO, draw('lowHp'), 2); }
}
function onEnemyDeath(ev) {
  if (!S.active || !ev || !ev.enemy) return;
  const e = ev.enemy;
  let ours = e.type === 'giant' || e.type === 'rival' || e.isBoss;
  for (let i = 0; i < S.tracked.length && !ours; i++) ours = S.tracked[i].enemy === e;
  if (!ours) return;                       // rank-and-file sheep and soldiers do not earn a speech each
  if (S.sayCd > LINE_GAP - 1.5) return;    // two giants falling together share one line
  if (rng() < 0.5) say(DQ, draw('dqKill'), 2);
  else say(SANCHO, draw('kill'), 2);
}

// ----------------------------------------------------------------------------- debug hooks
function skipWave() {
  if (!G) return 0;
  let n = 0;
  if (S.phase === 'intro' || S.phase === 'spawn') { S.t = 10; S.siteWait = 10; }
  if (S.phase === 'calm') S.t = CALM_SECONDS;
  for (let i = 0; i < S.tracked.length; i++) {
    const tr = S.tracked[i], e = tr.enemy;
    if (!e.alive) continue;
    n++;
    try { if (e.takeHit) e.takeHit({ damage: 1e9, point: e.pos, weakPoint: null, speed: 20, dir: _pos.set(0, 0, 1) }); } catch (err) { /* fall through to killEnemy */ }
    if (e.alive && e.hp > 0) G.killEnemy(e);
    else if (e.alive) tr.forceKill = 0.5;            // give the owner a moment to run its own death
  }
  return n;
}
function gotoChapter(n) {
  if (!G) return;
  if (G.state !== 'playing') { G.startRun(clamp(n | 0, 0, ENDLESS)); return; }
  clearTargets(G, true);
  G.world.madnessBase = 0;
  startChapter(G, clamp(n | 0, 0, ENDLESS));
}

// ----------------------------------------------------------------------------- module
export default {
  name: 'director',

  init(game) {
    G = game;
    rng = mulberry32((game.world.seed | 0) ^ 0x5a17);
    try { S.furthest = clamp(parseInt(localStorage.getItem('dq.chapter') || '0', 10) || 0, 0, ENDLESS); } catch (e) { S.furthest = 0; }
    const ev = game.events;
    ev.on('run:start', (e) => resetRun(game, e && e.chapter ? e.chapter : 0));
    ev.on('lance:hit', onLanceHit);
    ev.on('lance:shatter', () => { if (S.active) say(SANCHO, draw('shatter'), 2); });
    ev.on('player:hurt', onHurt);
    ev.on('player:death', () => { if (S.active) { queue.length = 0; say(SANCHO, draw('death'), 2); } });
    ev.on('enemy:death', onEnemyDeath);
    game.debug.director = S;
    game.debug.skipWave = skipWave;
    game.debug.gotoChapter = gotoChapter;
  },

  update(dt, game) {
    if (game.state !== 'playing') {
      // with no HUD loaded nobody else can start or retry a run
      if (!game.modules.hud) {
        if (game.state === 'title' && game.input.any) game.startRun(0);
        else if (game.state === 'dead') {
          S.idleT += game.rawDt;
          if (S.idleT > 2 && game.input.any) { S.idleT = 0; game.startRun(game.chapter); }
        }
      }
      return;
    }
    if (!S.active || dt <= 0) return;
    S.idleT = 0;
    S.t += dt;
    S.hintCd -= dt;

    // dialogue pump: one line at a time, spaced out
    S.sayCd -= dt;
    if (S.sayCd <= 0 && queue.length) {
      const l = queue.shift();
      S.queueLen = queue.length;
      show(l.speaker, l.text, l.gap);
    }

    const p = game.player;
    if (S.lowHpSaid && p.hp > p.maxHp * 0.5) S.lowHpSaid = false;

    switch (S.phase) {
      case 'intro': updateIntro(game); break;
      case 'spawn': {
        // give windmill.js up to a second of game time to plant its mills before falling back to bare hills
        S.siteWait += dt;
        const sites = game.world.windmillSites;
        if ((sites && sites.length) || S.siteWait >= 1 || !game.spawners.giant) spawnWave(game);
        break;
      }
      case 'wave': updateTargets(dt, game); break;
      case 'calm': if (S.t >= CALM_SECONDS) advanceWave(game); break;
      case 'waiting': if (S.t >= 3) beginWave(game); break;
      default: break;
    }

    game.world.madnessBase = S.phase === 'wave' && S.anyAwake ? 0.12 : 0;

    // Sancho fills the quiet miles with proverbs
    if (S.anyAwake && S.phase === 'wave') S.proverbT = Math.max(S.proverbT, 20);
    else {
      S.proverbT -= dt;
      if (S.proverbT <= 0 && !queue.length && S.sayCd <= 0) {
        S.proverbT = 35 + rng() * 15;
        say(SANCHO, draw('proverb'), 0);
      }
    }
  },
};
