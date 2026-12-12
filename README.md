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

Vite opens the live-reload editor at [/](http://127.0.0.1:5173/). Built preview also serves the editor at `/`. Both Vite servers redirect older `/playground`, `/playground/`, and `/playground/index.html` share links to the root, preserving the query and fragment. If you serve `dist/` on another static host, configure the same redirects to support older links there.

Choose a preset or New sketch, then use **Run** for the selected range or current cue. Use Ctrl+Shift+Enter to run the whole buffer. A link from **Copy link** opens with the draft loaded for review. Select Run to execute it.

The editor runs locally with no account, site checkout, or API. Some presets fetch attributed upstream assets or load external sketches. The editor uses WebGPU when available and supports WebGL 2. Add `?backend=webgl2` to force WebGL 2.

Run `git submodule update --init` if you cloned without the engine or changed branches. The engine is pinned as source because the editor uses internal scene and output primitives. Install dependencies at the Playground root.

The standalone document is `src/index.html` and its entry is `src/standalone/main.js`. The editor library lives in `src/editor/`, with its cue and scene runtime in `src/playground/` and presets in `src/presets/`. Vite serves `public/assets/` directly for local development.

## Send an output to a hosted extension

The optional third argument to `initExtension` binds one Triode output. The local extension server must allow cross-origin requests for its scripts and assets because the iframe has an opaque origin.

```js
await s0.initExtension('http://127.0.0.1:8773/image-palette/', () => ({ swatchCount: 5 }), { input: o1 });
solid(1, 0.2, 0.1).out(o1);
src(s0).out(o0);
render(o0);
```

A bound extension acknowledges its port before the cue commits. The source starts transparent, then receives the first rendered result after the cue publishes its output. The host samples only the bound output, independently of `render()`. A stalled or failed connection reports a Media error and retains its last completed texture. Running the cue again reconnects it.

The host captures display-encoded sRGB RGBA8 pixels in top-left row order, with straight alpha and channels clamped to the byte range. Input bitmaps preserve aspect ratio, with a longest side of at most 256 pixels. The host starts at most 10 requests per second, keeps one capture or render in flight, and skips intermediate frames while busy.

The extension runs inside an opaque sandboxed iframe. The host transfers a scoped `MessagePort` in a `triode-extension-connect` message. For a bound output, the message also includes `input: true`, and the extension sends `{ type: 'ready' }` on the port. The render request is `{ type: 'render', parameters, input?, requestId? }`. Parameters remain scalar. A bound request transfers one `ImageBitmap` to the extension, which owns and closes it. Reply with `{ type: 'frame', bitmap, requestId }` and transfer the returned bitmap, or send `{ type: 'error', message, requestId }`. Echo the ID when present. The host closes reply bitmaps after use, and requires a stable returned frame size after the first result.

Calls that omit the input use the same render exchange with scalar parameters and no input or request ID. They prepare the first returned frame before cue publication and request updates when parameters change.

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

## Mount the editor in another document

Pin this repository and its engine submodule, install the locked dependencies, and bundle the [source entry](src/editor/index.js) with Vite. Give the editor an empty, connected element in the host's document.

```js
import { mountEditor } from "./editor/index.js";

const editor = mountEditor(document.querySelector("main"), {
  draft: { preset: "textured-box-jsx" },
  assetBase: new URL(".", document.baseURI),
  onTitleChange: (title) => { document.title = title; },
});
await editor.ready;
// Call await editor.dispose() before replacing the mounted view.
```

- `ready` settles after renderer setup. The status UI and optional `onStatus({ text, error })` report failures. `dispose()` waits for pending setup and clears the mount. Use one editor per document.
- `loadDraft({ preset, newSketch, source, params, review, entry })` sets editor inputs. A source override, even an empty string, loads for review. Parameters can be an object or serialized JSON. Supply `entry` as a stable draft identity when tracking draft history.
- `draftSnapshot()` exposes the source, nullable share-code and parameter overrides, and review and dirty flags. `onDraftChange(draft, { persist })` reports revisions and tells the host when to sync its URL or persistence. Hosts may intercept preset, reset, copy-link, and renderer-retry requests.
- Hosts supply `assetBase` for example stills, `referenceBase` for docs and archive demos, `sourceTreeUrl` for pinned source links, and `threejsLicense` for the local MIT notice. `setArchiveLinks({ legacy, glsl, glslLabel })` lets the host attach current draft state to those destinations.
- The hosted renderer opts into `requireTrustedRun`, `waitForSnapshot`, and presentation mode as appropriate. The editor supports `applySnapshot` and `selectSnapshot` for saved revisions, `revisionSnapshot()` for persistence, and `previewRevision()` inside the host's frame capture workflow.

The site authors its renderer document and bridges the library to the Gallery and account shell. The standalone host and site can both use the [draft URL codec](src/shared/draft-url.js) and [browser history adapter](src/shared/draft-history.js). Each host owns its own navigation and document-level behavior.

[License](LICENSE) · [Notices](NOTICE)
