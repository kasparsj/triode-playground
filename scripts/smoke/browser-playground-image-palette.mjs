import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const playground = new URL(process.env.TRIODE_PLAYGROUND_URL ?? "http://127.0.0.1:8772/");
const extension = new URL("image-palette/", process.env.TRIODE_EXTENSIONS_URL ?? "http://127.0.0.1:8773/");
const backend = process.argv.includes("--force-webgl2") ? "webgl2" : "webgpu";
if (backend === "webgl2") playground.searchParams.set("backend", backend);
const screenshots = process.env.TRIODE_PALETTE_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });

function installProbe() {
  window.observeTriodePlayground = (runtime, _host, _, { DataUtils }) => {
    window.paletteProbe = {
      rendering: runtime.rendering,
      readStrip() {
        const { src, width, height } = runtime.s[0];
        if (!src || src.width !== 512 || src.height !== 1 || width !== 512 || height !== 1) return [];
        return Array.from(src.getContext("2d").getImageData(0, 0, 512, 1).data);
      },
      async sample(x) {
        const { read } = runtime.o[0].history;
        const pixels = await runtime.renderer.readRenderTargetPixelsAsync(
          read, Math.floor(read.width * x), Math.floor(read.height / 2), 1, 1,
        );
        return Array.from(pixels.subarray(0, 4), value => Math.round(DataUtils.fromHalfFloat(value) * 255));
      },
    };
  };
}

function colors(bytes) {
  const values = new Set();
  for (let i = 0; i < bytes.length; i += 4) values.add(bytes.slice(i, i + 4).join(","));
  return [...values].sort();
}

const knownColors = ["223,67,76,255", "48,158,117,255", "73,102,211,255", "230,173,59,255"].sort();
const patternA = [[0, 255, 0, 255], [255, 0, 0, 255]];
const patternB = [[0, 0, 255, 255], [255, 255, 0, 255]];

const browser = await chromium.launch({ channel: "chrome", headless: !process.argv.includes("--headed") });
try {
  const errors = [];
  const standalone = await browser.newPage({ viewport: { width: 900, height: 800 } });
  standalone.on("pageerror", error => errors.push(error.message));
  await standalone.goto(extension.href);
  const strip = standalone.locator("#palette");
  await strip.waitFor();
  const readStandalone = () => strip.evaluate(canvas => Array.from(
    canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data,
  ));
  const sampleStrip = await readStandalone();
  assert.ok(colors(sampleStrip).length >= 2);

  const knownResponse = await standalone.request.get(new URL("known-colors.png", extension).href);
  assert.ok(knownResponse.ok());
  await standalone.locator("#file").setInputFiles({
    name: "known-colors.png", mimeType: "image/png", buffer: await knownResponse.body(),
  });
  await standalone.getByRole("status").filter({ hasText: /^4 colors$/ }).waitFor();
  assert.deepEqual(colors(await readStandalone()), knownColors);
  if (screenshots) await standalone.screenshot({ path: join(screenshots, `palette-${backend}-upload.png`) });
  await standalone.getByRole("button", { name: "Use sample" }).click();
  await standalone.waitForFunction(expected => {
    const bytes = document.querySelector("#palette").getContext("2d").getImageData(0, 0, 512, 1).data;
    return expected.every((value, i) => value === bytes[i]);
  }, sampleStrip);
  assert.equal(await standalone.locator("#file").inputValue(), "");
  await standalone.close();
  console.log("Standalone sample, known-colors upload, and Use sample reset passed.");

  const page = await browser.newPage({ viewport: { width: 1120, height: 850 } });
  page.on("pageerror", error => errors.push(error.message));
  const failedRequests = [];
  const sampleRequests = [];
  page.on("request", request => {
    if (request.url() === new URL("sample.png", extension).href) sampleRequests.push(request.url());
  });
  page.on("requestfailed", request => {
    if (new URL(request.url()).origin === extension.origin) {
      failedRequests.push([request.url(), request.failure()?.errorText]);
    }
  });
  await page.addInitScript(installProbe);
  await page.goto(playground.href);
  const status = page.locator("#status");
  await status.filter({ hasText: /^Scene committed/ }).waitFor();
  const rendering = await page.evaluate(() => window.paletteProbe.rendering);
  assert.equal(rendering.backend, backend, JSON.stringify(rendering));
  if (backend === "webgpu") assert.equal(rendering.adapter.isFallbackAdapter, false);
  console.log(JSON.stringify({ chrome: browser.version(), rendering }));

  const editor = page.getByLabel("Scene cue");
  async function run(source) {
    const previous = await status.innerText();
    await editor.fill(source);
    await editor.press("Control+Shift+Enter");
    await page.waitForFunction(previous => {
      const current = document.querySelector("#status").innerText;
      return current !== previous && /^Scene committed/.test(current);
    }, previous).catch(async error => {
      throw new Error(`Cue status was "${await status.innerText()}"`, { cause: error });
    });
  }
  async function verifyStrip(expected) {
    const observed = await page.waitForFunction(expected => {
      const bytes = window.paletteProbe.readStrip();
      const actual = [bytes.slice(128 * 4, 129 * 4), bytes.slice(384 * 4, 385 * 4)];
      // Color Thief quantizes RGB clusters, so flat input colors can shift a few byte values.
      const matches = (pixel, swatch) => swatch.every((value, i) => Math.abs(value - pixel[i]) <= 8);
      if (expected.every(swatch => actual.some(pixel => matches(pixel, swatch)))) return actual;
    }, expected, { timeout: 8000 }).catch(async error => {
      const actual = colors(await page.evaluate(() => window.paletteProbe.readStrip()));
      throw new Error(`Expected palette ${expected.join(" / ")}, got ${actual.join(" / ")}. ${await status.innerText()}`, { cause: error });
    });
    await page.waitForFunction(async expected => {
      const gpu = await window.paletteProbe.sample(0.25);
      const other = await window.paletteProbe.sample(0.75);
      const close = (actual, swatch) => swatch.every((value, i) => Math.abs(value - actual[i]) <= 2);
      return close(gpu, expected[0]) && close(other, expected[1]);
    }, await observed.jsonValue());
    const swatches = colors(await page.evaluate(() => window.paletteProbe.readStrip()));
    assert.equal(swatches.length, 2);
    console.log(`GPU strip matches swatches ${swatches.join(" / ")}.`);
  }

  const split = "const split = () => gradient(0).r().thresh(0.4, 0);";
  await run(`await s0.initExtension(${JSON.stringify(extension.href)}, () => ({ swatchCount: 2 }), { input: o1 });
${split}
solid(1, 0, 0).mask(split()).add(solid(0, 1, 0).mask(split().invert())).out(o1);
src(s0).out(o0);
render(o0);`);
  const frame = page.frames().find(frame => frame.url() === extension.href);
  assert.ok(frame, "Expected the real Palette iframe");
  assert.equal(await page.locator('iframe[title="Triode extension"]').getAttribute("sandbox"), "allow-scripts");
  await verifyStrip(patternA);
  if (screenshots) await page.screenshot({ path: join(screenshots, `palette-${backend}-live-a.png`) });

  await run(`${split}
solid(0, 0, 1).mask(split()).add(solid(1, 1, 0).mask(split().invert())).out(o1);`);
  await verifyStrip(patternB);
  assert.ok(page.frames().includes(frame), "The existing iframe must receive the new pattern");
  assert.equal(sampleRequests.length, 0);
  if (screenshots) await page.screenshot({ path: join(screenshots, `palette-${backend}-live-b.png`) });
  console.log("Live two-pattern swatch changes and 512 × 1 returned texture passed on the same connection.");

  const detached = page.waitForEvent("framedetached", detached => detached === frame);
  await run(`await s0.initExtension(${JSON.stringify(extension.href)});
src(s0).out(o0);
render(o0);`);
  await detached;
  await page.waitForFunction(expected => {
    const actual = window.paletteProbe.readStrip();
    return actual.length === expected.length && expected.every((value, i) => value === actual[i]);
  }, sampleStrip);
  assert.equal(sampleRequests.length, 1);
  assert.deepEqual(failedRequests, []);
  assert.deepEqual(errors, []);
  console.log("Omitted input matched the standalone bundled sample exactly.");
} finally {
  await browser.close();
}
