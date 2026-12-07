import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, firefox } from "playwright";
import { editorExamples } from "../../site/playground-r3f/example-ports.js";

const locationArg = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
if (!locationArg)
  throw new Error(
    "Provide the URL of a served site build, including the project or version root.",
  );
const root = new URL(locationArg.replace(/\/?$/, "/"));
const browserType = process.argv.includes("--firefox") ? firefox : chromium;
const screenshotDir = process.env.TRIODE_PRESENTATION_SCREENSHOTS;
const preset = editorExamples.find(({ id }) => id === "textured-box-jsx");
const source = preset.code.trimStart();

if (screenshotDir) await fs.mkdir(screenshotDir, { recursive: true });

async function screenshot(page, name) {
  const file =
    screenshotDir &&
    path.join(screenshotDir, `${browserType.name()}-${name}.png`);
  return page.screenshot({ path: file });
}

async function waitForCommit(page, previous = "") {
  await page.waitForFunction((previous) => {
    const status = document.querySelector("#status");
    return (
      status?.textContent !== previous &&
      status?.textContent.startsWith("Scene committed")
    );
  }, previous);
}

async function rendererRecovery(browser, backend = "webgl2") {
  const webgl = backend === "webgl2";
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript((webgl) => {
    if (webgl) Object.defineProperty(navigator, "gpu", { configurable: true, value: undefined });
    else if (window.GPUDevice) {
      // Three ignores deliberate destruction. Deliver the native loss on the
      // unexpected-loss path while using a real device and renderer.
      const { prototype } = window.GPUDevice;
      const { get: lost } = Object.getOwnPropertyDescriptor(prototype, "lost");
      Object.defineProperty(prototype, "lost", {
        configurable: true,
        get() {
          return lost.call(this).then(info => info.reason === "destroyed"
            ? { reason: "unknown", message: info.message }
            : info);
        },
      });
    }
    const createContext = window.HTMLCanvasElement.prototype.getContext;
    window.HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
      if (kind.startsWith("webgl") && window.sessionStorage.getItem("test-block-renderer")) return null;
      const created = createContext.call(this, kind, ...args);
      if (kind === "webgl2" && this.id === "playground-canvas" && created) window.testStageContext = created;
      return created;
    };
    window.observeTriodePlayground = runtime => {
      window.testStageRendering = runtime.rendering;
      window.loseTestRenderer = runtime.rendering.backend === "webgpu"
        ? () => runtime.renderer.backend.device.destroy()
        : () => {
          const ext = window.testStageContext.getExtension("WEBGL_lose_context");
          if (!ext) throw new Error("The browser cannot force WebGL context loss");
          ext.loseContext();
        };
    };
    const makeStream = () => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 8;
      const ctx = canvas.getContext("2d");
      ctx.fillRect(0, 0, 8, 8);
      return canvas.captureStream();
    };
    navigator.mediaDevices.getDisplayMedia = async () => {
      const stream = makeStream();
      window.committedTrack = stream.getTracks()[0];
      return stream;
    };
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
      const stream = makeStream();
      window.lateTrack = stream.getTracks()[0];
      window.releaseMedia = () => resolve(stream);
    });
  }, webgl);
  const url = new URL(`playground/index.html?example=${preset.id}`, root);
  url.searchParams.set("params", '{"frequency":13}');
  try {
    const page = await context.newPage();
    const error = page.locator("#error");
    const still = page.locator("#stage-still");
    const retry = page.locator("#retry-renderer-btn");
    const editor = page.locator("#code-editor");
    if (webgl) {
      await page.goto(new URL("playground/", root).href);
      await page.evaluate(() => window.sessionStorage.setItem("test-block-renderer", "1"));
      await page.goto(url.href);
      await error.waitFor();
      assert.match(await error.textContent(), /graphics|renderer|webgl/i);
      assert.ok(await still.isVisible());
      await still.evaluate(image => image.decode());
      assert.match(await still.getAttribute("alt"), /Textured Box/);
      await screenshot(page, "renderer-startup-still");
      await page.emulateMedia({ colorScheme: "dark" });
      await screenshot(page, "renderer-startup-still-dark");
      await page.evaluate(() => window.sessionStorage.removeItem("test-block-renderer"));
      await retry.click();
    } else {
      await page.goto(url.href);
    }
    await waitForCommit(page);
    const rendering = await page.evaluate(() => window.testStageRendering);
    console.log(JSON.stringify({ browser: browser.version(), rendererRecovery: rendering }));
    assert.equal(rendering.backend, backend);
    const frequency = page.getByRole("spinbutton", { name: "Frequency value" });
    assert.equal(await frequency.inputValue(), "13");

    const status = page.locator("#status");
    const previous = await status.textContent();
    await editor.fill("s0.initScreen();");
    await editor.press("Control+Shift+Enter");
    await waitForCommit(page, previous);
    await editor.fill("s1.initCam();");
    await editor.press("Control+Shift+Enter");
    await page.waitForFunction(() => Boolean(window.releaseMedia));
    assert.equal(await page.evaluate(() => window.committedTrack.readyState), "live");
    await editor.fill(source);
    await page.evaluate(() => window.loseTestRenderer());
    await retry.waitFor();
    assert.ok(await still.isVisible());
    const committedEnded = page.waitForFunction(
      () => window.committedTrack.readyState === "ended", null, { timeout: 5000 },
    );
    await page.evaluate(() => window.releaseMedia());
    const lateEnded = page.waitForFunction(
      () => window.lateTrack.readyState === "ended", null, { timeout: 5000 },
    );
    const tracks = await Promise.allSettled([committedEnded, lateEnded]);
    const trackStates = await page.evaluate(() => [window.committedTrack.readyState, window.lateTrack.readyState]);
    assert.deepEqual(trackStates, ["ended", "ended"], "Committed display and late camera tracks must end before reload");
    assert.ok(tracks.every(result => result.status === "fulfilled"));
    const draft = "window.recoveryEvaluations = (window.recoveryEvaluations ?? 0) + 1;\nsolid(1).out(o0);";
    await editor.fill(draft);
    assert.equal(await still.isVisible(), false);
    await page.getByRole("button", { name: "Copy Link" }).click();
    const shared = new URL(page.url()).searchParams;
    assert.equal(shared.get("code"), draft);
    assert.equal(shared.get("params"), '{"frequency":13}');
    await screenshot(page, "renderer-lost-draft");
    await retry.click();
    await page.locator("#status").filter({ hasText: "Shared sketch loaded" }).waitFor();
    assert.equal(await editor.inputValue(), draft);
    assert.equal(await frequency.inputValue(), "13");
    assert.equal(await page.evaluate(() => window.recoveryEvaluations), undefined);
    await editor.press("Control+Shift+Enter");
    await waitForCommit(page);
    assert.equal(await page.evaluate(() => window.recoveryEvaluations), 1);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(url.href);
    const play = page.locator("#play-preview-btn");
    await play.waitFor();
    assert.ok(await still.isVisible());
    assert.doesNotMatch(await page.locator("#status").textContent(), /Scene committed/);
    await play.click();
    await waitForCommit(page);
  } finally {
    await context.close();
  }
}

const browser = await browserType.launch(
  browserType === firefox
    ? {
        headless: !process.argv.includes("--headed"),
        firefoxUserPrefs: {
          "dom.webgpu.enabled": false,
          "webgl.force-enabled": true,
          // Keep the headed browser on the current desktop on macOS during DOM
          // fullscreen. This still exercises the browser's real fullscreen API.
          "full-screen-api.macos-native-full-screen": false,
        },
      }
    : {
        headless: !process.argv.includes("--headed"),
        ...(process.env.TRIODE_BROWSER && {
          channel: process.env.TRIODE_BROWSER,
        }),
      },
);
try {
  await rendererRecovery(browser, process.argv.includes("--require-webgpu") ? "webgpu" : "webgl2");
  console.log(`Renderer recovery passed in ${browserType.name()} ${browser.version()} at ${root}`);
} finally {
  await browser.close();
}
