import { mountEditor } from "../editor/index.js";
import { createDraftHistory } from "../shared/draft-history.js";
import { writeDraftUrl } from "../shared/draft-url.js";

const root = document.querySelector("#main-content");
const site = "https://triode.live/";
const browserEvents = new AbortController();
const { signal } = browserEvents;
const drafts = createDraftHistory({
  getDraft: () => editor.draftSnapshot(),
  loadDraft: (...args) => editor.loadDraft(...args),
  setShareStatus: (...args) => editor.setShareStatus(...args),
});

const editor = mountEditor(root, {
  draft: drafts.restore(),
  forceWebGL: new URLSearchParams(location.search).get("backend") === "webgl2",
  sourceTreeUrl: document.querySelector("#source-code-link").href,
  referenceBase: site,
  assetBase: new URL(".", location.href),
  threejsLicense: "./assets/licenses/threejs-r157.txt",
  onTitleChange: (title) => { document.title = title + " | Triode"; },
  onDraftChange(draft, { persist }) {
    updateArchiveLinks(draft);
    if (persist) drafts.queue(draft);
  },
  onPresetRequest: drafts.choosePreset,
  onResetRequest: drafts.resetPreset,
  onCopyLink: drafts.copyLink,
  onRetryRequest() {
    if (drafts.checkpointIfNeeded()) location.reload();
  },
  onShutdown() {
    drafts.dispose();
    browserEvents.abort();
  },
  observeRenderer: window.observeTriodePlayground,
});

function updateArchiveLinks(draft) {
  const shareUrl = writeDraftUrl(location.href, draft);
  const legacy = new URL("legacy-playground/playground/index.html", site);
  legacy.search = shareUrl.search;
  legacy.hash = shareUrl.hash;
  editor.setArchiveLinks({
    legacy: legacy.href,
    glsl: new URL("docs/playground.html#locally-pinned-glsl-playground", site).href,
    glslLabel: "GLSL archive setup",
  });
}

updateArchiveLinks(editor.draftSnapshot());

window.addEventListener("pagehide", (event) => {
  drafts.checkpointIfNeeded();
  editor.pauseAudio();
  if (!event.persisted) void editor.dispose().catch(console.error);
}, { signal });

document.addEventListener("click", (event) => {
  const link = event.target.closest("a[href]");
  if (!link || event.defaultPrevented || event.button !== 0 ||
    event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
    (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
  if (!drafts.checkpointIfNeeded()) event.preventDefault();
}, { signal, capture: true });
