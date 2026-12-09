import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { installStageEvidence, visibleStageScreenshot } from "./browser-stage-evidence.mjs";

const url = new URL(process.env.TRIODE_PLAYGROUND_URL ?? "http://127.0.0.1:8773/");
const directory = process.env.TRIODE_TIMING_OUTPUT ?? ".omx/evidence/edit-timing";
const backend = url.searchParams.get("backend") === "webgl2" ? "webgl2" : "webgpu";
const red = "solid(1, 0, 0)";
const green = "solid(0, 1, 0)";
const scene = (color) => `const ball = React.createRef();
renderScene(<>
  <mesh ref={ball}><boxGeometry /><TriodeMaterial signal={${color}} /></mesh>
  <Spin target={ball} y={0.45} />
</>, o2, { clearAlpha: 0 });`;
const setup = (color) => `osc(8, 0.15).color(0.05, 0.10, 0.55).out(o1);
${scene(color)}
src(o1).layer(src(o2)).out(o0);
render(o0);`;
const marker = "shape(4, 0.14, 0.01).scrollX(-0.39)";
const composite = "src(o1).layer(src(o2))";
const seed = `${composite}.layer(solid(1, 1, 0).mask(${marker})).out(o0);`;
const feedback = `${composite}.layer(src(o0).mask(${marker}).mult(solid(1, 1, 1, 0.995))).out(o0);`;
const noFeedback = `${composite}.out(o0);`;
const cachedSampler = `renderScene(<mesh>
  <boxGeometry /><TriodeMaterial mipmappedSource={o1} />
</mesh>, o2, { clearAlpha: 0, staticScene: true });`;
const bad = `${scene(green)}
await window.holdTimingCue();
throw new Error("Rejected timing cue");`;
const samplePoints = [0.5, 0.89, 0.74];
const log = { backend, url: url.href, samplePoints, row: 0.5, blocks: [], lifetime: [],
  fixture: { setup: setup(red), seed, feedback, noFeedback, bad, cachedSampler, red: scene(red), green: scene(green) } };
await mkdir(directory, { recursive: true });

function installProbe([centerX, markerX, controlX]) {
  const allocations = new Map();
  const ledger = [];
  const callbacks = new Set();
  const listeners = [];
  let deliveredCallbacks = 0;
  let deliveredStageResizes = 0;
  let detachedStageObservers = 0;
  const stageObservers = new Set();
  const observeType = /^(resize|keydown|keyup|click|wheel|mousedown|mouseup|mousemove|pointerdown|pointerup|pointermove|pointercancel|webglcontextlost|webglcontextrestored)$/;
  const originalAdd = EventTarget.prototype.addEventListener;
  const originalRemove = EventTarget.prototype.removeEventListener;
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const captureOf = (options) => typeof options === "boolean" ? options : Boolean(options?.capture);
  const appStack = () => /\/assets\/[^/\s)]+\.js/.test(new Error().stack ?? "");
  window.requestAnimationFrame = (callback) => {
    const owned = appStack();
    const id = request((time) => {
      callbacks.delete(id);
      if (owned) deliveredCallbacks++;
      callback(time);
    });
    if (owned) callbacks.add(id);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    callbacks.delete(id);
    return cancel(id);
  };
  function forget(target, type, callback, capture) {
    const index = listeners.findIndex((entry) => entry.target === target && entry.type === type
      && entry.callback === callback && entry.capture === capture);
    if (index >= 0) listeners.splice(index, 1);
  }
  EventTarget.prototype.addEventListener = function (type, callback, options) {
    const capture = captureOf(options);
    if (observeType.test(type) && (this === window || this === document || this.id === "playground-canvas")
      && !options?.signal?.aborted && appStack()
      && !listeners.some((entry) => entry.target === this && entry.type === type
        && entry.callback === callback && entry.capture === capture)) {
      listeners.push({ target: this, type, callback, capture });
      if (options?.signal) originalAdd.call(options.signal, "abort", () => forget(this, type, callback, capture));
    }
    return originalAdd.call(this, type, callback, options);
  };
  EventTarget.prototype.removeEventListener = function (type, callback, options) {
    forget(this, type, callback, captureOf(options));
    return originalRemove.call(this, type, callback, options);
  };
  window.ResizeObserver = class extends window.ResizeObserver {
    constructor(callback) {
      super((records, observer) => {
        if (this.observedStage) deliveredStageResizes++;
        callback(records, observer);
      });
    }
    observe(target, ...args) {
      if (target.id === "stage-frame" && appStack()) {
        this.observedStage = true;
        stageObservers.add(this);
      }
      return super.observe(target, ...args);
    }
    disconnect() {
      const result = super.disconnect();
      if (stageObservers.delete(this)) detachedStageObservers++;
      return result;
    }
  };

  let trace;
  let previous;
  let nextInput;
  let frame = 0;
  originalAdd.call(window, "keydown", (event) => {
    if (!trace || !event.isTrusted || event.target.id !== "code-editor"
      || event.key !== "Enter" || !event.ctrlKey || !event.shiftKey || event.altKey) return;
    nextInput = {
      at: performance.now(), source: event.target.value, range: [0, event.target.value.length],
      priorScene: previous?.scene?.commit,
    };
    trace.inputs.push(nextInput);
  }, { capture: true });
  window.holdTimingCue = () => new Promise((resolve) => {
    const preparedAt = performance.now();
    const gate = { preparedAt, scheduledAt: preparedAt + 250 };
    trace.gates.push(gate);
    function release() {
      const remaining = gate.scheduledAt - performance.now();
      if (remaining > 0) {
        setTimeout(release, Math.ceil(remaining));
        return;
      }
      gate.releasedAt = performance.now();
      resolve();
    }
    setTimeout(release, 250);
  });

  window.observeTriodePlayground = (runtime, host, scheduled, { DataUtils }) => {
    const { canvas, renderer, presentation } = runtime;
    const { stageRow, outputRow, outputY, createCanvasReader, exposedStage, witnessDraw } = window.stageEvidence;
    const reader = createCanvasReader(renderer, canvas, 12);
    const history = runtime.o.flatMap(({ history: { read, write } }) => [read, write]);
    const historyIds = new Set(history.map((target) => target.texture.uuid));
    const textureOwners = new WeakMap();
    const gpuTextures = new Set();
    const supplies = new WeakMap();
    const wrappedPasses = new WeakSet();
    const observedCaches = new Set();
    const samplerBlits = new Set();
    const targetPrototype = Object.getPrototypeOf(history[0]);
    const resizing = new WeakSet();
    const setSize = targetPrototype.setSize;
    targetPrototype.setSize = function (...args) {
      resizing.add(this);
      try { return setSize.apply(this, args); }
      finally { resizing.delete(this); }
    };
    function watch(target) {
      if (!target || !target.texture || !target.addEventListener) return;
      const id = target.texture.uuid;
      if (allocations.has(id)) return;
      const kind = historyIds.has(id) ? "history" : target.texture.generateMipmaps ? "sampler-target" : "transient";
      allocations.set(id, kind);
      textureOwners.set(target.texture, target);
      ledger.push({ id, kind, event: "acquired", mipmapped: target.texture.generateMipmaps, at: performance.now() });
      const release = () => {
        ledger.push({ id, kind, event: resizing.has(target) ? "backing-resize" : "released", at: performance.now() });
        if (resizing.has(target)) return;
        target.removeEventListener("dispose", release);
        allocations.delete(id);
      };
      target.addEventListener("dispose", release);
    }
    history.forEach(watch);
    const clone = targetPrototype.clone;
    targetPrototype.clone = function (...args) {
      const result = clone.apply(this, args);
      watch(result);
      return result;
    };
    for (const method of ["initRenderTarget", "setRenderTarget"]) {
      const original = renderer[method];
      renderer[method] = function (target, ...args) {
        watch(target);
        return original.call(this, target, ...args);
      };
    }
    const render = renderer.render.bind(renderer);
    renderer.render = (object, ...args) => {
      const target = renderer.getRenderTarget();
      const material = object.isQuadMesh && target?.texture.generateMipmaps ? object.material : undefined;
      if (material && !samplerBlits.has(material.uuid)) {
        const id = material.uuid;
        samplerBlits.add(id);
        ledger.push({ id, target: target.texture.uuid, kind: "sampler-blit", event: "acquired", at: performance.now() });
        const release = () => {
          samplerBlits.delete(id);
          material.removeEventListener("dispose", release);
          ledger.push({ id, kind: "sampler-blit", event: "released", at: performance.now() });
        };
        material.addEventListener("dispose", release);
      }
      return render(object, ...args);
    };
    const lifecycle = [];
    const backend = renderer.backend;
    const context = renderer.getContext();
    const canvasTarget = renderer.getCanvasTarget();
    let measuringStage = false;
    let completedSubmissions = 0;
    let offscreenSubmissions = 0;
    const otherSubmissions = { clear: 0, copyTextureToTexture: 0, copyFramebufferToTexture: 0 };
    for (const method of Object.keys(otherSubmissions)) {
      const original = backend[method].bind(backend);
      backend[method] = (...args) => {
        const result = original(...args);
        if (method === "copyTextureToTexture") {
          const [source, destination] = args;
          const receipt = supplies.get(source);
          if (receipt) supplies.set(destination, receipt);
          else supplies.delete(destination);
        }
        otherSubmissions[method]++;
        return result;
      };
    }
    const finishRender = backend.finishRender.bind(backend);
    backend.finishRender = (...args) => {
      const result = finishRender(...args);
      if (measuringStage && renderer.getRenderTarget() === null) completedSubmissions++;
      else offscreenSubmissions++;
      return result;
    };
    const createTexture = backend.createTexture.bind(backend);
    backend.createTexture = (texture, ...args) => {
      const result = createTexture(texture, ...args);
      if (textureOwners.has(texture)) {
        gpuTextures.add(texture.uuid);
        ledger.push({ id: texture.uuid, event: "gpu-texture-created", at: performance.now() });
      }
      return result;
    };
    const destroyTexture = backend.destroyTexture.bind(backend);
    backend.destroyTexture = (texture, ...args) => {
      const result = destroyTexture(texture, ...args);
      supplies.delete(texture);
      if (gpuTextures.delete(texture?.uuid)) {
        const event = resizing.has(textureOwners.get(texture)) ? "gpu-backing-resize" : "gpu-texture-released";
        ledger.push({ id: texture.uuid, event, at: performance.now() });
      }
      return result;
    };
    const detach = backend.destroyCanvasTarget.bind(backend);
    backend.destroyCanvasTarget = (target) => {
      const result = detach(target);
      if (target === canvasTarget) lifecycle.push({ event: "canvas-target-destroy-returned", at: performance.now() });
      return result;
    };
    const disposeBackend = backend.dispose.bind(backend);
    backend.dispose = async (...args) => {
      const result = await disposeBackend(...args);
      lifecycle.push({ event: "backend-dispose-resolved", at: performance.now() });
      return result;
    };
    const disposeRenderer = renderer.dispose.bind(renderer);
    renderer.dispose = async (...args) => {
      const result = await disposeRenderer(...args);
      lifecycle.push({ event: "renderer-dispose-resolved", at: performance.now() });
      return result;
    };
    for (const [name, utility] of [["textures", backend.textureUtils], ["vertex arrays", backend.vertexArrayUtils]]) {
      if (!utility?.dispose) continue;
      const dispose = utility.dispose.bind(utility);
      utility.dispose = (...args) => {
        const result = dispose(...args);
        lifecycle.push({ event: "backend-resource-disposed", name, at: performance.now() });
        return result;
      };
    }
    backend.device?.lost.then(({ reason }) => lifecycle.push({ event: "device-lost", reason, at: performance.now() }));
    originalAdd.call(canvas, "webglcontextlost", () => lifecycle.push({ event: "webglcontextlost", at: performance.now() }));

    const run = host.run;
    host.run = (...args) => {
      const input = nextInput;
      nextInput = undefined;
      return run(...args).then((result) => {
        if (input) Object.assign(input, { result: typeof result === "number" ? result : result.id, event: frame });
        return result;
      }, (error) => {
        if (input) input.rejection = { at: performance.now(), message: error.message };
        throw error;
      });
    };
    new MutationObserver(() => {
      if (trace) trace.status.push({ at: performance.now(), text: document.querySelector("#status").textContent });
    }).observe(document.querySelector("#status"), { childList: true, subtree: true, characterData: true });

    const draw = presentation.draw.bind(presentation);
    let verticalCapture;
    let activeCover;
    function watchComposite() {
      for (const pass of runtime.o[0].passes) {
        if (wrappedPasses.has(pass)) continue;
        wrappedPasses.add(pass);
        const drawPass = pass.draw;
        pass.draw = function (renderer, target, time, view, ...args) {
          const [background, foreground] = [runtime.o[1], runtime.o[2]]
            .map((output) => (view?.histories.get(output) ?? output.history).read);
          const result = drawPass.call(this, renderer, target, time, view, ...args);
          supplies.set(target.texture, { background, foreground });
          return result;
        };
      }
    }
    function point(pixels, fraction) {
      const x = Math.floor(pixels.length / 4 * fraction) * 4;
      return Array.from(pixels.subarray(x, x + 4));
    }
    presentation.draw = (...args) => {
      measuringStage = true;
      const previousSubmissions = completedSubmissions;
      let result;
      try { result = draw(...args); }
      finally { measuringStage = false; }
      const submissions = completedSubmissions - previousSubmissions;
      if (!submissions) return result;
      const event = { frame: ++frame, at: performance.now(), display: args[1].label, submissions };
      previous = event;
      watchComposite();
      activeCover?.remove();
      activeCover = undefined;
      for (const pass of runtime.o[2].passes) {
        const id = pass.cache?.texture.uuid;
        if (id && !observedCaches.has(id)) {
          observedCaches.add(id);
          ledger.push({ id, kind: "scene-cache", event: "installed", at: event.at });
        }
      }
      if (verticalCapture) {
        const { resolve, reject, fractions } = verticalCapture;
        verticalCapture = undefined;
        Promise.all(fractions.map(async (fraction) => {
          const stage = point(new Uint8Array(stageRow(canvas, fraction)), 0.5);
          const { rgba, y } = await outputRow(renderer, args[1], DataUtils.fromHalfFloat, fraction);
          return { fraction, stage, source: point(new Uint8Array(rgba), 0.5), y };
        })).then((rows) => resolve({ ...event, height: canvas.height, rows }), reject);
      }
      if (trace) {
        event.scene = host.inspect(runtime.o[2]);
        event.size = [canvas.width, canvas.height];
        const input = trace.inputs.at(-1);
        if (trace.coverFirst && !trace.coveredFrame && input && event.scene.commit !== input.priorScene) {
          const [red, green, blue, alpha] = point(new Uint8Array(stageRow(canvas)), centerX);
          if (green >= 96 && green - Math.max(red, blue) >= 48 && alpha === 255) {
            activeCover = document.createElement("div");
            activeCover.style.cssText = "position:absolute;inset:0;z-index:2147483646;background:#f0f";
            canvas.parentElement.append(activeCover);
            trace.coveredFrame = event.frame;
          }
        }
        event.exposed = document.querySelector("#stage-fallback").hidden && !canvas.hidden
          && document.visibilityState === "visible" && exposedStage(canvas, [centerX, markerX, controlX]);
        trace.frames.push(event);
        if (trace.pixels) {
          const composite = args[1].history.read.texture;
          const source = supplies.get(composite);
          if (source) event.producers = { composite: composite.uuid,
            foreground: source.foreground.texture.uuid, background: source.background.texture.uuid };
          reader.capture(event, (pixels) => { event.pixels = [centerX, markerX, controlX].map((x) => point(pixels, x)); });
          event.maskPendingBefore = trace.maskQueue.size;
          if (trace.maskQueue.size < 12) {
            const captured = trace;
            const sample = (target, fractions) => {
              const points = fractions.map((fraction) => Math.floor(target.width * fraction));
              const first = Math.min(...points);
              const width = Math.max(...points) - first + 1;
              return renderer.readRenderTargetPixelsAsync(target, first, outputY(renderer, target.height, 0.5), width, 1)
                .then((values) => points.map((point) => {
                  const offset = (point - first) * 4;
                  return Array.from(values.subarray(offset, offset + 4), (value) => Math.round(DataUtils.fromHalfFloat(value) * 255));
                }));
            };
            event.maskRead = "pending";
            const pending = Promise.all([
              sample(source?.foreground ?? runtime.o[2].history.read, [centerX, markerX]),
              sample(source?.background ?? runtime.o[1].history.read, [markerX, centerX, controlX]),
            ])
              .then(([[center, marker], [background, behindCenter, side]]) => {
                event.masks = { center, marker, background, behindCenter, side };
                event.maskRead = "ready";
              }, (error) => { event.maskRead = error.message; })
              .finally(() => { captured.maskQueue.delete(pending); });
            captured.maskQueue.add(pending);
          } else event.maskRead = "capacity";
        }
      }
      witnessDraw(canvas, { frame, at: event.at, display: event.display, commit: host.inspect(runtime.o[2]).commit });
      const gate = trace?.gates.at(-1);
      if (trace?.heldScreenshot && !trace.heldCapture && gate
        && event.at >= gate.preparedAt + 45 && event.at < gate.scheduledAt) {
        const captured = trace;
        captured.heldCapture = window.captureHeldCompositor({ frame: event.frame, commit: event.scene.commit })
          .then((capture) => { captured.heldImage = capture; }, (error) => { captured.heldError = error.message; });
      }
      return result;
    };
    const snapshot = (capture = trace) => {
      if (!capture) return undefined;
      const { maskQueue, heldCapture, ...result } = capture;
      return { ...result, maskPending: maskQueue.size !== 0, reader: reader.stats() };
    };
    window.timingProbe = {
      start({ pixels, heldScreenshot, coverFirst }) {
        trace = { pixels, heldScreenshot, coverFirst, frames: [previous], inputs: [], gates: [], status: [], maskQueue: new Set() };
        return previous?.frame ?? 0;
      },
      async finish() {
        const finished = trace;
        trace = undefined;
        await reader.drain();
        if (finished.maskQueue.size || finished.heldCapture) await Promise.race([
          Promise.all([...finished.maskQueue, finished.heldCapture]), new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
        return snapshot(finished);
      },
      snapshot,
      verticalControl: (fractions) => new Promise((resolve, reject) => { verticalCapture = { fractions, resolve, reject }; }),
      firstAfterRejection() {
        const rejectedAt = trace.inputs[0]?.rejection?.at;
        if (rejectedAt === undefined) return undefined;
        const event = trace.frames.find(({ at }) => at > rejectedAt);
        if (event?.readback === "pending" || event?.maskRead === "pending") return undefined;
        return event;
      },
      disposeReader: () => reader.dispose(),
      firstMatchingScene(color, includeCovered = false) {
        const input = trace.inputs.at(-1);
        if (!input?.result) return undefined;
        for (const event of trace.frames) {
          if (event.at < input.at) continue;
          if (event.readback === "pending") return undefined;
          if (event.readback !== "ready") throw new Error("Missing destination canvas read at frame " + event.frame + ": " + event.readback);
          const exposed = event.exposed || (includeCovered && event.frame === trace.coveredFrame);
          if (!exposed || event.display !== "o0" || event.scene.commit !== input.result || !event.producers) continue;
          if (event.maskRead === "pending") return undefined;
          if (event.maskRead !== "ready") throw new Error("Missing foreground mask at frame " + event.frame + ": " + event.maskRead);
          const matches = ([r, g, b, a]) => {
            const [matching, other] = color === "green" ? [g, r] : [r, g];
            return matching >= 96 && matching - Math.max(other, b) >= 48 && a >= 240;
          };
          const blue = ([r, g, b, a]) => a === 255 && r <= 14 && g <= 27 && b <= 143 && b >= 2 * Math.max(r, g);
          if (event.pixels[0][3] === 255 && matches(event.pixels[0]) && matches(event.masks.center)
            && event.pixels[0].every((value, i) => Math.abs(value - event.masks.center[i]) <= 3)
            && blue(event.masks.behindCenter) && blue(event.masks.side) && blue(event.pixels[2])
            && event.pixels[2].every((value, i) => Math.abs(value - event.masks.side[i]) <= 3)) return event;
        }
      },
      last: () => previous,
      resources: () => ({
        frame, at: performance.now(), dimensions: [canvas.width, canvas.height],
        ownership: { histories: [...allocations].filter(([, kind]) => kind === "history").map(([id]) => id),
          transients: [...allocations].filter(([, kind]) => kind === "transient").map(([id]) => id) },
        rendererMemory: { ...renderer.info.memory }, runningFrame: scheduled() != null,
        pendingCallbacks: [...callbacks], bindings: listeners.map(({ type }) => type),
        deliveredCallbacks, deliveredStageResizes, detachedStageObservers, stageObservers: stageObservers.size,
        disposed: Boolean(runtime._disposed), backend: runtime.rendering,
        liveStageCanvases: document.querySelectorAll("#stage-frame canvas").length,
        lifecycle, canvasMounted: canvas.isConnected, webglContextLost: context.isContextLost?.(),
        backendStillReferencesContext: backend.isWebGLBackend ? backend.gl === context : undefined,
        samplerBlits: [...samplerBlits],
        completedSubmissions, offscreenSubmissions, canvasTargetInBackend: backend.has(canvasTarget),
        otherSubmissions: { ...otherSubmissions },
        liveGpuTextures: [...gpuTextures], outputHookAttached: Boolean(runtime._outputFrameHook),
      }),
      ledger: () => ledger,
    };
  };
}

function rank(values, percentile) {
  const sorted = [...values].sort((a, b) => a - b);
  assert.ok(sorted.length);
  return sorted[Math.ceil(sorted.length * percentile) - 1];
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function intervals(frames) {
  return frames.slice(1).map((current, index) => current.at - frames[index].at);
}

function stats(values) {
  return { median: median(values), p95: rank(values, 0.95), worst: Math.max(...values) };
}

function measurement(trace, from, until) {
  const before = trace.frames.findLastIndex((event) => event.at < from);
  const after = trace.frames.findIndex((event) => event.at > until);
  assert.ok(before >= 0 && after > before, "Both presentation boundaries are required");
  const frames = trace.frames.slice(before, after + 1);
  return { from, until, totalMs: until - from, longestGapMs: Math.max(...intervals(frames)), frames };
}

const browser = await chromium.launch({ channel: "chrome" });
const loadedAssets = [];
let page;
// The stock Overlay editor covers the left half of the stage in the visible page.
const screenshotPoints = [0.53, samplePoints[1], samplePoints[2]];
log.screenshotPoints = screenshotPoints;
log.browser = browser.version();
try {
  log.viewport = { width: 1280, height: 980, dpr: 1 };
  let context;
  let editor;
  let status;
  async function openFreshPage() {
    context = await browser.newContext({ viewport: { width: log.viewport.width, height: log.viewport.height },
      deviceScaleFactor: log.viewport.dpr });
    await context.addInitScript(installStageEvidence);
    await context.addInitScript(installProbe, samplePoints);
    page = await context.newPage();
    await page.exposeFunction("captureHeldCompositor", async (event) => {
      const filename = "rejected-retained-visible-" + event.frame + ".png";
      const shot = await visibleStageScreenshot(page, path.join(directory, filename), screenshotPoints);
      return { ...shot, filename, signal: event };
    });
    page.on("response", (response) => {
      if (!["document", "script", "stylesheet"].includes(response.request().resourceType())) return;
      loadedAssets.push(response.body().then((body) => ({
        url: response.url(), status: response.status(), sha256: createHash("sha256").update(body).digest("hex"),
      }), (error) => ({ url: response.url(), error: error.message })));
    });
    editor = page.getByLabel("Scene cue");
    status = page.locator("#status");
    await page.goto(url.href);
    await page.bringToFront();
    await status.filter({ hasText: /^Scene committed/ }).waitFor();
  }
  const invoke = async (source, expected = "Scene committed") => {
    await editor.fill(source);
    const prior = await status.textContent();
    await editor.press("Control+Shift+Enter");
    await page.waitForFunction(({ previous, prefix }) => {
      const text = document.querySelector("#status").textContent;
      return text !== previous && text.includes(prefix);
    }, { previous: prior, prefix: expected });
  };
  const last = () => page.evaluate(() => window.timingProbe.last());
  const resourceState = () => page.evaluate(() => window.timingProbe.resources());
  const startTrace = (pixels, heldScreenshot = false, coverFirst = false) => page.evaluate((capture) =>
    window.timingProbe.start(capture), { pixels, heldScreenshot, coverFirst });
  const stopTrace = () => page.evaluate(() => window.timingProbe.finish());
  function assertReads(trace) {
    assert.equal(trace.reader.pending, 0);
    assert.equal(trace.maskPending, false);
    if (!trace.pixels) return;
    const missing = trace.frames.slice(1).filter((frame) => frame.readback !== "ready" || frame.maskRead !== "ready");
    assert.deepEqual(missing, [], "No stage read may be skipped or left pending");
  }
  const nextDraw = (frame) => page.waitForFunction((number) => window.timingProbe.last().frame > number, frame);
  async function checkVerticalAlignment() {
    const sample = async (fractions) => {
      const control = await page.evaluate((points) => window.timingProbe.verticalControl(points), fractions);
      (log.verticalControls ??= []).push(control);
      assert.equal(control.display, "o1");
      for (const { fraction, stage, source, y } of control.rows) {
        const row = Math.floor(control.height * fraction);
        assert.equal(y, backend === "webgl2" ? control.height - 1 - row : row);
        assert.ok(stage.every((channel, index) => Math.abs(channel - source[index]) <= 2));
      }
      return control;
    };
    await invoke("gradient(0).out(o1); render(o1);");
    const gradient = await sample([0.25, 0.75]);
    assert.ok(Math.abs(gradient.rows[0].stage[1] - gradient.rows[1].stage[1]) >= 100);
    const { height } = gradient;
    const boundary = Math.floor(height / 4);
    const level = 0.7154 * (1 - boundary / height);
    await invoke("gradient(0).color(0, 1, 0).thresh(" + level + ", 0).out(o1);");
    const step = await sample([(boundary - 0.5) / height, (boundary + 0.5) / height]);
    assert.deepEqual(step.rows.map(({ stage }) => stage), [[255, 255, 255, 255], [0, 0, 0, 255]]);
  }

  await openFreshPage();
  await checkVerticalAlignment();
  await invoke(setup(red));
  const initial = await resourceState();
  log.renderer = initial.backend;
  assert.equal(log.renderer.backend, backend);
  if (backend === "webgpu") assert.equal(log.renderer.adapter.isFallbackAdapter, false);
  assert.equal(await page.evaluate(() => document.visibilityState), "visible");
  log.dimensions = initial.dimensions;
  await page.waitForTimeout(2000);

  const idle = async (pixels) => {
    await startTrace(pixels);
    await page.waitForTimeout(2000);
    const trace = await stopTrace();
    log.activeCalibration = trace;
    assertReads(trace);
    delete log.activeCalibration;
    return { intervals: intervals(trace.frames), reads: trace.frames.length - 1, reader: trace.reader };
  };
  const control = [];
  const sampled = [];
  log.overhead = { control, sampled };
  for (let pair = 0; pair < 5; pair++) {
    control.push(await idle(false));
    sampled.push(await idle(true));
  }
  const clockOnly = stats(control.flatMap(({ intervals }) => intervals));
  const withPixels = stats(sampled.flatMap(({ intervals }) => intervals));
  const budgetMs = Math.max(2, 0.1 * clockOnly.median);
  log.overhead = { control, sampled, clockOnly, withPixels, budgetMs };
  for (const kind of ["median", "p95"]) {
    assert.ok(Math.abs(withPixels[kind] - clockOnly[kind]) <= budgetMs, `Probe ${kind} exceeded ${budgetMs} ms`);
  }

  async function waitForColor(color, includeCovered = false) {
    const handle = await page.waitForFunction(
      ({ color, includeCovered }) => window.timingProbe.firstMatchingScene(color, includeCovered),
      { color, includeCovered });
    const match = await handle.jsonValue();
    await handle.dispose();
    await nextDraw(match.frame);
    return match;
  }
  const ink = ([red, green, blue]) => red >= 96 && green >= 96 && blue <= 60;
  const opaqueInk = (pixel) => pixel[3] === 255 && ink(pixel);
  const blueControl = ([red, green, blue, alpha]) => alpha === 255 && red <= 14 && green <= 27
    && blue <= 143 && blue >= 2 * Math.max(red, green);
  const opaqueRed = ([red, green, blue, alpha]) => alpha === 255 && red >= 96 && red - Math.max(green, blue) >= 48;
  const retainsMarker = ({ scene, pixels, exposed, display, masks, producers }, commit) => exposed && display === "o0"
    && scene.commit === commit && producers && masks && pixels
    && opaqueRed(pixels[0]) && opaqueRed(masks.center) && opaqueInk(pixels[1]) && masks.marker[3] < 8
    && pixels[0].every((value, i) => Math.abs(value - masks.center[i]) <= 3)
    && blueControl(masks.background) && blueControl(masks.behindCenter) && blueControl(masks.side) && blueControl(pixels[2])
    && pixels[2].every((value, i) => Math.abs(value - masks.side[i]) <= 3);
  function recordImage(name, receipt, match) {
    (log.screenshots ??= []).push({ ...receipt, measuredFrame: match.frame });
    const { draw, pixels } = receipt.after;
    assert.ok(draw.frame >= match.frame);
    assert.equal(draw.commit, match.scene.commit);
    assert.equal(draw.display, "o0");
    assert.ok(blueControl(pixels[2]), "The visible-page capture must show the blue background control");
    const [red, green, blue, alpha] = receipt.after.pixels[0];
    if (name === "rejected-retained") assert.ok(opaqueRed(pixels[0]) && opaqueInk(pixels[1]));
    else assert.ok(green >= 96 && green - Math.max(red, blue) >= 48 && alpha === 255);
  }
  const corroborate = async (name, match) => {
    const filename = `${name}-visible.png`;
    const shot = await visibleStageScreenshot(page, path.join(directory, filename), screenshotPoints);
    recordImage(name, { ...shot, filename }, match);
  };
  await invoke(seed);
  await startTrace(true);
  await nextDraw((await last()).frame + 5);
  const controlStart = (await last()).frame;
  await invoke(noFeedback);
  await nextDraw((await last()).frame + 8);
  log.noFeedback = await stopTrace();
  assertReads(log.noFeedback);
  assert.ok(log.noFeedback.frames.some(({ frame, pixels }) => frame <= controlStart && pixels && ink(pixels[1])));
  assert.ok(log.noFeedback.frames.slice(-5).every(({ pixels }) => !ink(pixels[1])));

  async function sequence(keepScreenshot) {
    log.inFlight = {};
    await invoke(scene(red));
    await startTrace(true, false, keepScreenshot);
    await nextDraw((await last()).frame + 6);
    await invoke(scene(green));
    const changed = await waitForColor("green");
    if (keepScreenshot) log.inFlight.firstWithoutCover = (await waitForColor("green", true)).frame;
    const successTrace = await stopTrace();
    Object.assign(log.inFlight, { successTrace, changed });
    assertReads(successTrace);
    const material = measurement(successTrace, successTrace.inputs[0].at, changed.at);
    assert.equal(changed.scene.commit, successTrace.inputs[0].result);
    assert.notEqual(changed.scene.commit, successTrace.inputs[0].priorScene);
    assert.ok(successTrace.frames.some(({ at, pixels }) => at < successTrace.inputs[0].at && pixels
      && pixels[0][0] - pixels[0][1] >= 48), "Red must be visible before the measured input");
    if (keepScreenshot) {
      const covered = successTrace.frames.find(({ frame }) => frame === successTrace.coveredFrame);
      assert.ok(covered && !covered.exposed && covered.scene.commit === changed.scene.commit
        && covered.frame < changed.frame, "A transient covering must exclude the first green stage draw");
      assert.equal(log.inFlight.firstWithoutCover, covered.frame, "Exposure alone must exclude the covered draw");
      await corroborate("material-green", changed);
    }

    await invoke(scene(red));
    await invoke(seed);
    await invoke(feedback);
    await startTrace(true, keepScreenshot);
    await nextDraw((await last()).frame + 6);
    await invoke(bad, "Rejected timing cue");
    const handle = await page.waitForFunction(() => window.timingProbe.firstAfterRejection());
    const retained = await handle.jsonValue();
    await handle.dispose();
    const rejectedInput = await page.evaluate(() => window.timingProbe.snapshot().inputs[0]);
    log.inFlight.firstAfterRejection = retained;
    assert.ok(retainsMarker(retained, rejectedInput.priorScene),
      "The first presented draw after rejection must retain the red mesh and yellow history before correction");
    await invoke(scene(green));
    const corrected = await waitForColor("green");
    const trace = await stopTrace();
    Object.assign(log.inFlight, { trace, corrected });
    assertReads(trace);
    assert.equal(trace.inputs.length, 2);
    assert.equal(trace.gates.length, 1);
    assert.ok(trace.gates[0].releasedAt >= trace.gates[0].scheduledAt);
    const rejection = trace.inputs[0].rejection;
    const notification = trace.status.find(({ text }) => text.includes("Rejected timing cue"));
    assert.match(rejection.message, /Rejected timing cue/);
    assert.ok(notification.at >= rejection.at);
    const failure = measurement(trace, trace.inputs[0].at, rejection.at);
    const recovery = measurement(trace, trace.inputs[1].at, corrected.at);
    const during = failure.frames.filter(({ at }) => at >= failure.from && at <= failure.until);
    assert.ok(during.length >= 2);
    assert.ok(during.every((event) => retainsMarker(event, retained.scene.commit)),
    "The retained red foreground and yellow history marker must survive each draw through rejection");
    const prior = failure.frames[0];
    assert.ok(prior.pixels && opaqueInk(prior.pixels[1]));
    assert.ok(during.some(({ scene }) => scene.rotation !== during[0].scene.rotation));
    assert.ok(new Set(during.map(({ pixels }) => pixels[1].join(","))).size > 1, "History must change through rejection");
    const masks = during.filter(({ masks }) => masks);
    const beforeMask = trace.frames.findLast(({ at, masks, scene }) => masks && at < failure.from
      && scene.commit === retained.scene.commit);
    assert.ok(beforeMask && masks.length >= 1
      && [beforeMask, ...masks].every(({ masks, pixels }) => masks.center[3] > 240 && masks.marker[3] < 8
      && !ink(masks.background) && blueControl(masks.side) && blueControl(pixels[2])),
    "The history marker is outside the foreground and absent from the source background and control region");
    assert.equal(corrected.scene.commit, trace.inputs[1].result);
    assert.notEqual(corrected.scene.commit, trace.inputs[1].priorScene);
    if (keepScreenshot) {
      const screenshot = trace.heldImage;
      assert.ok(screenshot, trace.heldError ?? "A visible screenshot must be captured before the rejection");
      const match = during.find(({ frame }) => frame === screenshot.signal.frame);
      assert.ok(match);
      assert.ok(screenshot.before.at >= failure.from && screenshot.after.at < failure.until);
      recordImage("rejected-retained", screenshot, match);
      await corroborate("corrected-green", corrected);
    }
    await invoke(noFeedback);
    const result = { ...log.inFlight, material, failure, recovery };
    delete log.inFlight;
    return result;
  }

  for (let blockIndex = 0; blockIndex < 2; blockIndex++) {
    const block = { warmups: [], samples: [] };
    log.blocks.push(block);
    for (let index = 0; index < 3; index++) block.warmups.push(await sequence(false));
    block.idleIntervals = (await idle(true)).intervals;
    for (let index = 0; index < 20; index++) block.samples.push(await sequence(false));
  }
  log.corroboration = await sequence(true);
  const idleInterval = median(log.blocks.flatMap((block) => block.idleIntervals));
  log.thresholds = {};
  for (const scenario of ["material", "failure", "recovery"]) {
    const metrics = {};
    for (const metric of ["totalMs", "longestGapMs"]) {
      const [a, b] = log.blocks.map((block) => stats(block.samples.map((sample) => sample[scenario][metric])));
      metrics[metric] = { a, b, ceiling: Object.fromEntries(Object.keys(a).map((kind) => [kind,
        Math.max(a[kind], b[kind]) + Math.max(Math.abs(a[kind] - b[kind]), idleInterval * (kind === "worst" ? 2 : 1)),
      ])) };
    }
    log.thresholds[scenario] = metrics;
  }
  log.idleInterval = idleInterval;

  const settled = async () => {
    const frame = (await last()).frame;
    await page.waitForTimeout(2000);
    await nextDraw(frame + 2);
    return resourceState();
  };
  const warmed = await settled();
  log.warmed = warmed;
  assert.equal(warmed.ownership.histories.length, 8);
  assert.equal(warmed.ownership.transients.length, 0);
  for (let cycle = 0; cycle < 12; cycle++) {
    await sequence(false);
    const sample = await settled();
    log.lifetime.push(sample);
    assert.equal(sample.ownership.histories.length, 8);
    assert.equal(sample.ownership.transients.length, 0);
    for (const key of ["geometries", "textures", "programs"]) {
      assert.ok(sample.rendererMemory[key] <= warmed.rendererMemory[key], `${key} exceeded the warm count`);
    }
  }
  await invoke(cachedSampler);
  log.cachedSampler = await settled();
  await invoke(scene(green));
  log.retiredSampler = await settled();
  const samplerLedger = await page.evaluate(() => window.timingProbe.ledger());
  log.samplerLedger = samplerLedger;
  for (const kind of ["scene-cache", "sampler-target", "sampler-blit"]) {
    const ids = samplerLedger.filter((entry) => entry.kind === kind && entry.event !== "released"
      && entry.event !== "backing-resize").map(({ id }) => id);
    assert.ok(ids.length, kind);
    assert.ok(ids.every((id) => samplerLedger.some((entry) => entry.id === id && entry.event === "released")), kind);
  }
  assert.equal(log.retiredSampler.ownership.transients.length, 0);
  assert.equal(log.retiredSampler.samplerBlits.length, 0);
  await page.evaluate(() => window.timingProbe.disposeReader());
  await page.getByRole("button", { name: "Shutdown" }).click();
  await status.filter({ hasText: /^Shut down$/ }).waitFor();
  log.shutdownLabel = await resourceState();
  await page.waitForFunction(() => window.timingProbe.resources().lifecycle
    .some(({ event }) => event === "renderer-dispose-resolved"));
  log.shutdown = await resourceState();
  await page.waitForTimeout(1000);
  const quiet = await resourceState();
  log.quiet = quiet;
  log.ledger = await page.evaluate(() => window.timingProbe.ledger());
  assert.equal(quiet.frame, log.shutdown.frame);
  assert.equal(quiet.completedSubmissions, log.shutdown.completedSubmissions);
  assert.equal(quiet.offscreenSubmissions, log.shutdown.offscreenSubmissions);
  assert.deepEqual(quiet.otherSubmissions, log.shutdown.otherSubmissions);
  assert.ok(quiet.at - log.shutdown.at >= 1000);
  assert.equal(quiet.disposed, true);
  assert.equal(quiet.runningFrame, false);
  assert.equal(quiet.outputHookAttached, false);
  assert.equal(quiet.pendingCallbacks.length, 0);
  assert.equal(quiet.deliveredCallbacks, log.shutdown.deliveredCallbacks);
  assert.equal(quiet.deliveredStageResizes, log.shutdown.deliveredStageResizes);
  assert.ok(warmed.stageObservers > 0 && quiet.detachedStageObservers >= warmed.stageObservers);
  assert.equal(quiet.stageObservers, 0);
  assert.equal(quiet.ownership.histories.length + quiet.ownership.transients.length, 0);
  assert.equal(quiet.samplerBlits.length, 0);
  assert.deepEqual(quiet.liveGpuTextures, []);
  for (const key of ["geometries", "textures", "programs", "renderTargets"]) assert.equal(quiet.rendererMemory[key], 0);
  assert.ok(log.ledger.filter(({ event }) => event === "acquired").every(({ id }) =>
    log.ledger.some((entry) => entry.id === id && entry.event === "released")));
  assert.deepEqual(quiet.bindings, []);
  assert.ok(quiet.lifecycle.some(({ event }) => event === "backend-dispose-resolved"));
  assert.ok(quiet.lifecycle.some(({ event }) => event === "renderer-dispose-resolved"));
  assert.ok(quiet.lifecycle.some(({ event }) => event === "canvas-target-destroy-returned"));
  assert.ok(quiet.lifecycle.some(({ event, name }) => event === "backend-resource-disposed" && name === "textures"));
  assert.equal(quiet.canvasMounted, true);
  await context.close();
  await openFreshPage();
  await checkVerticalAlignment();
  await invoke(setup(red));
  for (let index = 0; index < 3; index++) await sequence(false);
  log.remount = await settled();
  assert.equal(log.remount.ownership.histories.length, 8);
  assert.equal(log.remount.ownership.transients.length, 0);
  assert.equal(log.remount.ownership.histories.some((id) => warmed.ownership.histories.includes(id)), false);
  assert.deepEqual(log.remount.rendererMemory, warmed.rendererMemory);
  if (backend === "webgpu") {
    assert.ok(quiet.lifecycle.some(({ event, reason }) => event === "device-lost" && reason === "destroyed"));
  } else {
    // The pinned renderer borrows the mounted DOM canvas. Its context can stay valid
    // after the renderer releases its own resources and detaches its handlers.
    assert.ok(warmed.bindings.includes("webglcontextlost"));
    assert.ok(quiet.lifecycle.some(({ event, name }) => event === "backend-resource-disposed" && name === "vertex arrays"));
  }
} catch (error) {
  log.failure = { message: error.message, stack: error.stack };
  log.partial = await page?.evaluate(() => ({ active: window.timingProbe?.snapshot(), last: window.timingProbe?.last(),
    resources: window.timingProbe?.resources() })).catch((cause) => ({ error: cause.message }));
  throw error;
} finally {
  log.loadedAssets = await Promise.all(loadedAssets);
  await writeFile(path.join(directory, "edit-timing.json"), JSON.stringify(log, null, 2) + "\n");
  await browser.close();
}
