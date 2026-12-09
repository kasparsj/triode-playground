import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium, firefox } from "playwright";

const browserName = process.argv.includes("--firefox") ? "firefox" : "chromium";
const browser = await (browserName === "firefox" ? firefox : chromium).launch(
  browserName === "chromium" ? { channel: "chrome" } : { firefoxUserPrefs: { "dom.webgpu.enabled": false, "webgl.force-enabled": true } },
);
const page = await browser.newPage({ viewport: { width: 1280, height: 980 }, deviceScaleFactor: 1 });
const url = process.env.TRIODE_PLAYGROUND_URL ?? "http://127.0.0.1:8773/";
const evidence = process.env.TRIODE_REHEARSAL_OUTPUT ?? ".omx/evidence/triode-playground-r3f";
await mkdir(evidence, { recursive: true });
await page.addInitScript(() => {
  const inputs = [];
  window.addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.target.id !== "code-editor" || event.key !== "Enter"
      || !event.ctrlKey || !event.shiftKey || event.altKey) return;
    inputs.push({
      number: inputs.length + 1, at: performance.now(), source: event.target.value,
      range: [0, event.target.value.length], presentations: [],
    });
  }, { capture: true });
  window.rehearsalInputs = inputs;
  window.observeTriodePlayground = (runtime, host, _, { DataUtils }) => {
    const { canvas, synth, o } = runtime;
    const points = [0.12, 0.3, 0.4, 0.5, 0.6, 0.7, 0.88];
    const sample = document.createElement("canvas");
    sample.width = points.length;
    sample.height = 1;
    const context = sample.getContext("2d", { willReadFrequently: true });
    const draw = runtime.presentation.draw.bind(runtime.presentation);
    const published = new Map();
    let frame = 0;
    let last;
    runtime.presentation.draw = (...args) => {
      const result = draw(...args);
      const presentedAt = performance.now();
      context.clearRect(0, 0, sample.width, 1);
      for (const [index, fraction] of points.entries()) {
        context.drawImage(canvas, Math.floor(canvas.width * fraction), Math.floor(canvas.height * 0.5),
          1, 1, index, 0, 1, 1);
      }
      const pixels = context.getImageData(0, 0, sample.width, 1).data;
      last = {
        frame: ++frame, presentedAt, time: synth.time, points,
        samples: points.map((_, index) => Array.from(pixels.subarray(4 * index, 4 * index + 4))),
        size: [canvas.width, canvas.height], display: runtime.output.label,
        scene: host.inspect(synth.o2),
        targets: o.map(({ history }) => [history.read.texture.uuid, history.write.texture.uuid].sort()),
        renderer: runtime.rendering,
      };
      const input = inputs.at(-1);
      if (input && input.presentations.length < 45) input.presentations.push(last);
      return result;
    };
    window.rehearsalState = () => last;
    const run = host.run;
    host.run = (...args) => {
      const input = inputs.at(-1);
      return run(...args).then((result) => {
        const id = typeof result === "number" ? result : result.id;
        if (input) input.commit = id;
        published.set(id, last);
        return result;
      }, (error) => {
        if (input) input.rejection = { at: performance.now(), message: error.message };
        throw error;
      });
    };
    window.rehearsalPublication = (id) => published.get(id);
    window.rehearsalOutput = async (index) => {
      const target = o[index].history.read;
      const y = Math.floor(target.height * 0.5);
      const pixels = await runtime.renderer.readRenderTargetPixelsAsync(target, 0, y, target.width, 1);
      return {
        width: target.width,
        pixels: Array.from(pixels, DataUtils.fromHalfFloat),
        scene: host.inspect(o[index]),
        texture: target.texture.uuid,
      };
    };
  };
});

try {
  const loadedAssets = [];
  const reportedErrors = [];
  page.on("response", (response) => {
    if (!["document", "script", "stylesheet"].includes(response.request().resourceType())) return;
    loadedAssets.push(response.body().then((body) => ({
      url: response.url(), status: response.status(), sha256: createHash("sha256").update(body).digest("hex"),
    })));
  });
  page.on("pageerror", (error) => reportedErrors.push(error.message));
  await page.goto(url);
  const status = page.locator("#status");
  const editor = page.getByLabel("Scene cue");
  const state = () => page.evaluate(() => window.rehearsalState());
  const waitStatus = (message, before = "") => page.waitForFunction(
    ({ text, before }) => {
      const current = document.querySelector("#status").textContent;
      return current.startsWith(text) && current !== before;
    }, { text: message, before },
  );
  await waitStatus("Scene committed");
  const bundle = await page.locator('script[type="module"]').getAttribute("src");
  const js = await (await page.request.get(new URL(bundle, page.url()).href)).body();
  // This rehearsal needs a foreground on o2 regardless of the default preset.
  const material = "osc().rotateDeg(noise(1).mult(45))";
  const starter = `const cube = React.createRef();
renderScene(<>
  <ambientLight intensity={0.65} />
  <directionalLight position={[2, 3, 4]} intensity={0.9} />
  <mesh ref={cube}>
    <boxGeometry />
    <TriodeMaterial signal={${material}} lighting="phong" />
  </mesh>
  <Spin target={cube} y={0.8} />
</>, o2, { clearAlpha: 0, controls: true });`;
  const previous = await status.textContent();
  await editor.fill(starter);
  await editor.press("Control+Shift+Enter");
  await waitStatus("Scene committed", previous);
  const start = performance.now();
  const initial = await state();
  if (new URL(url).searchParams.get("backend") === "webgl2") assert.equal(initial.renderer.backend, "webgl2");
  if (process.argv.includes("--require-webgpu")) {
    assert.equal(initial.renderer.backend, "webgpu");
    assert.equal(initial.renderer.adapter.isFallbackAdapter, false);
  }
  assert.equal(new Set(initial.targets.flat()).size, 8);
  assert.ok(initial.scene.mesh);
  const records = [];
  async function at(second) {
    const remaining = start + second * 1000 - performance.now();
    if (remaining > 0) await page.waitForTimeout(remaining);
  }
  async function cue(second, label, source, expected = "Scene committed", verify = () => {}) {
    await at(second);
    await editor.fill(source);
    const before = await state();
    const priorMessage = await status.textContent();
    const beforeInput = await page.evaluate(() => window.rehearsalInputs.length);
    const initiated = performance.now() - start;
    await editor.press("Control+Shift+Enter");
    await waitStatus(expected, priorMessage);
    if (expected === "Parse:") {
      await page.waitForFunction((startFrame) => window.rehearsalState().frame > startFrame + 2, before.frame);
    }
    const message = await status.textContent();
    const input = await page.evaluate(() => {
      const { presentations, ...input } = window.rehearsalInputs.at(-1);
      return input;
    });
    assert.equal(input.number, beforeInput + 1);
    assert.equal(input.source, source);
    const commit = Number(message.match(/Scene committed \((\d+)\)/)?.[1]);
    const after = Number.isFinite(commit)
      ? await page.evaluate((id) => window.rehearsalPublication(id), commit)
      : await state();
    if (Number.isFinite(commit)) assert.equal(input.commit, commit);
    assert.ok(after.frame > before.frame);
    assert.ok(after.presentedAt >= input.at);
    verify(before, after);
    const outputs = expected === "Parse:" ? {} : await page.evaluate(async () => ({
      o0: await window.rehearsalOutput(0), o1: await window.rehearsalOutput(1), o2: await window.rehearsalOutput(2),
    }));
    const screenshot = `${String(second).padStart(2, "0")}-${browserName}-stage.png`;
    await page.locator("#playground-canvas").screenshot({ path: path.join(evidence, screenshot) });
    records.push({
      label, input, initiated, observed: performance.now() - start, status: message,
      firstSubmittedFrame: Number.isFinite(commit) ? after.frame : null, before, after, outputs, screenshot,
    });
  }

  await cue(0, "Moving background", "osc(12, 0.1).modulate(noise(3), 0.15).out(o1); render(o1);",
    "Scene committed", (before, after) => {
      assert.equal(after.display, "o1");
      assert.notDeepEqual(after.samples, before.samples);
    });
  await cue(10, "Audience palette input 7", "osc(7, 0.12).color(0.2, 0.5, 0.95).out(o1);",
    "Scene committed", (_, after) => {
      assert.equal(after.display, "o1");
      assert.ok(after.samples.some(([r, g, b]) => b > g && g > r));
    });
  await cue(20, "Material edit", starter.replace(material, "src(o1).color(0.8, 1, 0.4)"),
    "Scene committed", (before, after) => {
      assert.equal(after.display, "o1");
      assert.equal(after.scene.mesh, before.scene.mesh);
      assert.equal(after.scene.camera, before.scene.camera);
    });
  await cue(30, "Foreground composite with trails",
    "src(o1).layer(src(o2)).blend(src(o0), 0.15).out(o0); render(o0);",
    "Scene committed", (_, after) => assert.equal(after.display, "o0"));
  await cue(40, "Motion edit", starter.replace("y={0.8}", "y={1.4}"),
    "Scene committed", (before, after) => {
      assert.equal(after.scene.mesh, before.scene.mesh);
      assert.ok(after.scene.rotation > before.scene.rotation);
    });
  await cue(50, "Broken JSX", "// @cue writes=o2\nrenderScene(<mesh>, o2);", "Parse:", (before, after) => {
    assert.equal(after.scene.commit, before.scene.commit);
    assert.equal(after.scene.mesh, before.scene.mesh);
    assert.ok(after.time > before.time);
  });
  await page.screenshot({ path: path.join(evidence, "rehearsal-" + browserName + "-broken.png") });
  await at(60);
  await page.evaluate(() => {
    const gate = new Promise((resolve) => { window.releaseRehearsal = resolve; });
    window.rehearsalGate = { then(resolve, reject) {
      return gate.then((value) => {
        window.rehearsalGateResumedAt = performance.now();
        return resolve(value);
      }, reject);
    } };
  });
  await editor.fill("await window.rehearsalGate;\n" + starter);
  await editor.press("Control+Shift+Enter");
  await waitStatus("Preparing cue");
  await cue(65, "Newer overlapping take", starter.replace("y={0.8}", "y={1.8}"),
    "Scene committed", (before, after) => assert.equal(after.scene.mesh, before.scene.mesh));
  const newest = await state();
  const releasedAt = await page.evaluate(() => {
    window.releaseRehearsal();
    return performance.now();
  });
  await at(75);
  const afterLateCue = await state();
  const resumedAt = await page.evaluate(() => window.rehearsalGateResumedAt);
  assert.ok(resumedAt >= releasedAt);
  assert.equal(afterLateCue.scene.commit, newest.scene.commit);
  await cue(85, "Prepared ending", "solid(0.03, 0.04, 0.18).out(o1); render(o1);",
    "Scene committed", (_, after) => {
      assert.equal(after.display, "o1");
      assert.ok(after.samples.every(([r, g, b]) => b > g && g > r), JSON.stringify(after.samples));
    });
  await page.screenshot({ path: path.join(evidence, "rehearsal-" + browserName + "-ending.png") });
  await at(90);
  const ending = await state();
  assert.deepEqual(ending.targets, initial.targets);
  assert.equal(ending.scene.mesh, initial.scene.mesh);
  assert.equal(ending.scene.camera, initial.scene.camera);
  assert.equal(records.length, 8);
  console.log(JSON.stringify({
    browserName, version: browser.version(), bundle, viewport: page.viewportSize(), loadedAssets: await Promise.all(loadedAssets),
    sha256: createHash("sha256").update(js).digest("hex"),
    elapsedMs: performance.now() - start, initial, ending, records, reportedErrors,
    inputs: await page.evaluate(() => window.rehearsalInputs), lateCue: { newest, releasedAt, resumedAt, afterLateCue },
  }, null, 2));
} finally {
  await browser.close();
}
