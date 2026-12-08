import assert from "node:assert/strict";
import { chromium } from "playwright";
import { drawRange } from "../../src/presets/threejs/draw-range.js";

const url = process.env.TRIODE_PLAYGROUND_URL ?? "http://127.0.0.1:8772/playground/";
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
try {
  const author = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  await author.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: async (value) => { window.copiedShare = value; },
    });
  });
  const requests = [];
  author.on("request", (request) => requests.push(new URL(request.url())));
  await author.goto(url);
  await author.locator("#status").filter({ hasText: /^Scene committed/ }).waitFor();
  const source = "// Review this draft 🎛\nwindow.shareRuns = (window.shareRuns ?? 0) + 1;\nsolid(0.7, 0.1, 0.2).out(o0); render(o0);";
  await author.getByLabel("Scene cue").fill(source);
  await author.getByRole("button", { name: "Copy link" }).click();
  await author.waitForFunction(() => window.copiedShare);
  const shared = await author.evaluate(() => window.copiedShare);
  assert.equal(new URL(shared).searchParams.get("code"), source);
  assert.ok(requests.every((request) => request.origin === new URL(url).origin));

  const recipient = await browser.newPage();
  await recipient.goto(shared);
  const status = recipient.locator("#status");
  await status.filter({ hasText: /^Shared sketch loaded/ }).waitFor();
  assert.equal(await recipient.getByLabel("Scene cue").inputValue(), source);
  assert.equal(await recipient.evaluate(() => window.shareRuns), undefined);
  await recipient.getByLabel("Scene cue").press("Control+Shift+Enter");
  await status.filter({ hasText: /^Scene committed/ }).waitFor();
  assert.equal(await recipient.evaluate(() => window.shareRuns), 1);
  console.log("Standalone share link restored draft text in a fresh context and ran only on command.");

  const componentSource = "src/playground/components/particle-links.jsx";
  assert.ok(drawRange.code.includes(componentSource));
  for (const previousSource of [
    "site/playground-r3f/particle-links.jsx",
    "site/playground-r3f/components/particle-links.jsx",
  ]) {
    const historical = await browser.newPage();
    try {
      await historical.addInitScript(() => {
        window.observeTriodePlayground = (_runtime, host) => {
          const run = host.run;
          host.run = (lease, evaluate, options) => {
            window.sharedPresetRun = {
              replacePreset: options.replacePreset,
              distance: options.params.distance,
            };
            return run(lease, evaluate, options);
          };
        };
      });
      const code = drawRange.code.trimStart().replace(componentSource, previousSource);
      const link = new URL(url);
      link.searchParams.set("example", drawRange.id);
      link.searchParams.set("backend", "webgl2");
      link.searchParams.set("code", code);
      link.searchParams.set("params", JSON.stringify({ distance: 0.6 }));
      await historical.goto(link.href);
      const historicalStatus = historical.locator("#status");
      const editor = historical.getByLabel("Scene cue");
      await historicalStatus.filter({ hasText: /^Shared sketch loaded/ }).waitFor();
      assert.equal(await editor.inputValue(), code);
      assert.equal(await historical.locator("#param-distance").inputValue(), "0.6");
      assert.equal(await historical.evaluate(() => window.sharedPresetRun), undefined);
      await editor.press("Control+Shift+Enter");
      await historicalStatus.filter({ hasText: /^Scene committed/ }).waitFor();
      assert.deepEqual(await historical.evaluate(() => window.sharedPresetRun), {
        replacePreset: true,
        distance: 0.6,
      });
      assert.match(await historical.locator("#component-source-link").getAttribute("href"),
        /\/src\/playground\/components\/particle-links\.jsx$/);
    } finally {
      await historical.close();
    }
  }
  console.log("Both historical Draw Range links replayed with stock-preset replacement and their saved parameter.");
} finally {
  await browser.close();
}
