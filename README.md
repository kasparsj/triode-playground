# Triode Playground

Triode's standalone JSX sketch editor renders Hydra-style signals and Three.js scenes on the pinned [Triode engine](https://github.com/kasparsj/triode). The [public gallery](https://triode.live/) hosts historical demos and community features.

## Run locally

Use Node.js 22.13 or later.

```sh
git clone --recurse-submodules https://github.com/kasparsj/triode-playground.git
cd triode-playground
npm ci
npm run dev
```

Vite opens the live-reload editor at [/playground/](http://127.0.0.1:5173/playground/). The root URL Vite prints redirects to the editor.

Choose a preset or New sketch, then use **Run** for the selected range or current cue. Use Ctrl+Shift+Enter to run the whole buffer. A link from **Copy link** opens with the draft loaded for review. Select Run to execute it.

The editor runs locally with no account, site checkout, or API. Some presets fetch attributed upstream assets or load external sketches. The editor uses WebGPU when available and supports WebGL 2. Add `?backend=webgl2` to force WebGL 2.

Run `git submodule update --init` if you cloned without the engine or changed branches. The engine is pinned as source because the editor uses internal scene and output primitives. Install dependencies at the Playground root.

The editor and scene runtime live in `src/playground/`, examples in `src/presets/`, and shared helpers and the hosted renderer bridge in `src/shared/`. Vite serves `public/assets/` directly for local development.

## Verify

```sh
npm test
npm run migrate:check-live-keys
npm run build
npm start -- --port 8772
```

In another terminal, with Playwright Chromium installed:

```sh
npx playwright install chromium
npm run test:browser
```

The targeted browser suite uses Playwright Chromium with WebGL 2 for the preset and capture regressions. For extended editor coverage, run `node scripts/smoke/browser-playground-editor.mjs`. The extended editor and preset recovery scripts default to installed Chrome when run directly. Set `TRIODE_PLAYGROUND_URL` for a different loopback server and use `--firefox` with Playwright Firefox to exercise WebGL 2. Pass `--require-webgpu` to the renderer recovery script on hosts where the selected browser supports WebGPU. The site repository verifies gallery navigation, historical demos and the hosted renderer bridge.

## Hosted integration

The site checks this repository out at an exact commit and runs `npm ci` here. `node scripts/build.mjs --hosted <output-directory>` writes the editor document and its hashed assets. The site adds its shell, serves the bundle at its renderer origin, and supplies its origin metadata, routes and policies. The editor footer identifies the exact Playground and runtime engine revisions.

[License](LICENSE) · [Notices](NOTICE)
