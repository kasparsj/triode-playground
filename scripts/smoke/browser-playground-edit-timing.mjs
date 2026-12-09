import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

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
src(o1).layer(src(o2)).blend(src(o0), 0.2).out(o0);
render(o0);`;
const bad = `${scene(green)}
await window.holdTimingCue();
throw new Error("Rejected timing cue");`;
const log = { backend, url: url.href, samplePoints: [[0.5, 0.5], [0.11, 0.5]], blocks: [], lifetime: [] };
await mkdir(directory, { recursive: true });

function installProbe() {
  const allocations = new Map();
  const ledger = [];
  const callbacks = new Set();
  const listeners = [];
  const observeType = /^(resize|keydown|keyup|click|wheel|mousedown|mouseup|mousemove|pointerdown|pointerup|pointermove|pointercancel|webglcontextlost|webglcontextrestored)$/;
  const originalAdd = EventTarget.prototype.addEventListener;
  const originalRemove = EventTarget.prototype.removeEventListener;
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const captureOf = (options) => typeof options === "boolean" ? options : Boolean(options?.capture);
  const appStack = () => /\/assets\/[^/\s)]+\.js/.test(new Error().stack ?? "");
  window.requestAnimationFrame = (callback) => {
    const id = request((time) => {
      callbacks.delete(id);
      callback(time);
    });
    if (appStack()) callbacks.add(id);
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
    const history = runtime.o.flatMap(({ history: { read, write } }) => [read, write]);
    const historyIds = new Set(history.map((target) => target.texture.uuid));
    function watch(target) {
      if (!target || !target.texture || !target.addEventListener) return;
      const id = target.texture.uuid;
      if (allocations.has(id)) return;
      const kind = historyIds.has(id) ? "history" : "transient";
      allocations.set(id, kind);
      ledger.push({ id, kind, event: "allocated", at: performance.now() });
      const release = () => {
        target.removeEventListener("dispose", release);
        allocations.delete(id);
        ledger.push({ id, kind, event: "disposed", at: performance.now() });
      };
      target.addEventListener("dispose", release);
    }
    history.forEach(watch);
    const targetPrototype = Object.getPrototypeOf(history[0]);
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
    presentation.draw = (...args) => {
      const result = draw(...args);
      const event = { frame: ++frame, at: performance.now(), display: args[1].label };
      if (trace?.pixels) {
        const capture = trace;
        event.scene = host.inspect(runtime.o[2]);
        event.size = [canvas.width, canvas.height];
        const input = capture.inputs.at(-1);
        const gate = capture.gates.at(-1);
        const firstAfterRun = input && !input.firstStageSample;
        const heldSample = gate && !gate.heldStageSample && event.at >= gate.preparedAt + 100;
        const firstBeforeReject = gate && !gate.lateStageSample && event.at >= gate.scheduledAt - 34;
        const waitingForChangedPixels = input && !input.matched && event.scene.commit !== input.priorScene;
        if (firstAfterRun) input.firstStageSample = event.frame;
        if (heldSample) gate.heldStageSample = event.frame;
        if (firstBeforeReject) gate.lateStageSample = event.frame;
        if (firstAfterRun || heldSample || firstBeforeReject || waitingForChangedPixels || frame % 24 === 0 || capture.frames.length === 1) {
          const output = args[1];
          const target = output.history.read;
          const center = Math.floor(target.width * 0.5);
          const background = Math.floor(target.width * 0.11);
          const row = Math.floor(target.height * 0.5);
          event.texture = target.texture.uuid;
          capture.pending.push(renderer.readRenderTargetPixelsAsync(target, background, row, center - background + 1, 1)
            .then((pixels) => {
              const offset = (center - background) * 4;
              event.pixels = [...pixels.subarray(offset, offset + 4), ...pixels.subarray(0, 4)]
                .map((channel) => Math.round(Math.max(0, Math.min(1, DataUtils.fromHalfFloat(channel))) * 255));
            }, (error) => { capture.errors.push({ frame: event.frame, message: error.message }); }));
        }
      }
      if (trace) trace.frames.push(event);
      previous = event;
      return result;
    };
    window.timingProbe = {
      start(pixels) {
        trace = { pixels, frames: [previous], inputs: [], gates: [], status: [], pending: [], errors: [] };
        return previous?.frame ?? 0;
      },
      async finish() {
        const { pending, ...result } = trace;
        trace = undefined;
        await Promise.all(pending);
        return result;
      },
      firstMatchingScene(color) {
        const input = trace.inputs.at(-1);
        if (!input?.result) return undefined;
        const match = trace.frames.find(({ frame, pixels, display, scene }) => {
          if (!pixels || frame < input.event || display !== "o0" || scene.commit !== input.result) return false;
          const [red, green, blue, alpha, behindRed, behindGreen, behindBlue] = pixels;
          const [matching, other] = color === "green" ? [green, red] : [red, green];
          return matching >= 96 && matching - Math.max(other, blue) >= 48 && alpha === 255
            && behindBlue >= behindRed && behindBlue >= behindGreen;
        });
        if (match) input.matched = true;
        return match;
      },
      last: () => previous,
      resources: () => ({
        frame, dimensions: [canvas.width, canvas.height],
        ownership: { histories: [...allocations].filter(([, kind]) => kind === "history").map(([id]) => id),
          transients: [...allocations].filter(([, kind]) => kind === "transient").map(([id]) => id) },
        rendererMemory: { ...renderer.info.memory }, runningFrame: scheduled() != null,
        pendingCallbacks: [...callbacks], bindings: listeners.map(({ type }) => type),
        disposed: Boolean(runtime._disposed), backend: runtime.rendering,
        liveStageCanvases: document.querySelectorAll("#stage-frame canvas").length,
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
log.browser = browser.version();
try {
  log.viewport = { width: 1280, height: 980, dpr: 1 };
  let context;
  let page;
  let editor;
  let status;
  let stage;
  async function openFreshPage() {
    context = await browser.newContext({ viewport: { width: log.viewport.width, height: log.viewport.height },
      deviceScaleFactor: log.viewport.dpr });
    await context.addInitScript(installProbe);
    page = await context.newPage();
    editor = page.getByLabel("Scene cue");
    status = page.locator("#status");
    stage = page.locator("#playground-canvas");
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
  const startTrace = (pixels) => page.evaluate((capture) => window.timingProbe.start(capture), pixels);
  const stopTrace = async () => {
    const trace = await page.evaluate(() => window.timingProbe.finish());
    assert.deepEqual(trace.errors, []);
    return trace;
  };
  const nextDraw = (frame) => page.waitForFunction((number) => window.timingProbe.last().frame > number, frame);

  await openFreshPage();
  await invoke(setup(red));
  const initial = await resourceState();
  log.renderer = initial.backend;
  assert.equal(log.renderer.backend, backend);
  if (backend === "webgpu") assert.equal(log.renderer.adapter.isFallbackAdapter, false);
  assert.equal(await page.evaluate(() => document.visibilityState), "visible");
  log.dimensions = initial.dimensions;

  const idle = async (pixels) => {
    await startTrace(pixels);
    await page.waitForTimeout(2000);
    return intervals((await stopTrace()).frames);
  };
  const control = [];
  const sampled = [];
  for (let pair = 0; pair < 5; pair++) {
    control.push(await idle(false));
    sampled.push(await idle(true));
  }
  const clockOnly = stats(control.flat());
  const withPixels = stats(sampled.flat());
  const budgetMs = Math.max(2, 0.1 * clockOnly.median);
  log.overhead = { control, sampled, clockOnly, withPixels, budgetMs };
  for (const kind of ["median", "p95"]) {
    assert.ok(Math.abs(withPixels[kind] - clockOnly[kind]) <= budgetMs, `Probe ${kind} exceeded ${budgetMs} ms`);
  }

  async function waitForColor(color) {
    const handle = await page.waitForFunction((wanted) => window.timingProbe.firstMatchingScene(wanted), color);
    const match = await handle.jsonValue();
    await handle.dispose();
    await nextDraw(match.frame);
    return match;
  }
  async function sequence(keepScreenshot) {
    await startTrace(true);
    await invoke(scene(red));
    await waitForColor("red");
    await stopTrace();
    await startTrace(true);
    await nextDraw((await last()).frame);
    await invoke(scene(green));
    const changed = await waitForColor("green");
    if (keepScreenshot) await stage.screenshot({ path: path.join(directory, "material-green.png") });
    const successTrace = await stopTrace();
    const material = measurement(successTrace, successTrace.inputs[0].at, changed.at);
    assert.ok(changed.frame >= successTrace.inputs[0].event);
    assert.equal(changed.scene.commit, successTrace.inputs[0].result);
    assert.ok(successTrace.frames.some(({ at, pixels }) => at < changed.at && pixels && pixels[0] - pixels[1] >= 48),
      "The old red scene must be observable before the green scene");

    await startTrace(true);
    await invoke(scene(red));
    await waitForColor("red");
    await stopTrace();
    await startTrace(true);
    await nextDraw((await last()).frame);
    await invoke(bad, "Rejected timing cue");
    const retained = await last();
    await nextDraw(retained.frame);
    const rejectedAt = await page.evaluate(() => performance.now());
    if (keepScreenshot) await stage.screenshot({ path: path.join(directory, "rejected-retained.png") });
    await invoke(scene(green));
    const corrected = await waitForColor("green");
    if (keepScreenshot) await stage.screenshot({ path: path.join(directory, "corrected-green.png") });
    const trace = await stopTrace();
    const rejected = trace.status.find(({ text }) => text.includes("Rejected timing cue"));
    assert.ok(rejected && rejected.at <= rejectedAt);
    assert.equal(trace.inputs.length, 2);
    assert.equal(trace.gates.length, 1);
    assert.ok(trace.gates[0].releasedAt >= trace.gates[0].scheduledAt);
    const failure = measurement(trace, trace.inputs[0].at, rejected.at);
    const recovery = measurement(trace, trace.inputs[1].at, corrected.at);
    const during = failure.frames.filter(({ at }) => at >= failure.from && at <= failure.until);
    log.inFlight = { material, failure, recovery, successTrace, trace, changed, corrected };
    assert.ok(during.every(({ scene }) => scene.commit === retained.scene.commit));
    const observed = during.filter(({ pixels }) => pixels);
    assert.ok(observed.length >= 2 && observed.every(({ pixels }) =>
      pixels[0] >= 96 && pixels[0] - Math.max(pixels[1], pixels[2]) >= 48),
    JSON.stringify(observed.map(({ frame, pixels }) => ({ frame, pixels }))));
    assert.ok(during.some(({ scene }) => scene.rotation !== during[0].scene.rotation));
    assert.ok(new Set(observed.map(({ pixels }) => pixels.slice(4).join(","))).size > 1, "The retained stage must keep moving");
    assert.equal(corrected.scene.commit, trace.inputs[1].result);
    const result = log.inFlight;
    delete log.inFlight;
    return result;
  }

  for (let blockIndex = 0; blockIndex < 2; blockIndex++) {
    const block = { warmups: [], samples: [] };
    log.blocks.push(block);
    for (let index = 0; index < 3; index++) block.warmups.push(await sequence(false));
    block.idleIntervals = await idle(true);
    for (let index = 0; index < 20; index++) block.samples.push(await sequence(blockIndex === 0 && index === 0));
  }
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
  await page.getByRole("button", { name: "Shutdown" }).click();
  await status.filter({ hasText: /^Shut down$/ }).waitFor();
  log.shutdown = await resourceState();
  await page.waitForTimeout(1000);
  const quiet = await resourceState();
  log.quiet = quiet;
  log.ledger = await page.evaluate(() => window.timingProbe.ledger());
  assert.equal(quiet.frame, log.shutdown.frame);
  assert.equal(quiet.disposed, true);
  assert.equal(quiet.runningFrame, false);
  assert.equal(quiet.pendingCallbacks.length, 0);
  assert.equal(quiet.ownership.histories.length + quiet.ownership.transients.length, 0);
  assert.deepEqual(quiet.bindings, []);
  await context.close();
  await openFreshPage();
  await invoke(setup(red));
  for (let index = 0; index < 3; index++) await sequence(false);
  log.remount = await settled();
  assert.equal(log.remount.ownership.histories.length, 8);
  assert.equal(log.remount.ownership.transients.length, 0);
  assert.equal(log.remount.ownership.histories.some((id) => warmed.ownership.histories.includes(id)), false);
} catch (error) {
  log.failure = { message: error.message, stack: error.stack };
  throw error;
} finally {
  await writeFile(path.join(directory, "edit-timing.json"), JSON.stringify(log, null, 2) + "\n");
  await browser.close();
}
