import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, firefox } from "playwright";
import { installStageEvidence, visibleStageScreenshot } from "./browser-stage-evidence.mjs";

const browserName = process.argv.includes("--firefox") ? "firefox" : "chromium";
const browser = await (browserName === "firefox" ? firefox : chromium).launch(
  browserName === "chromium" ? { channel: "chrome" } : { firefoxUserPrefs: { "dom.webgpu.enabled": false, "webgl.force-enabled": true } },
);
const page = await browser.newPage({ viewport: { width: 1280, height: 980 }, deviceScaleFactor: 1 });
const url = process.env.TRIODE_PLAYGROUND_URL ?? "http://127.0.0.1:8773/";
const evidence = process.env.TRIODE_REHEARSAL_OUTPUT ?? ".omx/evidence/triode-playground-r3f";
const visiblePoints = [0.51, 0.53, 0.56, 0.59, 0.62, 0.66, 0.73, 0.81, 0.91];
await mkdir(evidence, { recursive: true });
await page.addInitScript(installStageEvidence);
await page.addInitScript((points) => {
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
    const { exposedStage, outputRow, stageRow, witnessDraw } = window.stageEvidence;
    const draw = runtime.presentation.draw.bind(runtime.presentation);
    const graphIds = new WeakMap();
    let serial = 0;
    const graphs = () => o.map((output) => output.passes.map((pass) => {
      if (!graphIds.has(pass)) graphIds.set(pass, ++serial);
      return graphIds.get(pass);
    }));
    const recent = [];
    let rows;
    let overlap;
    let scoreEnd;
    let ending;
    let frame = 0;
    let last;
    const status = document.querySelector("#status");
    new MutationObserver(() => {
      const input = inputs.at(-1);
      if (!input || input.commit !== undefined || input.rejection || !status.textContent.startsWith("Parse:")) return;
      const range = status.dataset.range.split(":").map(Number);
      if (range[0] === input.range[0] && range[1] === input.range[1]) {
        input.rejection = { at: performance.now(), message: status.textContent, range, boundary: "editor parse report" };
      }
    }).observe(status, { childList: true, subtree: true, characterData: true });
    runtime.presentation.draw = (...args) => {
      const result = draw(...args);
      const presentedAt = performance.now();
      const pixels = stageRow(canvas);
      last = {
        frame: ++frame, presentedAt, time: synth.time, points,
        samples: points.map((fraction) => {
          const offset = Math.floor(canvas.width * fraction) * 4;
          return pixels.slice(offset, offset + 4);
        }),
        size: [canvas.width, canvas.height], display: args[1].label,
        exposed: document.querySelector("#stage-fallback").hidden && !canvas.hidden
          && document.visibilityState === "visible" && exposedStage(canvas, points),
        scene: host.inspect(synth.o2),
        publications: o.map((output) => host.inspect(output).commit),
        graphs: graphs(),
        targets: o.map(({ history }) => [history.read.texture.uuid, history.write.texture.uuid].sort()),
        renderer: runtime.rendering,
      };
      witnessDraw(canvas, last);
      recent.push(last);
      if (scoreEnd && !ending && presentedAt >= scoreEnd) ending = last;
      if (recent.length > 32) recent.shift();
      const input = inputs.at(-1);
      if (input && input.presentations.length < 45) input.presentations.push(last);
      if (overlap) {
        const event = { ...last };
        overlap.frames.push(event);
        const samples = [0, 1, 2].map(async (index) => {
          const { rgba, width } = await outputRow(runtime.renderer, o[index], DataUtils.fromHalfFloat);
          return points.map((fraction) => {
            const offset = Math.floor(width * fraction) * 4;
            return rgba.slice(offset, offset + 4);
          });
        });
        overlap.pending.push(Promise.all(samples).then((outputs) => { event.outputs = outputs; },
          (error) => { event.readError = error.message; }));
      }
      if (rows && rows.frames.length < rows.limit) {
        const encode = (rgba) => btoa(String.fromCharCode(...rgba));
        const capture = { ...last, pixels: encode(pixels), state: "pending" };
        rows.frames.push(capture);
        const reads = [0, 1, 2].map((index) => outputRow(runtime.renderer, o[index], DataUtils.fromHalfFloat));
        rows.pending.push(Promise.all(reads).then((outputs) => {
          capture.outputs = outputs.map(({ rgba, ...output }) => ({ ...output, rgba: encode(rgba) }));
          capture.state = "ready";
        }, (error) => { capture.state = error.message; }));
      }
      return result;
    };
    window.rehearsalState = () => last;
    const run = host.run.bind(host);
    host.run = (lease, evaluate, options) => {
      const input = inputs.at(-1);
      const record = input?.source.startsWith("await window.rehearsalGate;");
      if (input) input.hostStartedAt = performance.now();
      const evaluateCue = record ? async (...args) => {
        try { return await evaluate(...args); }
        finally {
          input.bodyCompletedAt = performance.now();
          input.bodyCompletedAfterFrame = frame;
        }
      } : evaluate;
      return run(lease, evaluateCue, options).then((result) => {
        const id = typeof result === "number" ? result : result.id;
        if (input) Object.assign(input, { commit: id, graphs: graphs(), resolvedAt: performance.now() });
        return result;
      }, (error) => {
        if (input) input.rejection = { at: performance.now(), message: error.message };
        throw error;
      });
    };
    window.rehearsalCapture = {
      scheduleEnd: () => {
        const start = performance.now();
        scoreEnd = start + 90000;
        return start;
      },
      ending: () => ending,
      arm: (limit) => { rows = { limit, frames: [], pending: [] }; },
      finish: async () => {
        const capture = rows;
        rows = undefined;
        await Promise.all(capture.pending);
        return capture.frames;
      },
      startOverlap: () => { overlap = { frames: [], pending: [] }; },
      finishOverlap: async () => {
        const result = overlap;
        overlap = undefined;
        await Promise.all(result.pending);
        return result.frames;
      },
      partial: () => ({
        rows: rows?.frames, overlap: overlap?.frames, recent, inputs,
      }),
    };
  };
}, visiblePoints);

const records = [];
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
  const browserStart = await page.evaluate(() => window.rehearsalCapture.scheduleEnd());
  const initial = await state();
  if (new URL(url).searchParams.get("backend") === "webgl2") assert.equal(initial.renderer.backend, "webgl2");
  if (process.argv.includes("--require-webgpu")) {
    assert.equal(initial.renderer.backend, "webgpu");
    assert.equal(initial.renderer.adapter.isFallbackAdapter, false);
  }
  assert.equal(new Set(initial.targets.flat()).size, 8);
  assert.ok(initial.scene.mesh);
  async function at(second) {
    const remaining = start + second * 1000 - performance.now();
    if (remaining > 0) await page.waitForTimeout(remaining);
  }
  const point = (rgba, x) => rgba.subarray(x * 4, x * 4 + 4);
  const near = (a, b, delta = 8) => a.every((value, index) => Math.abs(value - b[index]) <= delta);
  const ready = (event) => event.state === "ready";
  const drawAfter = (frame, count) => page.waitForFunction(
    ({ frame, count }) => window.rehearsalState().frame >= frame + count, { frame, count });
  const sameGraph = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  async function cue(second, label, source, expected = "Scene committed", verify = () => {}) {
    // Arm before the scheduled cue so both sides of the edit contain stage-bound rows.
    await at(second - (expected === "Parse:" ? 0.5 : 0.1));
    await page.evaluate(() => window.rehearsalCapture.arm(140));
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
    if (Number.isFinite(commit)) assert.equal(input.commit, commit);
    else {
      assert.equal(input.hostStartedAt, undefined);
      assert.match(input.rejection.message, /^Parse:/);
    }
    const followingDraws = ["Foreground composite with trails", "Motion edit"].includes(label) || expected === "Parse:" ? 54 : 16;
    await drawAfter((await state()).frame, followingDraws);
    const raw = await page.evaluate(() => window.rehearsalCapture.finish());
    const record = { label, input, initiated, status: message, before, frames: raw };
    records.push(record);
    assert.ok(raw.every(ready), JSON.stringify(raw.filter((event) => !ready(event)).map(({ frame, state }) => ({ frame, state }))));
    const frames = raw.map(({ pixels, outputs, ...event }) => ({ ...event, pixels: Buffer.from(pixels, "base64"),
      outputs: outputs.map(({ rgba, ...output }) => ({ ...output, rgba: Buffer.from(rgba, "base64") })) }));
    const pre = frames.filter(({ presentedAt }) => presentedAt < input.at);
    if (!Number.isFinite(commit)) {
      assert.ok(frames.filter(({ presentedAt }) => presentedAt >= input.at)
        .every((event) => sameGraph(event.graphs, before.graphs) && event.scene.commit === before.scene.commit
          && event.display === before.display), "The parser must leave every intervening stage on the installed graph");
    } else {
      assert.ok(!sameGraph(input.graphs, before.graphs), "The new Run must install a new graph");
    }
    const candidates = frames.filter((event) => event.exposed && (Number.isFinite(commit)
      ? event.presentedAt >= input.at && sameGraph(event.graphs, input.graphs)
      : event.presentedAt >= input.rejection.at && sameGraph(event.graphs, before.graphs)));
    assert.ok(candidates.length > 2, label);
    const after = verify(pre, candidates, frames) ?? candidates[0];
    record.firstSubmittedFrame = Number.isFinite(commit) ? candidates[0].frame : null;
    record.match = after.frame;
    if (after.trail) record.trail = after.trail;
    if (after.motion) record.motion = after.motion;
    assert.ok(after, label);
    assert.ok(after.frame > before.frame);
    assert.ok(after.presentedAt >= input.at);
    const screenshot = `${String(second).padStart(2, "0")}-${browserName}-visible.png`;
    const visible = await visibleStageScreenshot(page, path.join(evidence, screenshot), visiblePoints,
      { limit: 10, waitMs: 480 });
    record.corroboration = { screenshot, ...visible };
    const { draw } = visible.after;
    assert.ok(draw.frame >= after.frame && draw.presentedAt >= after.presentedAt);
    assert.equal(draw.display, after.display);
    assert.ok(sameGraph(draw.graphs, after.graphs));
    assertVisibleCue(label, visible.after.pixels);
    return record;
  }

  const someX = (event, test) => {
    const width = event.outputs[0].width;
    for (let x = Math.ceil(width * 0.51); x < width - 1; x++) if (test(x)) return true;
    return false;
  };
  const output = (event, slot, x) => point(event.outputs[slot].rgba, x);
  const gray = ([r, g, b]) => Math.max(r, g, b) - Math.min(r, g, b) <= 5;
  const blue = ([r, g, b]) => b - g >= 8 && g - r >= 8;
  function assertVisibleCue(label, pixels) {
    const foreground = pixels.slice(0, 5);
    const background = pixels.slice(-3);
    if (label === "Moving background") {
      assert.ok(pixels.every(gray) && pixels.some(([r]) => r > 20));
    } else if (label === "Audience palette input 7" || label === "Material edit") {
      assert.ok(pixels.filter(blue).length >= 2);
    } else if (label === "Foreground composite with trails") {
      assert.ok(foreground.some(([r, g, b]) => g > Math.max(r, b) && g > 6));
      assert.ok(background.some(blue));
    } else if (label === "Prepared ending") {
      assert.ok(pixels.every(([r, g, b]) => b > g && g > r && b < 60 && near([r, g, b], pixels[0].slice(0, 3), 2)));
    } else {
      assert.ok(foreground.some(([r, g, b]) => r > 15 && gray([r, g, b])));
      assert.ok(background.some(blue));
    }
  }
  const nearStage = (event, slot, x) => near(point(event.pixels, x), output(event, slot, x));
  const layer = (background, foreground) => {
    const alpha = foreground[3] / 255;
    return Array.from(background, (value, index) => index === 3 ? Math.min(255, value + foreground[3])
      : value * (1 - alpha) + foreground[index] * alpha);
  };
  const trailBlend = (current, history) => current.map((value, index) => value * 0.85 + history[index] * 0.15);
  const requireMatch = (events, predicate, label) => {
    const match = events.find(predicate);
    assert.ok(match, label);
    return match;
  };
  const previousFrame = (frames, event) => frames.find(({ frame }) => frame === event.frame - 1);
  const retainedTrail = (event, frames, requireVacated = true) => {
    const prev = previousFrame(frames, event);
    const earlier = prev && previousFrame(frames, prev);
    if (!earlier || event.display !== "o0") return false;
    return someX(event, (x) => {
      const current = point(event.pixels, x);
      const background = output(prev, 1, x);
      const older = output(prev, 0, x);
      const occupied = output(earlier, 2, x);
      const vacated = output(prev, 2, x);
      const plain = layer(background, vacated);
      const expected = trailBlend(plain, older);
      if (older[3] <= 230) return false;
      if (requireVacated && (occupied[3] <= 230 || vacated[3] >= 8 || output(event, 2, x)[3] >= 8)) return false;
      if (near(current, plain, 4) || !near(current, expected, 2) || !nearStage(event, 0, x)) return false;
      event.trail = { x, occupiedFrame: earlier.frame, historyFrame: prev.frame, presentFrame: event.frame,
        stage: [...current], noHistory: [...plain], previousComposite: [...older],
        occupied: [...occupied], vacated: [...vacated], expected };
      return true;
    });
  };

  await cue(0, "Moving background", "osc(12, 0.1).modulate(noise(3), 0.15).out(o1); render(o1);",
    "Scene committed", (before, after) => {
      const match = requireMatch(after, (event) => event.display === "o1"
        && someX(event, (x) => gray(output(event, 1, x)) && nearStage(event, 1, x)
          && !near(point(event.pixels, x), point((before.at(-1) ?? after[0]).pixels, x), 25)), "Moving gray stage");
      assert.ok(after.some((event) => !sameGraph(event.samples, match.samples)));
      return match;
    });
  await cue(10, "Audience palette input 7", "osc(7, 0.12).color(0.2, 0.5, 0.95).out(o1);",
    "Scene committed", (before, after) => {
      assert.ok(before.at(-1).samples.every(gray));
      return requireMatch(after, (event) => event.display === "o1"
        && event.samples.filter(blue).length >= 2 && someX(event, (x) => blue(output(event, 1, x))
          && nearStage(event, 1, x)), "Blue/green/red palette separation on multiple stripes");
    });
  await cue(20, "Material edit", starter.replace(material, "src(o1).color(0.8, 1, 0.4)"),
    "Scene committed", (before, after) => {
      const prior = before.at(-1);
      assert.ok(someX(prior, (x) => {
        const pixel = output(prior, 2, x);
        return pixel[3] > 240 && pixel[0] > 50 && gray(pixel);
      }));
      return requireMatch(after, (event) => event.display === "o1"
        && event.scene.mesh === prior.scene.mesh && event.scene.camera === prior.scene.camera
        && someX(event, (x) => {
          const [red, green, blue, alpha] = output(event, 2, x);
          const producer = output(event, 1, x);
          return alpha > 240 && green > 30 && green > blue && green > red && producer[2] > producer[1]
            && nearStage(event, 1, x) && near([red / green, blue / green],
              [0.8 * producer[0] / producer[1], 0.4 * producer[2] / producer[1]], 0.16);
        }), "Tinted mesh is present in o2 while o1 stays on stage");
    });
  await cue(30, "Foreground composite with trails",
    "src(o1).layer(src(o2)).blend(src(o0), 0.15).out(o0); render(o0);",
    "Scene committed", (_, after, frames) => {
      requireMatch(after, (event) => {
        const prev = previousFrame(frames, event);
        return prev && event.display === "o0" && someX(event, (x) => {
          const foreground = output(prev, 2, x);
          const current = point(event.pixels, x);
          return foreground[3] > 240 && foreground[1] > foreground[2] && foreground[1] > 30
            && nearStage(event, 0, x) && near(current, foreground, 35)
            && !near(current, output(prev, 1, x), 12);
        });
      }, "Earlier authored tint retained in the downstream composite");
      return requireMatch(after, (event) => retainedTrail(event, frames), "Fading prior-frame trail in a vacated mesh pixel");
    });
  await cue(40, "Motion edit", starter.replace("y={0.8}", "y={1.4}"),
    "Scene committed", (before, after, frames) => {
      const slope = (events) => {
        const first = events[0];
        const last = events.at(-1);
        return (last.scene.rotation - first.scene.rotation) / (last.time - first.time);
      };
      assert.ok(before.length >= 2);
      const prior = before.at(-1);
      const first = after[0];
      assert.equal(first.scene.mesh, prior.scene.mesh);
      assert.equal(first.scene.camera, prior.scene.camera);
      assert.equal(first.display, "o0");
      assert.ok(slope(after) > slope(before) + 0.35);
      assert.ok(Math.abs((first.scene.rotation - prior.scene.rotation) - slope(after) * (first.time - prior.time)) < 0.15);
      const visibleMotion = after.filter((event) => {
        const producer = previousFrame(frames, event);
        const earlier = producer && previousFrame(frames, producer);
        if (!earlier || !sameGraph(producer.graphs, event.graphs) || !sameGraph(earlier.graphs, event.graphs)) return false;
        return someX(event, (x) => {
          const current = point(event.pixels, x);
          const oldPixel = point(producer.pixels, x);
          const foreground = output(producer, 2, x);
          const background = output(producer, 1, x);
          const olderForeground = output(earlier, 2, x);
          const history = output(producer, 0, x);
          const expected = trailBlend(layer(background, foreground), history);
          const entered = foreground[3] >= 240 && olderForeground[3] < 24;
          const vacated = foreground[3] < 24 && olderForeground[3] >= 240;
          if ((!entered && !vacated) || near(current, oldPixel, 10) || (entered && near(current, background, 10))
            || !near(current, expected, 3) || !nearStage(event, 0, x)) return false;
          event.motion = { x, producer: producer.frame, current: [...current], previous: [...oldPixel],
            foreground: [...foreground], previousForeground: [...olderForeground], background: [...background], expected };
          return true;
        });
      });
      assert.ok(visibleMotion.length >= 2, "Visible foreground must move with the faster producer");
      return visibleMotion[0];
    });
  await cue(50, "Broken JSX", "// @cue writes=o2\nrenderScene(<mesh>, o2);", "Parse:", (before, after, frames) => {
    const prior = before.at(-1);
    assert.ok(after.every((event) => event.scene.commit === prior.scene.commit
      && event.scene.mesh === prior.scene.mesh && event.scene.camera === prior.scene.camera && event.display === prior.display));
    assert.ok(after.some((event) => event.scene.rotation !== prior.scene.rotation
      && !event.outputs[2].rgba.equals(prior.outputs[2].rgba)));
    assert.ok(before.some((event) => retainedTrail(event, frames, false)));
    return requireMatch(after, (event) => retainedTrail(event, frames, false),
      "The retained composite keeps its history after the parse rejection");
  });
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
    "Scene committed", (before, after) => {
      assert.equal(after[0].scene.mesh, before.at(-1).scene.mesh);
      assert.equal(after[0].scene.camera, before.at(-1).scene.camera);
      assert.equal(after[0].scene.commit > before.at(-1).scene.commit, true);
    });
  await page.evaluate(() => window.rehearsalCapture.startOverlap());
  await drawAfter((await state()).frame, 2);
  const newest = await state();
  const releasedAt = await page.evaluate(() => {
    window.releaseRehearsal();
    return performance.now();
  });
  await at(75);
  const afterLateCue = await state();
  const resumedAt = await page.evaluate(() => window.rehearsalGateResumedAt);
  const overlap = await page.evaluate(() => window.rehearsalCapture.finishOverlap());
  const older = await page.evaluate(() => window.rehearsalInputs.find(({ source }) => source.startsWith("await window.rehearsalGate;")));
  assert.ok(resumedAt >= releasedAt);
  assert.ok(older.bodyCompletedAt >= resumedAt);
  assert.match(older.rejection.message, /superseded/i);
  assert.equal(older.commit, undefined);
  assert.ok(overlap.length > 3 && overlap[0].presentedAt < releasedAt
    && overlap[0].frame <= older.bodyCompletedAfterFrame + 1
    && overlap.at(-1).frame > older.bodyCompletedAfterFrame);
  assert.ok(overlap.every((event, index) => event.exposed && event.frame === overlap[0].frame + index
    && event.display === newest.display && event.scene.commit === newest.scene.commit
    && event.scene.mesh === newest.scene.mesh && event.scene.camera === newest.scene.camera
    && sameGraph(event.graphs, newest.graphs) && sameGraph(event.publications, newest.publications)
    && !event.readError && event.outputs));
  assert.ok(overlap.slice(1).every((event, index) => {
    const [history, background, foreground] = overlap[index].outputs;
    return event.samples.every((stage, point) => near(stage, event.outputs[0][point], 3)
      && near(stage, trailBlend(layer(background[point], foreground[point]), history[point]), 5));
  }), "Every held-overlap stage draw must match the newer graph and its preceding producer pixels");
  assert.ok(overlap.some((event) => !sameGraph(event.samples, overlap[0].samples)));
  assert.ok(overlap.slice(1).every((event, index) => {
    const previous = overlap[index];
    const expected = 1.8 * (event.time - previous.time);
    return Math.abs(event.scene.rotation - previous.scene.rotation - expected) < 0.075;
  }), "The newer motion must retain phase through the older cue's completion");
  assert.equal(afterLateCue.scene.commit, newest.scene.commit);
  await cue(85, "Prepared ending", "solid(0.03, 0.04, 0.18).out(o1); render(o1);",
    "Scene committed", (_, after) => requireMatch(after, (event) => event.display === "o1"
      && event.samples.every(([r, g, b, a]) => b > g && g > r && b < 60 && a === 255)
      && event.samples.every((pixel) => near(pixel, event.samples[0], 2)), "Uniform dark-blue ending"));
  await at(90);
  await page.waitForFunction(() => window.rehearsalCapture.ending());
  const ending = await page.evaluate(() => window.rehearsalCapture.ending());
  assert.deepEqual(ending.targets, initial.targets);
  assert.equal(ending.scene.mesh, initial.scene.mesh);
  assert.equal(ending.scene.camera, initial.scene.camera);
  assert.equal(records.length, 8);
  console.log(JSON.stringify({
    browserName, version: browser.version(), bundle, viewport: page.viewportSize(), loadedAssets: await Promise.all(loadedAssets),
    sha256: createHash("sha256").update(js).digest("hex"),
    elapsedMs: ending.presentedAt - browserStart, browserStart, rowEncoding: "base64 RGBA8",
    initial, ending, records, reportedErrors,
    inputs: await page.evaluate(() => window.rehearsalInputs),
    lateCue: { newest, releasedAt, resumedAt, older, overlap, afterLateCue },
  }, null, 2));
} catch (error) {
  const partial = await page.evaluate(() => window.rehearsalCapture?.partial())
    .catch((cause) => ({ error: cause.message }));
  await writeFile(path.join(evidence, "partial-rehearsal.json"), JSON.stringify({ error: error.message, records, partial }));
  throw error;
} finally {
  await browser.close();
}
