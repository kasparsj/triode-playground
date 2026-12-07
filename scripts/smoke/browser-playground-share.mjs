import assert from "node:assert/strict";
import { chromium } from "playwright";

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
} finally {
  await browser.close();
}
