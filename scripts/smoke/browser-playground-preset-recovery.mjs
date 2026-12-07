import assert from "node:assert/strict";
import { chromium, firefox } from "playwright";
import { editorExamples } from "../../site/playground-r3f/example-ports.js";

const PAGE_TIMEOUT_MS = 45000;

function installPlaygroundCapture() {
  window.observeTriodePlayground = (runtime) => {
    const { canvas, rendering, presentation } = runtime;
    const copy = document.createElement('canvas');
    const context = copy.getContext('2d', { willReadFrequently: true });
    window.triodeRendering = rendering;
    const readPixels = () => {
      const { width, height } = canvas;
      if (copy.width !== width || copy.height !== height) Object.assign(copy, { width, height });
      context.globalCompositeOperation = 'copy';
      context.drawImage(canvas, 0, 0);
      return context.getImageData(0, 0, width, height).data;
    };

    const tick = runtime.tick.bind(runtime);
    const draw = presentation.draw;
    let seed = 17;
    runtime.synth.random.setfn(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    });
    // Allow pending cues to commit without advancing the trail between samples.
    runtime.tick = () => {
      if (document.getElementById("status").textContent.startsWith("Preparing")) tick(0);
    };
    window.sampleTrailFrame = () => {
      let sample;
      presentation.draw = function (...args) {
        draw.apply(this, args);
        const pixels = readPixels();
        sample = {
          corner: Array.from(pixels.subarray(0, 3)),
          visible: pixels.some((channel, index) => index % 4 !== 3 && channel !== 0),
        };
      };
      try {
        tick(1000 / 60);
        return sample;
      } finally {
        presentation.draw = draw;
      }
    };
    window.rejectNextTrailDraw = () => {
      const output = runtime.o[2];
      const prepare = output.prepareGraph;
      output.prepareGraph = (...args) => {
        output.prepareGraph = prepare;
        const graph = prepare.apply(output, args);
        graph.passes[0].draw = () => { throw new Error("Injected trail draw failure"); };
        return graph;
      };
    };
  };
}

const checkTrailSwitch = async (browser, baseUrl) => {
  const page = await browser.newPage({ viewport: { width: 1260, height: 900 } });
  const status = page.locator("#status");
  const picker = page.locator("#example-select");
  const editor = page.getByLabel("Scene cue");
  const terrain = "terrain-displacement-jsx";
  const rejectedPreset = editorExamples.find(({ id }) => id === "line-loop-thread-jsx");
  const waitForStatus = (prefix, previous = "") => page.waitForFunction(({ prefix, previous }) => {
    const current = document.getElementById("status").textContent;
    return current !== previous && current.startsWith(prefix);
  }, { prefix, previous }, { timeout: PAGE_TIMEOUT_MS });
  const selectPreset = async (id, prefix) => {
    const previous = await status.textContent();
    await picker.selectOption(id);
    await waitForStatus(prefix, previous);
  };
  const runCue = async (source) => {
    const previous = await status.textContent();
    await editor.fill(source);
    await editor.press("Control+Shift+Enter");
    await waitForStatus("Scene committed", previous);
  };
  const sampleFrame = async () => {
    const sample = await page.evaluate(() => window.sampleTrailFrame());
    assert.ok(sample, "Expected the trail probe to present a frame");
    return sample;
  };

  page.on("dialog", dialog => dialog.accept());
  try {
    await page.addInitScript(installPlaygroundCapture);
    const url = new URL(baseUrl);
    url.searchParams.set("example", terrain);
    await page.goto(url.href, { timeout: PAGE_TIMEOUT_MS });
    await waitForStatus("Scene committed");
    const rendering = await page.evaluate(() => window.triodeRendering);
    console.log(JSON.stringify({ probe: "trail-switch", browser: browser.version(), rendering }));

    const { corner: terrainCorner } = await sampleFrame();
    assert.ok(terrainCorner.some(channel => channel > 32), "Terrain must render a colored corner");

    await runCue("solid(0.7, 0.2, 0.1, 1).out(o2); render(o2);");
    const { corner: seededCorner } = await sampleFrame();
    assert.ok(seededCorner[0] > 128 && seededCorner[1] < 128, "The trail output has a colored history");
    await runCue("src(o2).out(o2); render(o2);");
    assert.deepEqual((await sampleFrame()).corner, seededCorner, "The active cue reads the seeded history");

    await page.evaluate(() => window.rejectNextTrailDraw());
    await selectPreset(rejectedPreset.id, "Draw:");
    assert.match(await page.locator("#error").textContent(), /Injected trail draw failure/);
    assert.equal(await picker.inputValue(), rejectedPreset.id);
    assert.equal(await editor.inputValue(), rejectedPreset.code.trimStart());
    const rejected = await sampleFrame();
    assert.deepEqual(rejected.corner, seededCorner, "Rejected trail cue preserves the prior o2 pixels");
    assert.equal(await page.locator("#stage-fallback").isHidden(), true,
      "The retained frame must not be covered by the fallback");
    const canvas = page.locator("#playground-canvas");
    assert.equal(await canvas.getAttribute("aria-hidden"), null);
    await canvas.scrollIntoViewIfNeeded();
    assert.equal(await canvas.evaluate(element => {
      const { left, top } = element.getBoundingClientRect();
      return document.elementFromPoint(left + 2, top + 2) === element;
    }), true, "The canvas paints the retained colored corner without an overlay");

    await selectPreset("points-trail-jsx", "Scene committed");
    const points = await sampleFrame();
    assert.deepEqual(points.corner, [0, 0, 0], "Points Trail begins with clean history after Terrain");
    assert.ok(points.visible, "Points Trail draws immediately after the switch");
    console.log(JSON.stringify({ browser: browser.browserType().name(), version: browser.version(),
      rendering, terrainCorner, seededCorner, rejected, points }));
  } finally {
    await page.close();
  }
};


const url = new URL(process.env.TRIODE_PLAYGROUND_URL ?? "http://127.0.0.1:8772/playground/");
const bundledChromium = process.argv.includes("--bundled-chromium");
if (bundledChromium) url.searchParams.set("backend", "webgl2");
const useFirefox = process.argv.includes("--firefox");
const browser = await (useFirefox ? firefox : chromium).launch(useFirefox
  ? { firefoxUserPrefs: { "dom.webgpu.enabled": false, "webgl.force-enabled": true } }
  : bundledChromium
    ? { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] }
    : { channel: "chrome" });
try {
  await checkTrailSwitch(browser, url);
} finally {
  await browser.close();
}
