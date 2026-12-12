import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const url = new URL(process.env.TRIODE_PLAYGROUND_URL ?? "http://127.0.0.1:8772/");
const backend = process.argv.includes("--force-webgl2") ? "webgl2" : "webgpu";
if (backend === "webgl2") url.searchParams.set("backend", backend);

const fixtureOrigin = "http://127.0.0.1:8799";
const fixtureUrl = (name) => fixtureOrigin + "/" + name;

// This runs inside the real opaque iframe. Only observations and fault controls
// use Playwright. Frames travel between the cue and iframe on the scoped port.
function echoPage() {
  const echo = window.echo = { requests: [], active: 0, peak: 0, hold: false };
  const canvas = new OffscreenCanvas(2, 1);
  const output = canvas.getContext("2d");
  const inputCanvas = new OffscreenCanvas(1, 1);
  const input = inputCanvas.getContext("2d", { willReadFrequently: true });
  const held = [];
  echo.flush = () => held.shift()?.();
  window.addEventListener("message", ({ source, data, ports }) => {
    if (source !== window.parent || data.type !== "triode-extension-connect") return;
    const [port] = ports;
    if (location.pathname === "/no-ready") {
      port.postMessage({ type: "error", message: "Echo startup rejected" });
      return;
    }
    const bound = data.input === true;
    if (bound) port.postMessage({ type: "ready" });
    port.onmessage = async ({ data: request }) => {
      if (request.type !== "render") return;
      echo.peak = Math.max(echo.peak, ++echo.active);
      const bitmap = request.input;
      const fields = Object.keys(request).sort();
      const colors = [[Math.round((request.parameters.value ?? 0) * 255), 0, 0, 255]];
      let size;
      if (bitmap instanceof ImageBitmap) {
        size = [bitmap.width, bitmap.height];
        inputCanvas.width = bitmap.width;
        inputCanvas.height = bitmap.height;
        input.drawImage(bitmap, 0, 0);
        colors.splice(0, 1, ...[0.25, 0.75].map(y => Array.from(input.getImageData(
          Math.floor(bitmap.width / 2), Math.floor(bitmap.height * y), 1, 1,
        ).data)));
        bitmap.close();
      }
      echo.requests.push({
        size, fields, colors,
        parameters: request.parameters,
      });

      if (echo.hold) await new Promise(resolve => held.push(resolve));
      const reply = bound ? { requestId: request.requestId } : {};
      if (echo.wrongId) {
        port.postMessage({ type: "error", message: "Stale request ID", requestId: request.requestId - 1 });
        echo.wrongId = false;
      }
      if (echo.reject) {
        port.postMessage({ ...reply, type: "error", message: "Echo render rejected" });
      } else {
        const bytes = colors.flatMap(rgba => [...rgba.slice(0, 3), 255]);
        if (bytes.length === 4) bytes.push(...bytes);
        output.putImageData(new ImageData(Uint8ClampedArray.from(bytes), 2, 1), 0, 0);
        const bitmap = canvas.transferToImageBitmap();
        port.postMessage({ ...reply, type: "frame", bitmap }, [bitmap]);
      }
      echo.active--;
    };
  });
}

function observe() {
  window.observeTriodePlayground = (runtime, _host, _, { DataUtils }) => {
    const probe = window.bridgeProbe = {
      paused: false, ticks: 0, rendering: runtime.rendering, dispatches: [],
    };
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (message, transfer) {
      if (message?.type === "render" && message.input instanceof ImageBitmap) {
        probe.dispatches.push({
          timestamp: performance.now(),
          transferredOnlyInput: transfer?.length === 1 && transfer[0] === message.input,
        });
      }
      return post.apply(this, arguments);
    };
    const tick = runtime.tick.bind(runtime);
    runtime.tick = (...args) => {
      if (probe.paused) return;
      tick(...args);
      probe.ticks++;
    };
    const renderer = runtime.renderer;
    const read = renderer.readRenderTargetPixelsAsync.bind(renderer);
    let resolveCapture;
    renderer.readRenderTargetPixelsAsync = async (target, ...args) => {
      const pixels = await read(target, ...args);
      // Three UnsignedByteType identifies the RGBA8 capture; output history is half-float.
      if (target.texture.type === 1009 && probe.holdCapture) {
        probe.holdCapture = false;
        probe.capturing = true;
        await new Promise(resolve => { resolveCapture = resolve; });
        probe.capturing = false;
      }
      return pixels;
    };
    probe.releaseCapture = () => resolveCapture?.();
    probe.state = () => ({
      ticks: probe.ticks,
      display: runtime.output.label,
      width: runtime.width,
      height: runtime.height,
      texture: runtime.s[0].src && [
        runtime.s[0].src.width, runtime.s[0].src.height, runtime.s[0].width, runtime.s[0].height,
      ],
    });
    probe.sample = async (index, x = 0.5) => {
      const target = runtime.o[index].history.read;
      const pixels = await read(target, Math.floor(target.width * x), Math.floor(target.height / 2), 1, 1);
      return Array.from(pixels.subarray(0, 4), value => Math.round(DataUtils.fromHalfFloat(value) * 255));
    };
  };
}

const browser = await chromium.launch({ channel: "chrome", headless: !process.argv.includes("--headed") });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(observe);
  await page.route(fixtureOrigin + "/**", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><script>(${echoPage})();</script>`,
  }));
  await page.goto(url.href);
  await page.waitForFunction(() => window.bridgeProbe);
  const rendering = await page.evaluate(() => window.bridgeProbe.rendering);
  assert.equal(rendering.backend, backend, JSON.stringify(rendering));
  if (backend === "webgpu") assert.equal(rendering.adapter.isFallbackAdapter, false);
  console.log(`Chrome ${browser.version()}, ${JSON.stringify(rendering)}`);


  const editor = page.getByLabel("Scene cue");
  const status = page.locator("#status");
  const iframe = page.locator('iframe[title="Triode extension"]');
  const start = async source => {
    await editor.fill(source);
    await editor.press("Control+Shift+Enter");
  };
  const run = async (source, match = /^Scene committed \(/) => {
    const before = await status.innerText();
    await start(source);
    await page.waitForFunction(({ before, source, flags }) => {
      const now = document.querySelector("#status").innerText;
      return now !== before && new RegExp(source, flags).test(now);
    }, { before, source: match.source, flags: match.flags }, { timeout: 15000 }).catch(async error => {
      throw new Error(`Cue status was "${await status.innerText()}" for ${source}`, { cause: error });
    });
  };
  const receiver = async name => {
    const address = fixtureUrl(name);
    const frame = page.frames().find(frame => frame.url() === address) ??
      await page.waitForEvent("framenavigated", frame => frame.url() === address);
    await frame.waitForFunction(() => window.echo, undefined, { polling: 20 });
    return frame;
  };
  const snapshots = frame => frame.evaluate(() => echo.requests);
  const waitRequests = (frame, length) => frame.waitForFunction(
    length => window.echo.requests.length >= length, length, { polling: 20 },
  );
  const waitDetached = async name => {
    await page.locator(`iframe[src="${fixtureUrl(name)}"]`).waitFor({ state: "detached" });
  };
  const state = () => page.evaluate(() => window.bridgeProbe.state());
  const sample = (slot, x = .5) => page.evaluate(([slot, x]) => window.bridgeProbe.sample(slot, x), [slot, x]);
  const expectSample = async (slot, color, x = .5) => {
    const end = Date.now() + 10000;
    let actual;
    do {
      actual = await sample(slot, x);
      if (color.every((value, i) => Math.abs(value - actual[i]) <= 3)) return;
      await delay(50);
    } while (Date.now() < end);
    assert.deepEqual(actual, color, `output o${slot} x=${x}`);
  };
  const bound = name => `await s0.initExtension("${fixtureUrl(name)}", () => ({ value: window.echoParameter ?? 0.25 }), { input: o1 });`;
  const useSource = "src(s0).out(o0); render(o2);";
  const rgba = (r, g, b, a = 255) => [r, g, b, a];

  await run("solid(0,0,1).out(o1); solid(1,1,1).out(o2); render(o2);");
  await run(`${bound("after")}\ngradient(0).mult(solid(1,1,1,.5)).out(o1);\n${useSource}`);
  const after = await receiver("after");
  assert.equal(await iframe.getAttribute("sandbox"), "allow-scripts");
  await waitRequests(after, 5);
  const initial = await snapshots(after);
  const first = initial[0];
  const dimensions = await state();
  assert.equal(dimensions.display, "o2");
  const scale = Math.min(1, 256 / Math.max(dimensions.width, dimensions.height));
  assert.deepEqual(first.size, [dimensions.width, dimensions.height].map(side => Math.round(side * scale)));
  assert.deepEqual(first.fields, ["input", "parameters", "requestId", "type"]);
  const expectedGradient = [rgba(128,191,0,128), rgba(128,64,0,128)];
  assert.ok(first.colors.every((color, y) => color.every(
    (channel, i) => Math.abs(channel - expectedGradient[y][i]) <= 3,
  )), JSON.stringify(first));
  const dispatches = await page.evaluate(() => bridgeProbe.dispatches);
  assert.ok(dispatches.length >= initial.length);
  assert.ok(dispatches.every(item => item.transferredOnlyInput));
  assert.ok(dispatches.slice(1).every(
    (next, i) => next.timestamp - dispatches[i].timestamp >= 99.5,
  ), JSON.stringify(dispatches));
  assert.deepEqual((await state()).texture, [2, 1, 2, 1]);
  await expectSample(0, [...first.colors[0].slice(0, 3), 255], .25);
  console.log("Same-cue producer after await, selected o1 while displaying o2, RGBA/orientation, bounded size/cadence, and resized output upload passed.");

  await run(`solid(1,0,0).out(o1);\n${bound("before")}\n${useSource}`);
  await waitDetached("after");
  const before = await receiver("before");
  await waitRequests(before, 1);
  assert.deepEqual((await snapshots(before))[0].colors, [rgba(255,0,0), rgba(255,0,0)]);
  await expectSample(0, rgba(255,0,0));
  await before.evaluate(() => { echo.hold = true; });
  await before.waitForFunction(() => echo.active === 1, undefined, { polling: 20 });
  const held = (await snapshots(before)).length;
  const ticks = (await state()).ticks;
  await run("solid(0,0,1).out(o1);");
  await run("solid(0,1,0).out(o1);");
  await page.waitForFunction(ticks => window.bridgeProbe.ticks > ticks + 8, ticks);
  await expectSample(0, rgba(255,0,0));
  assert.equal((await snapshots(before)).length, held);
  await before.evaluate(() => { echo.wrongId = true; echo.flush(); });
  await waitRequests(before, held + 1);
  const latest = (await snapshots(before))[held];
  assert.deepEqual(latest.colors, [rgba(0,255,0), rgba(0,255,0)]);
  assert.deepEqual(latest.parameters, first.parameters);
  assert.equal(await before.evaluate(() => echo.peak), 1);
  await before.evaluate(() => { echo.hold = false; echo.flush(); });
  await expectSample(0, rgba(0,255,0));
  console.log("Producer before await, same-parameter updates, busy editor, latest-only backpressure and wrong-ID handling passed.");

  await page.evaluate(() => { bridgeProbe.paused = true; window.echoParameter = .8; });
  const pausedTicks = (await state()).ticks;
  await before.waitForFunction(() => echo.requests.some(item => item.parameters.value === .8), undefined, { polling: 20 });
  assert.equal((await state()).ticks, pausedTicks);
  await page.evaluate(() => { bridgeProbe.paused = false; });
  await before.evaluate(() => { echo.reject = true; });
  await status.filter({ hasText: /Echo render rejected/ }).waitFor();
  await waitDetached("before");
  await expectSample(0, rgba(0,255,0));

  await run(`await s0.initExtension("${fixtureUrl("invalid")}", undefined, { input: s1 });`,
    /Media:.*output/i);
  await run(bound("no-ready"), /Echo startup rejected/);
  assert.equal(await iframe.count(), 0);

  await start(`${bound("staged")}\nwindow.stagedAcknowledged = true;\nawait new Promise(() => {});\n${useSource}`);
  const staged = await receiver("staged");
  await page.waitForFunction(() => window.stagedAcknowledged);
  assert.deepEqual(await snapshots(staged), []);
  await run(`${bound("replacement")}\nsolid(1,1,0).out(o1);\n${useSource}`);
  await waitDetached("staged");
  const replacement = await receiver("replacement");
  await expectSample(0, rgba(255,255,0));
  await replacement.evaluate(() => { echo.hold = true; });
  await replacement.waitForFunction(() => echo.active === 1, undefined, { polling: 20 });
  await run(`${bound("rerun")}\nsolid(1,0,1).out(o1);\n${useSource}`);
  await waitDetached("replacement");
  const rerun = await receiver("rerun");
  await expectSample(0, rgba(255,0,255));
  await rerun.evaluate(() => { echo.hold = true; });
  await rerun.waitForFunction(() => echo.active === 1, undefined, { polling: 20 });
  await run("s0.clear(); solid(.25,0,.25).out(o0);");
  await waitDetached("rerun");
  await expectSample(0, rgba(64,0,64));
  console.log("Runtime rejection retained pixels, invalid binding and failed startup reported, and staged/committed iframe cleanup passed.");

  const holdCapture = () => page.evaluate(() => { bridgeProbe.holdCapture = true; });
  const capturing = () => page.waitForFunction(() => bridgeProbe.capturing);
  const releaseCapture = () => page.evaluate(() => bridgeProbe.releaseCapture());
  const gap = async (frame, length) => {
    // Observe at least two 100 ms dispatch opportunities during this negative assertion.
    await delay(250);
    assert.equal((await snapshots(frame)).length, length);
  };

  await run(`${bound("resize")}\nsolid(1,0,0).out(o1);\n${useSource}`);
  const resize = await receiver("resize");
  await waitRequests(resize, 1);
  await holdCapture();
  await capturing();
  const priorResize = await snapshots(resize);
  const oldSize = priorResize.at(-1).size;
  await page.setViewportSize({ width: 850, height: 1100 });
  await page.waitForFunction(({ width, height }) => {
    const current = bridgeProbe.state();
    return width !== current.width || height !== current.height;
  }, dimensions);
  await releaseCapture();
  await waitRequests(resize, priorResize.length + 1);
  const firstResized = (await snapshots(resize))[priorResize.length];
  const resized = await state();
  const resizedScale = Math.min(1, 256 / Math.max(resized.width, resized.height));
  assert.deepEqual(firstResized.size, [resized.width, resized.height].map(side => Math.round(side * resizedScale)));
  assert.notDeepEqual(firstResized.size, oldSize);

  await holdCapture();
  await capturing();
  const priorRetire = (await snapshots(resize)).length;
  await run("renderScene(null, o1);");
  await releaseCapture();
  await gap(resize, priorRetire);
  await expectSample(0, rgba(255,0,0));
  await run("solid(0,1,1).out(o1);");
  await waitRequests(resize, priorRetire + 1);
  assert.deepEqual((await snapshots(resize))[priorRetire].colors, [rgba(0,255,255), rgba(0,255,255)]);
  await expectSample(0, rgba(0,255,255));
  await run("s0.clear();");
  await waitDetached("resize");

  await holdCapture();
  await run(`${bound("timeout")}\nsolid(0,0,1).out(o1);\n${useSource}`);
  const timeout = await receiver("timeout");
  await capturing();
  assert.deepEqual(await snapshots(timeout), []);
  await status.filter({ hasText: /did not return its first frame for o1/ }).waitFor();
  await waitDetached("timeout");
  await releaseCapture();
  console.log("Capture held across resize and output retirement discarded stale pixels. Stalled initial readback timed out and disconnected.");

  await run(`window.scalarEcho = .4;\nawait s0.initExtension("${fixtureUrl("scalar")}", () => ({ value: window.scalarEcho }));\n${useSource}`);
  const scalar = await receiver("scalar");
  await expectSample(0, rgba(102,0,0));
  const scalarFirst = (await snapshots(scalar))[0];
  assert.deepEqual(scalarFirst.fields, ["parameters", "type"]);
  const scalarTicks = (await state()).ticks;
  await page.waitForFunction(ticks => bridgeProbe.ticks > ticks + 8, scalarTicks);
  assert.equal((await snapshots(scalar)).length, 1);
  await page.evaluate(() => { window.scalarEcho = .6; });
  await expectSample(0, rgba(153,0,0));
  await run("s0.clear();");
  await waitDetached("scalar");
  assert.deepEqual(errors, []);
  console.log("Unchanged scalar-only wire shape, deduplication, and parameter-driven updates passed.");
} finally {
  await browser.close();
}
