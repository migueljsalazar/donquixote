# Don Quixote — The Giants of La Mancha

A cinematic 3D jousting game for the phone browser. You are Don Quixote on Rocinante,
riding the golden plain of La Mancha at sunset. The windmills on the hills are only
windmills — until you ride close and the knight's madness turns them into colossal giants.

**Play:** open `index.html` from any static web server (no build step). On iPhone it runs in
Safari in portrait or landscape; use *Share → Add to Home Screen* for full-screen play.

```
npm install        # only needed for the dev tools below
npm start          # http://127.0.0.1:8080
```

## Deploying

`wrangler.jsonc` serves this folder on Cloudflare as static files, with no build step:

```
npx wrangler deploy
```

Only the paths listed in `.assetsignore` are public. A new file the game loads from outside `src/`
or `vendor/` has to be added there.

## Controls

| | Touch | Keyboard |
|---|---|---|
| Steer / pace | left thumb stick | A/D, W/S or arrows |
| Couch the lance (hold) | LANCE | Space |
| Spur to a sprint (hold) | SPUR | Shift |
| Raise the shield (hold) | SHIELD | F |
| Pause | top-right button | Esc |

A lance strike is as strong as your speed squared, so hit at a full gallop. Break both of a
giant's glowing ankles to bring it to its knees, then charge the burning heart. A lance can
shatter — ride to Sancho for another.

## How it is built

Plain ES modules and three.js (vendored in `vendor/`), no bundler. `src/game.js` holds the
shared game context and the contract every module follows; `src/main.js` loads each module
with a guarded dynamic import, so a missing or broken module falls back instead of taking
the game down. All models, textures, effects, sound and music are generated in code.

`node tools/smoke.mjs` runs the game headlessly (Playwright + software WebGL), advances the
simulation deterministically and writes screenshots plus a JSON report.

Text adapted from *Don Quixote* by Miguel de Cervantes (1605/1615), John Ormsby's translation (public domain).
