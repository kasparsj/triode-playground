import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build, createServer, preview } from "vite";

const fixtureRoot = fileURLToPath(new URL("../../tests/fixtures/editor-library/", import.meta.url));
const standaloneConfig = fileURLToPath(new URL("../../vite.config.mjs", import.meta.url));
const dist = new URL("../../dist/", import.meta.url);
const previewUrl = process.env.TRIODE_PLAYGROUND_URL ?? "http://127.0.0.1:8772/";
const listen = { host: "127.0.0.1", open: false };
const viewport = { width: 1100, height: 900 };
const oldPaths = ["/playground", "/playground/", "/playground/index.html"];

async function standaloneEntry(browser, base, label) {
  const page = await browser.newPage({ viewport });
  try {
    const direct = await page.goto(new URL("?backend=webgl2", base).href);
    assert.equal(direct.status(), 200);
    assert.equal(direct.request().redirectedFrom(), null, `${label} must serve the root document directly`);
    await page.locator("#status").filter({ hasText: /^Scene committed/ }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/");
    await page.getByLabel("Scene cue").waitFor();

    const code = "// café 🎛️\nwindow.oldSketchRuns = (window.oldSketchRuns ?? 0) + 1;\nsolid(params.frequency / 24, 0, 0).out(o0); render(o0);";
    const params = '{ "frequency": 12.5 }';
    const search = `?backend=webgl2&code=${encodeURIComponent(code)}&params=${encodeURIComponent(params)}`;
    const hash = "#saved%20look";
    for (const path of oldPaths) {
      const initial = new URL(path + search + hash, base);
      const response = await page.goto(initial.href);
      const previous = response.request().redirectedFrom();
      assert.ok(previous, `${label} must redirect old URL ${path}`);
      assert.equal((await previous.response()).headers().location, "/" + search,
        "Redirect must carry the original encoded payload");
      const loaded = new URL(page.url());
      assert.equal(loaded.pathname, "/");
      assert.equal(loaded.search, search);
      assert.equal(loaded.hash, hash);
      const field = page.getByLabel("Scene cue");
      const status = page.locator("#status");
      await status.filter({ hasText: /^Shared sketch loaded/ }).waitFor();
      assert.equal(await field.inputValue(), code, "Historical code-only sketch source");
      assert.equal(await page.getByRole("spinbutton", { name: "Frequency value" }).inputValue(), "12.5");
      assert.equal(await page.evaluate(() => window.oldSketchRuns), undefined);
      await field.press("Control+Shift+Enter");
      await status.filter({ hasText: /^Scene committed/ }).waitFor();
      assert.equal(await page.evaluate(() => window.oldSketchRuns), 1);
    }
    console.log(`${label} root editor and all three legacy URLs replayed source, parameters and fragment after review.`);
  } finally {
    await page.close();
  }
}

function trackBrowserResources() {
  const observations = new Map();
  const nativeObserve = ResizeObserver.prototype.observe;
  const nativeUnobserve = ResizeObserver.prototype.unobserve;
  const nativeDisconnect = ResizeObserver.prototype.disconnect;
  ResizeObserver.prototype.observe = function (element, ...options) {
    if (element.closest("#mount")) {
      if (!observations.has(this)) observations.set(this, new Set());
      observations.get(this).add(element);
    }
    return nativeObserve.call(this, element, ...options);
  };
  ResizeObserver.prototype.unobserve = function (element) {
    observations.get(this)?.delete(element);
    return nativeUnobserve.call(this, element);
  };
  ResizeObserver.prototype.disconnect = function () {
    observations.delete(this);
    return nativeDisconnect.call(this);
  };
  window.fixtureObservations = () => [...observations.values()].reduce((count, observed) => count + observed.size, 0);

  const nativeCapture = HTMLCanvasElement.prototype.captureStream;
  window.fixtureTracks = [];
  HTMLCanvasElement.prototype.captureStream = function (...args) {
    const stream = nativeCapture.apply(this, args);
    if (this.closest("#mount")) window.fixtureTracks.push(...stream.getTracks());
    return stream;
  };
}

async function editorHost(browser, url) {
  const page = await browser.newPage({ viewport });
  try {
    await page.addInitScript(trackBrowserResources);
    await page.goto(url);
    const mount = page.locator("#mount");
    const status = mount.locator("#status");
    const field = mount.getByLabel("Scene cue");
    await page.evaluate(() => window.libraryFixture.mount({ draft: { newSketch: true } }));
    await status.filter({ hasText: /^New sketch ready/ }).waitFor();
    assert.equal(await page.title(), "Editor library host");
    assert.equal(await page.evaluate(() => window.fixtureTracks[0].readyState), "live");
    assert.ok(await page.evaluate(() => window.fixtureObservations()) > 0);

    const draft = {
      preset: "textured-box-jsx",
      source: "window.libraryRuns = (window.libraryRuns ?? 0) + 1;\nsolid(params.frequency / 24, 0, 0).out(o0); render(o0);",
      params: { frequency: 10 },
      review: true,
    };
    await page.evaluate((draft) => window.libraryFixture.editor.loadDraft(draft), draft);
    await status.filter({ hasText: /^Shared sketch loaded/ }).waitFor();
    assert.equal(await field.inputValue(), draft.source);
    assert.equal(await page.evaluate(() => window.libraryRuns), undefined);
    const parameter = mount.getByRole("spinbutton", { name: "Frequency value" });
    assert.equal(await parameter.inputValue(), "10");
    await parameter.fill("18");
    const getDraft = () => page.evaluate(() => window.libraryFixture.editor.draftSnapshot());
    assert.equal(JSON.parse((await getDraft()).params).frequency, 18);
    assert.equal(await page.evaluate(() => window.libraryFixture.draftChanges.some(
      ({ draft, change }) => change.persist && draft.dirty && JSON.parse(draft.params ?? "{}").frequency === 18,
    )), true, "Host receives the edited parameter as a dirty draft event");

    await field.press("Control+Shift+Enter");
    await status.filter({ hasText: /^Scene committed/ }).waitFor();
    assert.equal(await page.evaluate(() => window.libraryRuns), 1);
    const sample = async () => {
      await page.evaluate(() => window.libraryFixture.requestPixel());
      const pixel = await page.waitForFunction(() => window.libraryFixture.pixel);
      return pixel.jsonValue();
    };
    const red = await sample();
    assert.ok(red[0] > 128 && red[1] < 16 && red[2] < 16 && red[3] === 255, `Expected real red canvas pixels, read ${red}`);

    const failed = 'solid(0, 0, 1).out(o0);\nthrow new Error("Independent host cue failure");';
    await field.fill(failed);
    assert.equal((await getDraft()).source, failed);
    await field.press("Control+Shift+Enter");
    await mount.locator("#error").filter({ hasText: "Independent host cue failure" }).waitFor();
    assert.equal(await page.evaluate(() => window.libraryFixture.statuses.some(
      ({ text, error }) => error && text.includes("Independent host cue failure"),
    )), true, "Cue failure reaches the host status callback");
    assert.deepEqual(await sample(), red, "Failed cue retains the last rendered pixels");

    await field.fill("solid(0, 0.75, 0).out(o0); render(o0);");
    await field.press("Control+Shift+Enter");
    await status.filter({ hasText: /^Scene committed/ }).waitFor();
    assert.equal(await mount.locator("#error").isHidden(), true);
    const green = await sample();
    assert.ok(green[1] > 128 && green[0] < 16 && green[2] < 16 && green[3] === 255, `Expected recovered green pixels, read ${green}`);

    await mount.getByRole("button", { name: "Fullscreen", exact: true }).click();
    await page.waitForFunction(() => document.getElementById("host-title").inert);
    await page.evaluate(async () => {
      const fixture = window.libraryFixture;
      const detachedField = document.querySelector("#mount textarea");
      await Promise.all([fixture.editor.dispose(), fixture.editor.dispose()]);
      const changes = fixture.draftChanges.length;
      detachedField.dispatchEvent(new Event("input", { bubbles: true }));
      if (changes !== fixture.draftChanges.length) throw new Error("Disposed editor still publishes input changes");
    });
    await page.waitForFunction(() => document.fullscreenElement === null);
    assert.deepEqual(await page.evaluate(() => ({
      children: document.getElementById("mount").childElementCount,
      inert: document.getElementById("host-title").inert,
      observers: window.fixtureObservations(),
      loopStopped: window.libraryFixture.getAnimationLoop() === null,
      tracks: window.fixtureTracks.map((track) => track.readyState),
    })), { children: 0, inert: false, observers: 0, loopStopped: true, tracks: ["ended"] });

    await page.evaluate(() => window.libraryFixture.mount());
    await status.filter({ hasText: /^Scene committed/ }).waitFor();
    assert.equal(await mount.locator("canvas").count(), 1);
    await page.evaluate(() => window.libraryFixture.editor.dispose());
    console.log(`Independent host reviewed draft and published parameter/status state. Canvas red ${red} → green ${green}; cue recovery and disposal/remount passed.`);
  } finally {
    await page.close();
  }
}

async function savedLookToDraft(browser, url) {
  const page = await browser.newPage({ viewport });
  try {
    await page.goto(url);
    await page.evaluate(async () => {
      const fixture = window.libraryFixture;
      fixture.mount({ draft: { newSketch: true } });
      await fixture.editor.ready;
    });
    const mount = page.locator("#mount");
    const status = mount.locator("#status");
    const field = mount.getByLabel("Scene cue");
    const look = {
      preset: "textured-box-jsx",
      source: "solid(params.frequency / 24).out(o0); render(o0);",
      mode: null,
      parameterDefaults: [{ name: "frequency", label: "Frequency", min: 1, max: 24, step: 0.1, value: 8 }],
      parameterValues: { frequency: 10 },
    };
    const draft = {
      preset: "mandelbrot",
      source: "window.mandelbrotRuns = (window.mandelbrotRuns ?? 0) + 1;\nsolid(params.zoom).out(o0); render(o0);",
      params: { zoom: 0.1 },
      review: true,
    };
    await page.evaluate((look) => window.libraryFixture.editor.applySnapshot(look, true), look);
    await mount.getByRole("button", { name: "Run look", exact: true }).waitFor();
    assert.equal(await field.inputValue(), look.source);
    assert.equal(await field.isEditable(), false);
    assert.equal(await mount.getByRole("spinbutton", { name: "Frequency value" }).inputValue(), "10");

    const [current, saved] = await page.evaluate((draft) => {
      const { editor } = window.libraryFixture;
      editor.loadDraft(draft);
      return [editor.draftSnapshot(), editor.revisionSnapshot()];
    }, draft);
    await status.filter({ hasText: /^Shared sketch loaded/ }).waitFor();
    assert.equal(await field.inputValue(), draft.source);
    assert.equal(await field.isEditable(), true);
    assert.equal(await mount.getByRole("spinbutton", { name: "Zoom value" }).inputValue(), "0.1");
    assert.equal(await mount.getByRole("spinbutton", { name: "Frequency value" }).count(), 0);
    assert.equal(current.preset, draft.preset);
    assert.equal(current.source, draft.source);
    assert.deepEqual(JSON.parse(current.params), draft.params);
    assert.equal(saved.preset, current.preset);
    assert.equal(saved.source, current.source);
    assert.equal(saved.parameterValues.zoom, draft.params.zoom);
    assert.equal(Object.hasOwn(saved.parameterValues, "frequency"), false);
    assert.equal(await page.evaluate(() => window.mandelbrotRuns), undefined);
    await mount.getByRole("button", { name: "Run", exact: true }).click();
    await status.filter({ hasText: /^Scene committed/ }).waitFor();
    assert.equal(await page.evaluate(() => window.mandelbrotRuns), 1);

    await page.evaluate(async ({ look, draft }) => {
      const fixture = window.libraryFixture;
      await fixture.editor.dispose();
      fixture.mount({ waitForSnapshot: true });
      await fixture.editor.ready;
      fixture.editor.applySnapshot(look, true);
      fixture.editor.loadDraft(draft);
    }, { look, draft });
    await status.filter({ hasText: /^Shared sketch loaded/ }).waitFor();
    assert.equal(await field.isEditable(), false);
    await mount.getByRole("button", { name: "Run whole sketch", exact: true }).click();
    assert.equal(await page.evaluate(() => window.mandelbrotRuns), 1, "A trusted click cannot run an unadmitted draft");
    assert.match(await status.textContent(), /^Shared sketch loaded/);
    await page.evaluate(() => window.libraryFixture.editor.dispose());
    console.log("Leaving a saved look restored the public draft controls and snapshots. Private mounts still required snapshot admission.");
  } finally {
    await page.close();
  }
}

async function compactShutdown(browser, url) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(url);
    const source = "// Save this draft after shutdown\nsolid(0.25).out(o0);";
    await page.evaluate((source) => window.libraryFixture.mount({ draft: { newSketch: true, source } }), source);
    const mount = page.locator("#mount");
    const status = mount.locator("#status");
    const field = mount.getByLabel("Scene cue");
    const preview = mount.getByRole("tab", { name: "Preview", exact: true });
    const code = mount.getByRole("tab", { name: "Code", exact: true });
    await status.filter({ hasText: /^Shared sketch loaded/ }).waitFor();
    assert.equal(await preview.getAttribute("aria-selected"), "true");
    assert.equal(await field.isHidden(), true);
    await mount.getByRole("button", { name: "Shutdown", exact: true }).click();
    await status.filter({ hasText: /^Shut down$/ }).waitFor();
    assert.equal(await code.isEnabled(), true);
    await code.click();
    await field.waitFor();
    assert.equal(await code.getAttribute("aria-selected"), "true");
    assert.equal(await field.inputValue(), source);

    const disposed = await page.evaluate(async () => {
      const root = document.getElementById("mount");
      const oldPreview = root.querySelector("#preview-tab");
      const oldCode = root.querySelector("#code-tab");
      await window.libraryFixture.editor.dispose();
      oldPreview.click();
      const key = new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true });
      oldCode.dispatchEvent(key);
      return { children: root.childElementCount, panel: root.getAttribute("data-panel"), canceled: key.defaultPrevented };
    });
    assert.deepEqual(disposed, { children: 0, panel: null, canceled: false });
    console.log("Compact Shutdown kept the draft reachable through Code. Disposal removed the UI and tab listeners.");
  } finally {
    await page.close();
  }
}

async function disposePendingEditor(browser, url) {
  const page = await browser.newPage({ viewport });
  try {
    await page.addInitScript(trackBrowserResources);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "gpu", {
        configurable: true,
        value: {
          requestAdapter: () => new Promise((resolve) => {
            window.releaseAdapter = () => resolve(null);
          }),
        },
      });
    });
    await page.goto(url);
    await page.evaluate(() => window.libraryFixture.mount({ forceWebGL: false }));
    await page.waitForFunction(() => Boolean(window.releaseAdapter));
    const result = await page.evaluate(async () => {
      const { editor } = window.libraryFixture;
      const disposal = editor.dispose();
      const beforeRelease = await Promise.race([
        disposal.then(() => "disposed"),
        new Promise((resolve) => requestAnimationFrame(() => resolve("pending"))),
      ]);
      window.releaseAdapter();
      await disposal;
      return {
        beforeRelease,
        children: document.getElementById("mount").childElementCount,
        observations: window.fixtureObservations(),
        tracks: window.fixtureTracks.map((track) => track.readyState),
        startedLoop: Boolean(window.libraryFixture.getAnimationLoop),
      };
    });
    assert.deepEqual(result, {
      beforeRelease: "pending", children: 0, observations: 0, tracks: ["ended"], startedLoop: false,
    }, "Disposal waits for late renderer creation, then cleans up without starting an editor loop");
    console.log("Disposal waited for the pending adapter and stopped the late-created renderer stream.");
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const fixtureOut = await mkdtemp(join(tmpdir(), "triode-editor-library-"));
let devServer;
let fixtureServer;
try {
  assert.deepEqual((await readdir(dist, { recursive: true })).filter((name) => name.endsWith(".html")), ["index.html"]);
  await standaloneEntry(browser, previewUrl, "Built Vite preview");
  devServer = await createServer({ configFile: standaloneConfig, server: { ...listen, port: 18772 } });
  await devServer.listen();
  await standaloneEntry(browser, devServer.resolvedUrls.local[0], "Live Vite dev");

  const config = {
    configFile: false,
    root: fixtureRoot,
    base: "./",
    logLevel: "warn",
    define: { global: "globalThis" },
    resolve: { dedupe: ["three", "react", "react-dom", "gl-mat4", "meyda"] },
    build: { outDir: fixtureOut, emptyOutDir: true, target: "esnext" },
  };
  await build(config);
  fixtureServer = await preview({ ...config, preview: { ...listen, port: 18773 } });
  const url = fixtureServer.resolvedUrls.local[0];
  await editorHost(browser, url);
  await savedLookToDraft(browser, url);
  await compactShutdown(browser, url);
  await disposePendingEditor(browser, url);
} finally {
  await browser.close();
  await devServer?.close();
  await fixtureServer?.close();
  await rm(fixtureOut, { recursive: true, force: true });
}
