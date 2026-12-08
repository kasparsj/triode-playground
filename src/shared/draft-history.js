import { readDraftUrl, writeDraftUrl } from "./draft-url.js";

const DRAFT_ENTRY = "triodeDraftEntry";
const DRAFT_POSITION = "triodeDraftPosition";
const DRAFT_REVIEW = "triodeDraftReview";
const DRAFT_STORAGE_PREFIX = "triode:playground-draft:";

function newDraftEntry() {
  return window.crypto.getRandomValues(new Uint32Array(4)).join("-");
}

export function createDraftHistory({
  getDraft,
  loadDraft,
  setShareStatus,
  getShareUrl = (draft) => writeDraftUrl(location.href, draft),
  decodeUrl = (url) => new URL(url),
  encodeUrl = (url) => url,
  reviewOnEntry = () => false,
}) {
  const draftBackups = new Map();
  let draftEntry;
  let draftPosition;
  let shareDebounceId;

  function selectDraftEntry() {
    const entry = history.state;
    draftEntry = entry?.[DRAFT_ENTRY] ?? newDraftEntry();
    draftPosition = entry?.[DRAFT_POSITION] ?? 0;
    if (entry?.[DRAFT_ENTRY] !== draftEntry || entry?.[DRAFT_POSITION] !== draftPosition) {
      history.replaceState({ ...entry, [DRAFT_ENTRY]: draftEntry, [DRAFT_POSITION]: draftPosition }, "");
    }
  }

  function guardDraftExit(event) {
    if (checkpointDraft()) return;
    event.preventDefault();
    event.returnValue = true;
  }

  function rememberDraft(url, review) {
    const backup = { href: url.href, review };
    draftBackups.set(draftEntry, backup);
    if (review) window.addEventListener("beforeunload", guardDraftExit);
    try {
      sessionStorage.setItem(DRAFT_STORAGE_PREFIX + draftEntry, JSON.stringify(backup));
      backup.persisted = true;
    } catch {
      // When storage is blocked, same-document history can still restore the in-memory backup.
    }
  }

  function forgetDraft() {
    window.removeEventListener("beforeunload", guardDraftExit);
    draftBackups.delete(draftEntry);
    try {
      sessionStorage.removeItem(DRAFT_STORAGE_PREFIX + draftEntry);
    } catch {
      // Storage is optional for normal URL synchronization.
    }
  }

  function replaceDraftUrl(url, reviewBeforeRun = false) {
    try {
      if (url.href !== location.href || (reviewBeforeRun && !history.state?.[DRAFT_REVIEW])) {
        const entry = reviewBeforeRun ? { ...history.state, [DRAFT_REVIEW]: true } : history.state;
        history.replaceState(entry, "", url);
      }
      if (url.href !== location.href || (reviewBeforeRun && !history.state?.[DRAFT_REVIEW])) return false;
      forgetDraft();
      return true;
    } catch {
      // Keep the entry backup when the browser defers or throttles history writes.
      return false;
    }
  }

  function flush() {
    window.clearTimeout(shareDebounceId);
    const pending = draftBackups.get(draftEntry);
    if (pending && history.state?.[DRAFT_ENTRY] === draftEntry) {
      replaceDraftUrl(new URL(pending.href), pending.review);
    }
  }

  function restore() {
    window.clearTimeout(shareDebounceId);
    selectDraftEntry();
    let saved = draftBackups.get(draftEntry);
    if (!saved) {
      try {
        const backup = sessionStorage.getItem(DRAFT_STORAGE_PREFIX + draftEntry);
        saved = backup?.startsWith("{") ? JSON.parse(backup) : backup && { href: backup, review: false };
      } catch {
        // The URL remains the authoritative share format.
      }
    }
    let url = new URL(location.href);
    let review = history.state?.[DRAFT_REVIEW] === true || reviewOnEntry(url);
    if (saved) {
      try {
        const candidate = new URL(saved.href);
        if (candidate.origin === url.origin && candidate.pathname === url.pathname) {
          url = candidate;
          review ||= saved.review;
          draftBackups.set(draftEntry, saved);
          replaceDraftUrl(url, review);
        } else {
          forgetDraft();
        }
      } catch {
        forgetDraft();
      }
    }
    return { ...readDraftUrl(decodeUrl(url) ?? url), review, entry: draftEntry };
  }

  function restoreHistoryEntry() {
    const entry = history.state;
    if (entry?.[DRAFT_ENTRY] === draftEntry) return;
    const backup = draftBackups.get(draftEntry);
    const position = entry?.[DRAFT_POSITION];
    if (backup?.review && !backup.persisted && Number.isInteger(position) && position !== draftPosition) {
      // popstate fires after moving to the other entry. Return to the draft
      // without replacing its editor or discarding the in-memory backup.
      history.go(draftPosition - position);
      setShareStatus("Could not save this draft in history. Try again.", true);
      return;
    }
    loadDraft(restore());
  }

  function checkpointDraft() {
    const draft = getDraft();
    if (!draft.dirty && !draft.review) return true;
    window.clearTimeout(shareDebounceId);
    const url = encodeUrl(getShareUrl(draft));
    rememberDraft(url, true);
    if (replaceDraftUrl(url, true)) return true;
    setShareStatus("Could not save this draft in history. Try again.", true);
    return false;
  }

  function openPreset(id, preserveDraft) {
    if (preserveDraft && !checkpointDraft()) return;
    const draft = { preset: id, newSketch: !id };
    const url = writeDraftUrl(location.href, draft);
    const nextEntry = newDraftEntry();
    const nextPosition = draftPosition + 1;
    try {
      history.pushState({ [DRAFT_ENTRY]: nextEntry, [DRAFT_POSITION]: nextPosition }, "", url);
      if (history.state?.[DRAFT_ENTRY] !== nextEntry) throw new Error("History entry unavailable");
    } catch {
      setShareStatus("Could not open a new history entry. Your draft is still here.", true);
      return;
    }
    draftEntry = nextEntry;
    draftPosition = nextPosition;
    setShareStatus("");
    loadDraft({ ...draft, entry: draftEntry });
  }

  window.addEventListener("popstate", restoreHistoryEntry);
  return {
    restore,
    checkpointIfNeeded() {
      const draft = getDraft();
      if (draft.locallyEdited || draft.review) return checkpointDraft();
      flush();
      return true;
    },
    queue(draft) {
      rememberDraft(encodeUrl(getShareUrl(draft)), draft.locallyEdited || draft.review);
      window.clearTimeout(shareDebounceId);
      shareDebounceId = window.setTimeout(flush, 160);
    },
    choosePreset(id) {
      const { dirty, review } = getDraft();
      const preserveDraft = dirty || review;
      if (preserveDraft && !window.confirm("Switch sketches? You can return to this draft with Back.")) return;
      openPreset(id, preserveDraft);
    },
    resetPreset(id) {
      const { dirty, review } = getDraft();
      if (dirty || review) openPreset(id, true);
      else loadDraft({ preset: id, newSketch: !id, entry: draftEntry }, { persist: true });
    },
    async copyLink(draft) {
      const shareUrl = getShareUrl(draft);
      rememberDraft(shareUrl, draft.locallyEdited || draft.review);
      flush();
      try {
        await navigator.clipboard.writeText(shareUrl.href);
        setShareStatus("Link copied.");
      } catch {
        setShareStatus(shareUrl.href === location.href
          ? "Clipboard blocked. Copy from the address bar."
          : "Clipboard blocked. The draft link could not be copied.", true);
      }
    },
    dispose() {
      flush();
      window.removeEventListener("popstate", restoreHistoryEntry);
      window.removeEventListener("beforeunload", guardDraftExit);
    },
  };
}
