import { DataUtils, Mesh } from 'three';
import { playgroundExamples as legacyExamples } from "../presets/examples.js";
import Triode from "../../engine/src/triode-synth.js";
import { createSceneHost } from "../playground/scene-host.jsx";
import { cueDestinations, cueParameterFootprints, cueRange } from "../playground/cue-source.js";
import { cueErrorLocation, runCue } from "../playground/cue-runner.js";
import { editorExamples } from "../presets/example-ports.js";
import { audioBandHistory, createAudioBandControls } from "../presets/audio-band-history.js";
import { cueError } from "../playground/cue-bindings.js";
import { readComponentOverrides } from "../playground/cue-parameters.js";
import { mountEditorPresentation } from "../playground/editor-presentation.js";
import {
  configureMandelbrotZoom, connectMandelbrotNavigation, createMandelbrotLandmarks,
} from "../playground/mandelbrot-navigation.js";
import { threejsExampleSource } from "../presets/threejs-source.js";
import { archiveRevision, projectSourceHref, sketchMetadata } from "../presets/sketch-metadata.js";
import controlsMarkup from "./controls.html?raw";
import "./editor.css";

const defaultExample = editorExamples.find(({ id }) => id === "textured-box-jsx");
const newSketch = { label: "New sketch", id: "", code: "", params: [] };
const terrainPilotId = "terrain-component-pilot-jsx";
const trailHistoryExamples = new Set(["line-loop-thread-jsx", "dots-storm-jsx", "points-trail-jsx", terrainPilotId]);
const retainedCueExamples = new Set([terrainPilotId, "column-field-rehearsal-jsx", audioBandHistory.id]);
const archivedExamples = legacyExamples.filter((example) => !editorExamples.includes(example));
const playgroundExamples = [...editorExamples, ...archivedExamples];
const FLOAT_EPSILON = 1e-9;

const mountedRoots = new WeakSet();

export function mountEditor(root, {
  draft,
  forceWebGL = false,
  requireTrustedRun = false,
  waitForSnapshot = false,
  presentation = false,
  sourceTreeUrl,
  referenceBase,
  assetBase,
  threejsLicense,
  observeRenderer,
  onDraftChange,
  onStatus,
  onTitleChange,
  onPresetRequest,
  onResetRequest,
  onRetryRequest,
  onCopyLink,
  onLayoutChange,
  onFrame,
  onRendererUnavailable,
  onShutdown,
} = {}) {
  if (mountedRoots.has(root)) throw new Error("Editor is already mounted in this element.");
  mountedRoots.add(root);
  const document = root.ownerDocument;
  const window = document.defaultView;
  const alreadyStyled = root.classList.contains("playground-page");
  root.classList.add("playground-page");
  root.dataset.panel = "preview";
  root.dataset.layout = "overlay";
  root.innerHTML = controlsMarkup;
  const byId = (id) => root.querySelector("#" + id);
  const referenceHref = (path) => referenceBase ? new URL(path, referenceBase).href : null;
  const assetHref = (path) => assetBase ? new URL(path, assetBase).href : null;
  let draftEntry = Symbol("editor draft");
  let initializing = true;
  let stopPromise, disposePromise;
  setLink("example-license", threejsLicense);

  const activeCues = new Set();
  const listeners = new AbortController();
  const panelListeners = new AbortController();
  const listen = (target, type, handler, signal = listeners.signal) =>
    target.addEventListener(type, handler, { signal });
  let host, previousFrame, resizeObserver;
  let creatingHost = false;
  let rendererCleanup;
  let stopping = false;
  let rendererReady = false;
  let rendererUnavailable = false;
  let autoRunOnReady = false;
  let revision = 0;
  let invocation = 0;
  let hasWorkingOutput = false;
  let runningSketch;
  let namedLook = false;
  let lookSelection = 0;
  let inspectedOutput;
  let parameterScope;
  let disconnectMandelbrot;
  let audioBands;
  let audioErrorInvocation = 0;
  const controlSetters = new Map();

  const compactView = window.matchMedia("(max-width: 720px)");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  const els = {
    exampleSelect: byId("example-select"),
    exampleAttribution: byId("example-attribution"),
    exampleCredit: byId("example-credit"),
    exampleUpstream: byId("example-upstream"),
    runButton: byId("run-btn"),
    runWholeSketch: byId("run-whole-sketch-btn"),
    runLook: byId("run-look-btn"),
    resetButton: byId("reset-btn"),
    copyLinkButton: byId("copy-link-btn"),
    copySourceButton: byId("copy-source-btn"),
    legacyLink: byId("legacy-link"),
    glslArchiveLink: byId("glsl-archive-link"),
    retryButton: byId("retry-renderer-btn"),
    clearButton: byId("clear-scene-btn"),
    status: byId("status"),
    shareStatus: byId("share-status"),
    controls: byId("controls"),
    stageCaption: root.querySelector(".stage-caption"),
    code: byId("code-editor"),
    canvas: byId("playground-canvas"),
    fallback: byId("stage-fallback"),
    still: byId("stage-still"),
    fallbackLabel: byId("stage-fallback-label"),
    playPreview: byId("play-preview-btn"),
    error: byId("error"),
    errorHint: byId("cue-feedback-hint"),
    editorOutput: byId("editor-output-label"),
    stageOutput: byId("stage-output-label"),
    outputPicker: byId("inspect-output"),
    outputInspection: byId("output-inspection"),
    inspectionStatus: byId("inspection-status"),
    returnOutput: byId("return-authored-output"),
    jumpToCue: byId("jump-to-cue"),
  };
  const parameterStatus = document.createElement("p");
  parameterStatus.id = "parameter-status";
  parameterStatus.setAttribute("role", "status");
  els.controls.after(parameterStatus);

  const state = {
    runtime: null,
    rawCode: null,
    selectedExample: defaultExample,
    values: {},
    componentControls: [],
    scalarControls: [],
    legacyControls: [],
    legacyDraft: false,
    shareStatusTimeoutId: null,
    explicitCode: false,
    reviewBeforeRun: false,
    rawParams: null,
    locallyEdited: false,
    waitingForPlay: false,
  };
  let privateSnapshot;
  let previewRun;

  const asNumber = (value) => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  const isSameNumber = (left, right) => Math.abs(left - right) <= FLOAT_EPSILON;

  const isMandelbrotViewParam = (name) =>
    state.selectedExample.id === "mandelbrot" && (name === "zoom" || name === "centerX" || name === "centerY");

  const isSameParamNumber = (name, left, right) =>
    isMandelbrotViewParam(name) ? left === right : isSameNumber(left, right);

  const canvasSize = () => {
    const { width, height } = byId("stage-frame").getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    return [Math.max(1, Math.floor(width * dpr)), Math.max(1, Math.floor(height * dpr))];
  };

  const setStatus = (text, isError = false) => {
    els.status.textContent = text;
    els.status.dataset.state = isError ? "error" : "ok";
    onStatus?.({ text, error: isError });
    if (state.runtime) {
      const label = state.runtime.isRenderingAll ? "" : state.runtime.output?.label;
      els.editorOutput.textContent = label || "";
      els.stageOutput.textContent = state.runtime.isRenderingAll ? "All outputs" : label ? "Output " + label : "";
    }
  };

  const clearError = () => {
    els.error.textContent = "";
    els.error.hidden = true;
    els.error.parentElement.hidden = true;
  };

  const showError = (message) => {
    els.error.textContent = (rendererUnavailable ? "Renderer unavailable · " : "Cue failed · ") + message;
    let hint = "Fix the cue, then Run again.";
    if (rendererUnavailable) {
      hint = "Your draft is still available. Reload the renderer to continue.";
    } else if (hasWorkingOutput) {
      hint = "Last working output retained. Fix the cue, then Run again.";
    }
    els.errorHint.textContent = hint;
    els.error.hidden = false;
    els.error.parentElement.hidden = false;
  };

  function refreshInspection() {
    const outputs = rendererReady ? host.availableOutputs() : [];
    if ([...els.outputPicker.options].slice(1).map(({ value }) => value).join() !== outputs.join()) {
      els.outputPicker.replaceChildren(new Option("Sketch output", ""),
        ...outputs.map((label) => new Option(label, label)));
    }
    if (inspectedOutput && !outputs.includes(inspectedOutput)) {
      host?.setInspectedOutput(null);
      inspectedOutput = undefined;
    }
    els.outputPicker.disabled = outputs.length === 0;
    els.outputPicker.value = inspectedOutput ?? "";
    els.outputInspection.hidden = !inspectedOutput;
    const producer = inspectedOutput && host.outputProducer(inspectedOutput, els.code.value);
    els.jumpToCue.disabled = !producer;
    const details = producer ? producer.name : "Producing cue unavailable for this source.";
    els.inspectionStatus.textContent = inspectedOutput
      ? ["Inspecting " + inspectedOutput, details].filter(Boolean).join(" · ") : "";
  }

  function inspectOutput(label) {
    if (!rendererReady || !host.setInspectedOutput(label || null)) return;
    inspectedOutput = label || undefined;
    refreshInspection();
  }

  const setShareStatus = (text, isError = false) => {
    if (stopping) return;

    window.clearTimeout(state.shareStatusTimeoutId);
    els.shareStatus.textContent = text;
    els.shareStatus.dataset.state = isError ? "error" : "ok";
    if (text) {
      state.shareStatusTimeoutId = window.setTimeout(() => {
        els.shareStatus.textContent = "";
        delete els.shareStatus.dataset.state;
      }, 2400);
    }
  };

  const paramDescriptors = (example) => [...example.params, ...(example.legacyParams ?? [])];

  const toParamState = (example) => {
    return paramDescriptors(example).reduce((acc, param) => {
      acc[param.name] = param.value;
      return acc;
    }, {});
  };

  const applyParamOverrides = (overrides) => {
    if (!overrides || typeof overrides !== "object") {
      return;
    }

    paramDescriptors(state.selectedExample).forEach((param) => {
      if (!Object.hasOwn(overrides, param.name)) {
        return;
      }
      const parsed = asNumber(overrides[param.name]);
      if (!param.options || param.options.some(({ value }) => value === parsed)) {
        state.values[param.name] = clamp(parsed, param.min, param.max);
      }
    });
  };

  const collectParamOverrides = () => {
    const overrides = Object.fromEntries(parameterScope?.componentOverrides ?? []);
    const legacy = state.legacyDraft ? state.selectedExample.legacyParams : state.legacyControls;
    for (const param of [...state.selectedExample.params, ...legacy, ...state.componentControls]) {
      const value = asNumber(state.values[param.name]);
      if (!isSameParamNumber(param.name, value, param.value)) {
        overrides[param.name] = value;
      }
    }
    return overrides;
  };

  function draftSnapshot() {
    const { selectedExample, explicitCode, rawCode, rawParams, locallyEdited, reviewBeforeRun } = state;
    const source = rawCode ?? els.code.value;
    const code = explicitCode || els.code.value !== selectedExample.code.trimStart() ? source : null;
    const overrides = collectParamOverrides();
    const params = rawParams ?? (Object.keys(overrides).length ? JSON.stringify(overrides) : null);
    return {
      preset: selectedExample.id || null,
      newSketch: selectedExample === newSketch,
      source,
      code,
      params,
      locallyEdited,
      dirty: locallyEdited || code !== null || params !== null,
      review: reviewBeforeRun,
    };
  }

  function notifyDraft(persist = true) {
    onDraftChange?.(draftSnapshot(), { persist });
  }

  function setArchiveLinks({ legacy, glsl, glslLabel }) {
    setLink("legacy-link", legacy, state.showLegacyLink);
    setLink("glsl-archive-link", glsl, !waitForSnapshot);
    if (glslLabel) els.glslArchiveLink.textContent = glslLabel;
  }

  function previewRevision() {
    if (rendererReady && !state.runtime._lost && !inspectedOutput && activeCues.size === 0) return previewRun;
  }

  function revisionSnapshot() {
    const example = state.selectedExample;
    const source = state.rawCode ?? els.code.value;
    const pending = state.legacyDraft ? [] : parameterScope?.pendingComponentDefaults ?? [];
    const components = state.componentControls.map(({ selectedValue: _selectedValue, ...param }) => param);
    const parameterDefaults = [...state.scalarControls, ...state.legacyControls, ...components, ...pending];
    const values = new Map(parameterScope?.unregisteredValues);
    for (const [name, value] of parameterScope?.componentOverrides ?? []) {
      if (Number.isFinite(value)) values.set(name, value);
    }
    for (const { name, value } of parameterDefaults) {
      values.set(name, Object.hasOwn(state.values, name) ? state.values[name] : values.get(name) ?? value);
    }
    return {
      source,
      parameterDefaults,
      parameterValues: Object.fromEntries(values),
      preset: privateSnapshot?.preset ?? example.id,
      mode: null,
    };
  }

  function setLookControls(named) {
    namedLook = named;
    els.runLook.hidden = !named && !presentation;
    els.runWholeSketch.hidden = !waitForSnapshot || named || presentation;
    els.runButton.hidden = named || presentation;
  }

  function applyPrivateSnapshot(snapshot, named) {
    if (stopping) return;
    setLookControls(named);
    privateSnapshot = snapshot;
    loadExample(snapshot.preset, {
      neutral: true, hasCodeOverride: true, codeOverride: snapshot.source,
      reviewBeforeRun: true,
    });
  }

  function cancelActiveCues() {
    for (const lease of activeCues) lease.cancel();
    activeCues.clear();
  }

  function selectPrivateSnapshot(snapshot, named) {
    if (stopping) return;
    setLookControls(named);
    lookSelection++;
    invocation++;
    cancelActiveCues();
    const sameCode = hasWorkingOutput && runningSketch?.source === snapshot.source &&
      runningSketch.preset === snapshot.preset;
    const live = sameCode ? Object.entries(snapshot.parameterValues).filter(([name, value]) =>
      value !== runningSketch.scope.values[name]) : [];
    privateSnapshot = snapshot;
    loadExample(snapshot.preset, {
      neutral: true, hasCodeOverride: true, codeOverride: snapshot.source,
      reviewBeforeRun: true, selectingSnapshot: true,
      runningScope: sameCode ? runningSketch.scope : undefined,
    });
    const applied = live.filter(([name, value]) => host?.updateLiveParam(parameterScope, name, value));
    if (!rendererReady || rendererUnavailable) return;
    clearError();
    if (!named) {
      if (sameCode) setStatus("Sketch selected.");
      else showLoadedStatus(true);
      return;
    }
    if (!sameCode) {
      setStatus("Look ready. Run look to apply its code.");
    } else if (applied.length) {
      const names = new Set(applied.map(([name]) => name));
      const labels = snapshot.parameterDefaults.filter(({ name }) => names.has(name)).map(({ label }) => label);
      setStatus(labels.length ? labels.join(", ") + " applied live." : "Live values applied.");
    } else {
      setStatus("Look selected.");
    }
  }

  async function copySource() {
    try {
      await window.navigator.clipboard.writeText(els.code.value);
      setShareStatus("Source copied.");
    } catch {
      setShareStatus("Clipboard blocked. Copy directly from the editor.", true);
    }
  }

  const createControl = (param) => {
    const wrapper = document.createElement("div");
    wrapper.className = "param-row";
    wrapper.dataset.parameter = param.name;
    wrapper.dataset.parameterLabel = param.instance ? param.instance + " " + param.label : param.label;
    if (param.control) wrapper.dataset.control = param.control;

    const label = document.createElement("label");
    const labelText = param.label + (param.unit ? " (" + param.unit + ")" : "");
    label.textContent = labelText;
    label.htmlFor = `param-${param.name}`;
    if (param.control) {
      const mode = document.createElement("span");
      mode.className = "param-mode";
      mode.textContent = param.live ? " · Live" : " · Requires Run";
      label.append(mode);
    }

    const setValue = (value) => {
      if (stopping || !Number.isFinite(value) || value < param.min || value > param.max ||
        isSameParamNumber(param.name, value, state.values[param.name])) return;
      if (!rendererReady) autoRunOnReady = false;
      revision++;
      state.locallyEdited = true;
      state.rawParams = null;
      state.values[param.name] = value;
      // Keep an explicit saved component value in sync with edits to its old control.
      const overrides = parameterScope?.componentOverrides;
      if (param.componentAlias && overrides?.has(param.componentAlias)) {
        overrides.set(param.componentAlias, value);
      }
      const live = rendererReady && host?.updateLiveParam(parameterScope, param.name, value);
      if (live && host.parameterStatus(parameterScope, param.name) === "live" &&
        els.status.dataset.state !== "error" && !els.status.textContent.startsWith("Preparing cue")) {
        setStatus("Parameters applied (live)");
      }
      notifyDraft();
      updateParameterStatus();
    };

    if (param.options) {
      const select = document.createElement("select");
      select.id = label.htmlFor;
      for (const { value, label } of param.options) select.append(new Option(label, value));
      select.value = String(state.values[param.name]);
      select.addEventListener("change", () => setValue(Number(select.value)));
      controlSetters.set(param.name, (value) => {
        setValue(value);
        select.value = String(state.values[param.name]);
      });
      wrapper.append(label, select);
      return wrapper;
    }

    const slider = document.createElement("input");
    slider.type = "range";
    slider.id = `param-${param.name}`;
    slider.min = String(param.min);
    slider.max = String(param.max);
    slider.step = String(param.step);
    const exact = isMandelbrotViewParam(param.name);
    const zoom = exact && param.name === "zoom" ? configureMandelbrotZoom(slider, param) : undefined;
    if (exact) wrapper.dataset.precision = "exact";

    const number = document.createElement("input");
    number.type = "number";
    number.setAttribute("aria-label", labelText + " value");
    number.min = String(param.min);
    number.max = String(param.max);
    number.step = exact ? "any" : String(param.step);
    number.value = String(state.values[param.name]);

    const syncSlider = () => {
      const value = state.values[param.name];
      if (zoom) zoom.sync(value);
      else slider.value = String(value);
    };
    const updateTrack = () => {
      const min = Number(slider.min);
      const progress = (slider.valueAsNumber - min) / Math.max(Number(slider.max) - min, FLOAT_EPSILON);
      slider.style.setProperty("--progress", (100 * progress) + "%");
    };
    syncSlider();
    updateTrack();

    controlSetters.set(param.name, (value) => {
      setValue(value);
      number.value = String(state.values[param.name]);
      syncSlider();
      updateTrack();
    });

    slider.addEventListener("input", () => {
      setValue(zoom ? zoom.read() : slider.valueAsNumber);
      if (zoom) zoom.sync(state.values[param.name]);
      number.value = zoom ? String(state.values[param.name]) : slider.value;
      updateTrack();
    });

    number.addEventListener("input", () => {
      if (!number.validity.valid) return;
      // Firefox rounds valueAsNumber even when the input still holds the full value.
      setValue(exact ? Number.parseFloat(number.value) : number.valueAsNumber);
      syncSlider();
      updateTrack();
    });

    if (exact) {
      number.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const value = state.values[param.name];
        const step = zoom ? Math.min(param.step, value * 0.05) : param.step;
        const direction = event.key === "ArrowUp" ? 1 : -1;
        controlSetters.get(param.name)(clamp(value + direction * step, param.min, param.max));
      });
    }

    number.addEventListener("blur", () => {
      number.value = String(state.values[param.name]);
    });

    wrapper.appendChild(label);
    wrapper.appendChild(slider);
    wrapper.appendChild(number);

    return wrapper;
  };

  const renderControls = () => {
    els.controls.replaceChildren();
    controlSetters.clear();
    if (state.selectedExample.id === "mandelbrot") {
      els.controls.append(createMandelbrotLandmarks(setMandelbrotView, "playground-quiet"));
    }
    [...state.scalarControls, ...state.legacyControls].forEach((param) => {
      els.controls.appendChild(createControl(param));
    });
    const instances = new Map();
    for (const param of state.componentControls) {
      if (!instances.has(param.identity)) {
        const fieldset = document.createElement("fieldset");
        fieldset.className = "params-component";
        fieldset.dataset.component = param.instance;
        const legend = document.createElement("legend");
        legend.textContent = `${param.instance} · ${param.output}`;
        fieldset.append(legend);
        els.controls.append(fieldset);
        instances.set(param.identity, { fieldset, groups: new Map() });
      }
      const { fieldset, groups } = instances.get(param.identity);
      if (!groups.has(param.group)) {
        const group = document.createElement("div");
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", param.group);
        const title = document.createElement("div");
        title.className = "params-component-group";
        title.textContent = param.group;
        group.append(title);
        fieldset.append(group);
        groups.set(param.group, group);
      }
      groups.get(param.group).append(createControl(param));
    }
    byId("no-parameters").hidden = controlSetters.size > 0;
    byId("reset-parameters").hidden = controlSetters.size === 0;
  };

  listen(byId("reset-parameters"), "click", (event) => {
    if (!event.isTrusted) return;
    for (const param of [...state.scalarControls, ...state.legacyControls, ...state.componentControls]) {
      controlSetters.get(param.name)?.(param.value);
    }
  });

  function setMandelbrotView(view) {
    for (const [name, value] of Object.entries(view)) controlSetters.get(name)(value);
  }

  function syncComponentControls(outputs, { wholeSource = false, pinDefaults = false } = {}) {
    const replaced = new Set(outputs);
    const previous = state.componentControls;
    const pinned = pinDefaults ? new Map(privateSnapshot.parameterDefaults.map((param) => [param.name, param])) : null;
    const published = new Map(host.componentControls(parameterScope)
      .filter((param) => replaced.has(param.output))
      .map((param) => {
        const saved = pinned?.get(param.name);
        // A Run applies added, changed, or removed defaults declared in code.
        const descriptor = saved && !saved.authoredDefault && !param.authoredDefault ? { ...param, ...saved } : param;
        return [param.name, descriptor];
      }));
    const next = [];
    for (const param of previous) {
      if (!wholeSource && !replaced.has(param.output)) next.push(param);
      else if (published.has(param.name)) {
        next.push(published.get(param.name));
        published.delete(param.name);
      }
    }
    next.push(...published.values());

    const pending = parameterScope.pendingComponentDefaults;
    const stillPending = wholeSource ? [] : pending.filter((param) => !replaced.has(param.output));
    parameterScope.pendingComponentDefaults = stillPending;
    const names = new Set(next.map((param) => param.name));
    // Pending defaults may describe component values carried by a legacy draft.
    // Only discard overrides for controls that were previously bound.
    for (const param of previous) {
      if ((wholeSource || replaced.has(param.output)) && !names.has(param.name)) {
        parameterScope.componentOverrides.delete(param.name);
      }
    }
    const schema = privateSnapshot
      ? privateSnapshot.parameterDefaults.filter((param) => param.componentAlias)
      : state.selectedExample.legacyParams;
    const legacy = schema?.filter(({ name, componentAlias }) =>
      host.parameterStatus(parameterScope, name) ||
      (state.legacyDraft && !next.some((control) => control.name === componentAlias))) ?? [];
    const legacyChanged = legacy.length !== state.legacyControls.length
      || legacy.some((param, i) => param !== state.legacyControls[i]);
    const changed = next.length !== previous.length || next.some((param, i) => param.name !== previous[i].name);
    const previousDefaults = new Map(previous.map(({ name, value }) => [name, value]));
    const defaultsChanged = next.some(({ name, value }) =>
      previousDefaults.has(name) && !isSameNumber(value, previousDefaults.get(name)));
    const overrideCount = parameterScope.componentOverrides.size;
    const consumedOverrides = overrideCount !== parameterScope.componentOverrideCount;
    if (consumedOverrides) parameterScope.componentOverrideCount = overrideCount;
    // Preserve the supplied JSON through registration. Existing legacy aliases
    // become component keys once those overrides are used by a published cue.
    const migrated = consumedOverrides && parameterScope.componentAliasesMigrated;
    if (migrated || (state.locallyEdited && (consumedOverrides || defaultsChanged))) state.rawParams = null;
    state.componentControls = next;
    state.legacyControls = legacy;
    if (changed) {
      for (const { name } of previous) if (!names.has(name)) delete state.values[name];
      for (const { name, selectedValue } of next) state.values[name] ??= selectedValue;
    }
    if (changed || legacyChanged || defaultsChanged) renderControls();
    if (changed || legacyChanged || consumedOverrides || defaultsChanged || stillPending.length !== pending.length) {
      notifyDraft();
    }
  }

  function setLink(id, href, show = true) {
    const link = byId(id);
    link.hidden = !href || !show;
    if (href) link.setAttribute("href", href);
    else link.removeAttribute("href");
  }

  function updateSketchDetails(example) {
    const metadata = !waitForSnapshot && editorExamples.includes(example) && sketchMetadata(example);
    const { hosted, source, archive, componentGuide } = metadata ?? {};
    const title = waitForSnapshot ? "Saved sketch" : example.label;
    onTitleChange?.(title);
    byId("sketch-title").textContent = title;
    const description = byId("sketch-description");
    description.textContent = metadata?.description ?? "";
    description.hidden = !metadata?.description;
    setLink("sketch-source-link", source && sourceTreeUrl && projectSourceHref(sourceTreeUrl, source));
    setLink("sketch-license-link", source && sourceTreeUrl && projectSourceHref(sourceTreeUrl, "LICENSE"));
    setLink("hosted-sketch-link", hosted);
    byId("hosted-license-link").hidden = !hosted;
    setLink("archive-demo-link", archive && referenceHref("legacy-playground/examples/" + archive.replace(/\.js$/, ".html")));
    setLink("archive-source-link", archive && `https://github.com/kasparsj/triode/blob/${archiveRevision}/examples/${archive}`);
    setLink("component-source-link", componentGuide && sourceTreeUrl &&
      projectSourceHref(sourceTreeUrl, "src/playground/components/" + componentGuide.source));
    const guide = componentGuide ? "docs/reference/playground-components.html#" + componentGuide.section
      : example.id === terrainPilotId ? "docs/playground.html#terrain-component-pilot" : null;
    setLink("component-guide-link", guide && referenceHref(guide));
    const reproduction = byId("component-reproduction");
    reproduction.textContent = componentGuide?.step ?? "";
    reproduction.hidden = !componentGuide;
    els.exampleAttribution.hidden = waitForSnapshot || !example.reference;
    if (example.reference) els.exampleUpstream.href = threejsExampleSource(example.reference);
    else els.exampleUpstream.removeAttribute("href");
    els.exampleCredit.textContent = example.referenceCredit
      ? " · Original example by " + example.referenceCredit
      : "";
    return metadata;
  }

  function showFallback(message, showStill = false) {
    const example = state.selectedExample;
    const hasStill = showStill && state.previewImage && !state.explicitCode &&
      els.code.value === example.code.trimStart();
    els.fallbackLabel.textContent = hasStill ? "Still from " + example.label + " · " + message : message;
    els.still.hidden = !hasStill;
    if (hasStill) {
      els.still.alt = "Still from " + example.label;
      if (els.still.getAttribute("src") !== state.previewImage) els.still.src = state.previewImage;
    } else {
      els.still.removeAttribute("src");
    }
    els.fallback.hidden = false;
    els.canvas.setAttribute("aria-hidden", "true");
  }

  function hideFallback() {
    els.fallback.hidden = true;
    els.canvas.removeAttribute("aria-hidden");
  }

  function loadDraft({ preset, newSketch: neutral, source, params, review, entry } = {}, { persist } = {}) {
    if (stopping) return;
    const hasCodeOverride = typeof source === "string";
    const rawParams = typeof params === "string" ? params : params ? JSON.stringify(params) : null;
    let paramOverrides = params;
    if (typeof params === "string") {
      try {
        paramOverrides = JSON.parse(params);
      } catch {
        paramOverrides = null;
      }
    }
    if (!paramOverrides || typeof paramOverrides !== "object" || Array.isArray(paramOverrides)) {
      paramOverrides = null;
    }
    const resetGraph = Boolean(privateSnapshot);
    if (resetGraph) {
      privateSnapshot = undefined;
      setLookControls(false);
      lookSelection++;
      invocation++;
    }
    loadExample(preset, {
      neutral, hasCodeOverride, codeOverride: source, paramOverrides, rawParams,
      reviewBeforeRun: review, entry, persist, resetGraph,
    });
  }

  const loadExample = (exampleId, options = {}) => {
    const {
      neutral = false,
      hasCodeOverride = false,
      codeOverride = "",
      paramOverrides = null,
      rawParams = null,
      reviewBeforeRun: restoredReview = false,
      persist = false,
      entry,
      resetGraph = false,
      selectingSnapshot = false,
      runningScope,
    } = options;
    if (stopping) return;
    if (entry !== undefined) draftEntry = entry;
    const requestedExample = playgroundExamples.find((example) => example.id === exampleId);
    const reviewBeforeRun = restoredReview || (waitForSnapshot && !privateSnapshot) || (requireTrustedRun &&
      (rawParams !== null || (exampleId != null && !requestedExample)));
    // Code-only links from the original editor use its first preset's parameter schema.
    const nextExample = requestedExample ?? (neutral ? newSketch : hasCodeOverride ? legacyExamples[0] : defaultExample);
    // A blank draft or a draft replacing a saved snapshot starts a new graph.
    // Ordinary preset switches retain the existing disjoint-output lease rules.
    previewRun = undefined;
    if (!selectingSnapshot) {
      if (nextExample === newSketch || resetGraph) {
        cancelActiveCues();
        host?.resetOutputs();
        hasWorkingOutput = false;
      } else {
        for (const lease of parameterScope?.retainedCues ?? []) lease.cancel();
        host?.resetOutputInspection();
      }
      inspectedOutput = undefined;
      runningSketch = undefined;
    }
    if (!selectingSnapshot || nextExample !== state.selectedExample) {
      if (audioBands) {
        audioBands.dispose();
        host?.retirePreset(audioBandHistory, state.runtime.s[0], audioBands.canvas);
      }
      audioBands = nextExample === audioBandHistory ? createAudioBandControls("playground-quiet") : undefined;
      if (audioBands) els.stageCaption.append(audioBands.controls);
    }
    revision++;
    state.locallyEdited = false;
    state.explicitCode = hasCodeOverride;
    state.reviewBeforeRun = reviewBeforeRun;
    state.rawCode = hasCodeOverride ? codeOverride : null;
    state.rawParams = rawParams;
    state.selectedExample = nextExample;
    state.scalarControls = privateSnapshot
      ? privateSnapshot.parameterDefaults.filter((param) => !param.control && !param.componentAlias)
      : nextExample.params;
    state.values = privateSnapshot ? { ...privateSnapshot.parameterValues } : toParamState(nextExample);
    state.componentControls = privateSnapshot?.parameterDefaults.filter((param) => param.control) ?? [];
    state.legacyDraft = hasCodeOverride && Boolean(nextExample.usesLegacyControls?.(codeOverride));
    state.legacyControls = privateSnapshot
      ? privateSnapshot.parameterDefaults.filter((param) => param.componentAlias)
      : state.legacyDraft ? nextExample.legacyParams : [];
    const overrides = privateSnapshot?.parameterValues ??
      (nextExample.normalizeSavedControls?.(paramOverrides, state.legacyDraft) ?? paramOverrides);
    if (!privateSnapshot) applyParamOverrides(overrides);
    const componentOverrides = readComponentOverrides(overrides);
    const componentAliasesMigrated = !privateSnapshot && [...componentOverrides.keys()].some(key =>
      !Object.hasOwn(paramOverrides ?? {}, key));
    const retainedCues = retainedCueExamples.has(nextExample.id) ? new Set() : undefined;
    const descriptorNames = new Set([...state.scalarControls, ...state.legacyControls].map(({ name }) => name));
    const unregisteredValues = Object.entries(overrides ?? {}).filter(([name, value]) =>
      !componentOverrides.has(name) && !descriptorNames.has(name) && Number.isFinite(value));
    const pendingComponentDefaults = privateSnapshot ? [] : nextExample.componentDefaults ?? [];
    parameterScope = Object.assign(runningScope ?? {}, {
      values: state.values, initial: runningScope ? runningSketch.params : currentParams(),
      retainedCues, unregisteredValues, pendingComponentDefaults,
      componentOverrides, componentAliasesMigrated, componentOverrideCount: componentOverrides.size,
    });
    els.code.value = hasCodeOverride
      ? codeOverride
      : nextExample.code.trimStart();
    els.code.readOnly = namedLook || presentation || (waitForSnapshot && !privateSnapshot);
    updateHighlight();
    els.exampleSelect.value = nextExample.id;
    const metadata = updateSketchDetails(nextExample);
    state.previewImage = metadata && (metadata.hosted ? metadata.image : assetHref(metadata.image));
    renderControls();
    refreshInspection();
    disconnectMandelbrot?.();
    disconnectMandelbrot = nextExample.id === "mandelbrot"
      && state.scalarControls.length
      ? connectMandelbrotNavigation(els.canvas, state.scalarControls, () => {
        const runtime = state.runtime;
        if (rendererReady && !runtime._lost && !runtime.isRenderingAll && runtime.output === runtime.o[0] &&
          host.parameterStatus(parameterScope, "zoom") === "live") return state.values;
      }, setMandelbrotView) : undefined;
    byId("mandelbrot-gestures").hidden = !disconnectMandelbrot;
    updateParameterStatus();
    state.showLegacyLink = !waitForSnapshot && (archivedExamples.includes(nextExample) ||
      (hasCodeOverride && legacyExamples.includes(nextExample)));
    els.legacyLink.hidden = !state.showLegacyLink || !els.legacyLink.hasAttribute("href");
    const runnable = editorExamples.includes(nextExample);
    const draft = hasCodeOverride || (reviewBeforeRun && runnable);
    state.waitingForPlay = runnable && !draft && reducedMotion.matches;
    els.playPreview.hidden = !state.waitingForPlay;
    if (!selectingSnapshot && !initializing) notifyDraft(persist);
    if (selectingSnapshot && hasWorkingOutput) return;
    const autoRun = runnable && !draft && !state.waitingForPlay;
    // Automatic switches can recover the last committed output if the new cue fails.
    if (!autoRun || !rendererReady) hasWorkingOutput = false;
    showInitialPreview(runnable, draft);
    if (rendererReady) {
      if (autoRun) runSketch("buffer");
      else showLoadedStatus(draft);
    } else {
      autoRunOnReady = autoRun;
    }
  };

  function showInitialPreview(runnable, draft) {
    if (rendererUnavailable) showFallback("Live preview unavailable.", runnable && !draft);
    else if (state.waitingForPlay) showFallback("Select Play preview to start.", true);
    else if (state.selectedExample === newSketch && !els.code.value) showFallback("Write a cue in Code, then Run.");
    else if (draft) showFallback(presentation && namedLook ? "Run to preview this look." : "Run to preview this sketch.", true);
    else if (!runnable) showFallback("Open the legacy Playground to run the original sketch.");
    else showFallback("Starting live preview.", true);
  }

  function showLoadedStatus(draft) {
    invocation++;
    if (rendererUnavailable) return;
    clearError();
    setStatus(state.waitingForPlay ? "Preview paused."
      : state.selectedExample === newSketch && !els.code.value ? "New sketch ready."
      : draft ? (presentation ? "Ready to preview." :
        namedLook ? "Look ready. Run look to apply its code." : "Shared sketch loaded. Run to apply it.")
      : "Original sketch loaded. Open the legacy Playground to run it.");
  }

  function report(cause, range, source, { updateStatus = true, preserveAudio = false } = {}) {
    if (stopping) return;
    previewRun = undefined;
    if (!preserveAudio) {
      audioErrorInvocation = invocation;
      audioBands?.setAvailable(false);
    }
    const error = cueError(cause, "Evaluation");
    if (updateStatus) setStatus(error.stage + ": " + error.message, true);
    const { name, line, column } = cueErrorLocation(cause, source, range);
    const details = [name, line && ("Line " + line + (column ? ", column " + column : ""))].filter(Boolean);
    showError([...details, error.message].join("\n"));
    if (error.stage === "Deformation") {
      updateParameterStatus();
      refreshInspection();
    }
  }

  function currentParams() {
    return Object.freeze({ ...state.values });
  }

  function updateParameterStatus() {
    const pending = [];
    for (const row of els.controls.querySelectorAll("[data-parameter]")) {
      const name = row.dataset.parameter;
      const status = rendererReady ? host?.parameterStatus(parameterScope, name) : undefined;
      const untracked = isSameParamNumber(name, parameterScope.initial[name], state.values[name]) ? "applied" : "pending";
      row.dataset.parameterState = status ?? untracked;
      if (row.dataset.parameterState === "pending") pending.push(row.dataset.parameterLabel);
    }
    parameterStatus.textContent = pending.length
      ? `Parameters pending. ${namedLook ? "Run look" : "Run"} to apply ${pending.join(", ")}.` : "";
  }

  async function runSketch(gesture, event) {
    if (!rendererReady || state.runtime._lost || (waitForSnapshot && !privateSnapshot)) return;
    if (namedLook || presentation) {
      if (!event?.isTrusted) return;
      gesture = "buffer";
    }
    const source = els.code.value;
    if (requireTrustedRun && !event?.isTrusted &&
      (event || state.locallyEdited || state.explicitCode || state.reviewBeforeRun ||
        !editorExamples.includes(state.selectedExample) || source !== state.selectedExample.code.trimStart())) return;
    const range = cueRange(source, els.code.selectionStart, els.code.selectionEnd, gesture);
    if (!range || !source.slice(...range).trim()) return;
    previewRun = undefined;
    state.waitingForPlay = false;
    els.playPreview.hidden = true;
    const params = currentParams();
    const paramOwner = parameterScope;
    const reads = new Set();
    const computedParamReads = new Map();
    const values = new Proxy(params, {
      get(target, name) {
        if (Object.hasOwn(target, name)) reads.add(name);
        return target[name];
      },
    });
    const sourceRevision = revision;
    const selection = lookSelection;
    const attempt = ++invocation;
    const example = state.selectedExample;
    const activeAudio = audioBands;
    const entry = draftEntry;
    const preset = editorExamples.includes(example) ? example : undefined;
    const wholeSource = range[0] === 0 && range[1] === source.length;
    const pinDefaults = privateSnapshot?.source === (state.rawCode ?? source);
    const isPreset = preset && wholeSource &&
      (source === preset.code.trimStart() || preset.previousCodes?.some((code) => source === code.trimStart()));
    const { retainedCues } = paramOwner;
    let lease;
    clearError();
    setStatus("Preparing cue");
    els.status.dataset.sourceRevision = sourceRevision;
    els.status.dataset.range = range.join(":");
    try {
      let presetDestinations = [];
      if (!isPreset && preset && (wholeSource || retainedCues)) {
        // Independent cues keep ownership of their stock destinations.
        const stockSource = preset.code.trimStart();
        presetDestinations = [...cueDestinations(stockSource, [0, stockSource.length], "buffer")];
      }
      const recordKey = (site, key) => {
        if ((key !== null && typeof key === "object") || typeof key === "function") {
          // The property access will coerce this value. Avoid running its code twice.
          computedParamReads.set(site, null);
        } else if (computedParamReads.get(site) !== null) {
          const name = typeof key === "symbol" ? key : String(key);
          if (Object.hasOwn(params, name)) {
            if (!computedParamReads.has(site)) computedParamReads.set(site, new Set());
            computedParamReads.get(site).add(name);
          }
        }
        return key;
      };
      const { id, outputs } = await runCue(host, {
        source, range, gesture, trackProducers: true,
        prepare(destinations, admitted) {
          lease = admitted;
          activeCues.add(lease);
          retainedCues?.add(lease);
          const parameterPlan = cueParameterFootprints(source, range, destinations);
          return {
            parameterPlan,
            bindings: {
              params: values, [parameterPlan.recorder]: recordKey,
              ...(activeAudio && { audioBandCanvas: activeAudio.canvas }),
            },
            options: {
              preset, presetDestinations: isPreset ? [...destinations] : presetDestinations, reportOutputs: true,
              replacePreset: isPreset, keepPreset: Boolean(retainedCues), params, paramScope: paramOwner,
              paramFootprints: parameterPlan.footprints, paramReads: reads, computedParamReads, draftEntry: entry,
              resetTrailHistory: isPreset && trailHistoryExamples.has(example.id),
            },
          };
        },
      });
      if (!rendererReady || selection !== lookSelection) return;
      refreshInspection();
      if (entry !== draftEntry || parameterScope !== paramOwner) return;
      syncComponentControls(outputs, { wholeSource, pinDefaults });
      updateParameterStatus();
      if (activeAudio && activeAudio === audioBands) {
        // Disjoint cues can commit after a newer cue updates the editor status.
        if (state.runtime.s[0].src !== activeAudio.canvas) activeAudio.setAvailable(false);
        else if (attempt > audioErrorInvocation) activeAudio.setAvailable(true);
      }
      hasWorkingOutput = true;
      runningSketch = wholeSource
        ? { source, preset: privateSnapshot?.preset ?? example.id, scope: paramOwner, params } : undefined;
      hideFallback();
      if (attempt !== invocation) return;
      if (privateSnapshot && wholeSource && sourceRevision === revision) {
        const displayed = state.runtime.isRenderingAll ? host.availableOutputs() : [state.runtime.output.label];
        if (displayed.length && displayed.every((output) => outputs.includes(output))) previewRun = revisionSnapshot();
      }
      setStatus("Scene committed (" + id + ")");
    } catch (error) {
      if (selection !== lookSelection) return;
      if (attempt === invocation) {
        if (hasWorkingOutput && !els.fallback.hidden) {
          const outputs = host.availableOutputs();
          const { output, isRenderingAll } = state.runtime;
          hasWorkingOutput = isRenderingAll ? outputs.length > 0 : outputs.includes(output?.label);
        }
        report(error, range, source, { preserveAudio: namedLook && hasWorkingOutput &&
          activeAudio && state.runtime.s[0].src === activeAudio.canvas });
        if (hasWorkingOutput) hideFallback();
        else showFallback("Live preview unavailable.", true);
      }
      else if (activeAudio && activeAudio === audioBands) {
        const cancellation = lease?.signal.reason;
        if (!cancellation || (error !== cancellation && error?.cause !== cancellation)) {
          report(error, range, source, { updateStatus: false });
        }
      }
    } finally {
      retainedCues?.delete(lease);
      activeCues.delete(lease);
    }
  }

  function tick(now) {
    state.runtime.tick(previousFrame === undefined ? 16 : now - previousFrame);
    previousFrame = now;
    if (state.runtime.timeSinceLastUpdate === 0) onFrame?.(els.canvas);
  }

  function teardownRenderer() {
    if (rendererCleanup || !state.runtime || creatingHost) return rendererCleanup;
    resizeObserver?.disconnect();
    const runtime = state.runtime;
    const currentHost = host;
    host = undefined;
    const animationStopped = runtime.renderer.setAnimationLoop(null);
    rendererCleanup = Promise.all([
      animationStopped,
      currentHost ? currentHost.shutdown() : runtime.dispose(),
    ]);
    return rendererCleanup;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    rendererReady = false;
    invocation++;
    listeners.abort();
    cancelActiveCues();
    audioBands?.dispose();
    audioBands = undefined;
    disconnectMandelbrot?.();
    editorPresentation.dispose();
    clearTimeout(state.shareStatusTimeoutId);
    for (const control of root.querySelectorAll("button:not([data-playground-panel]), select, textarea, input")) {
      control.disabled = true;
    }
    stopPromise = ready.finally(teardownRenderer).then(() => {
      clearError();
      setStatus("Shut down");
    });
    onShutdown?.();
    return stopPromise;
  }

  function dispose() {
    panelListeners.abort();
    disposePromise ??= stop().finally(() => {
      root.replaceChildren();
      if (!alreadyStyled) root.classList.remove("playground-page");
      delete root.dataset.panel;
      delete root.dataset.layout;
      mountedRoots.delete(root);
    });
    return disposePromise;
  }

  function applyPanel(panel) {
    root.dataset.panel = panel;
    const tabbed = compactView.matches && !root.hasAttribute("data-presentation");
    for (const button of panelButtons) {
      const active = button.dataset.playgroundPanel === panel;
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
      const region = byId(button.getAttribute("aria-controls"));
      region.inert = tabbed && !active;
      if (tabbed) {
        region.setAttribute("role", "tabpanel");
        region.setAttribute("aria-labelledby", button.id);
      } else {
        region.removeAttribute("role");
        region.removeAttribute("aria-labelledby");
      }
    }
  }

  const panelButtons = [...root.querySelectorAll("[data-playground-panel]")];
  const editorPresentation = mountEditorPresentation(root, () => applyPanel(root.dataset.panel));
  const { updateHighlight } = editorPresentation;
  for (const [index, button] of panelButtons.entries()) {
    const select = (tab) => editorPresentation.preserveScroll(() => applyPanel(tab.dataset.playgroundPanel));
    listen(button, "click", () => select(button), panelListeners.signal);
    listen(button, "keydown", (event) => {
      let target;
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") target = panelButtons[1 - index];
      else if (event.key === "Home") target = panelButtons[0];
      else if (event.key === "End") target = panelButtons.at(-1);
      else return;
      event.preventDefault();
      select(target);
      target.focus();
    }, panelListeners.signal);
  }
  function setEditorLayout(layout) {
    if (stopping || !["overlay", "split"].includes(layout)) return;
    editorPresentation.preserveScroll(() => { root.dataset.layout = layout; });
    for (const option of root.querySelectorAll("[data-playground-layout]")) {
      option.setAttribute("aria-pressed", String(option.dataset.playgroundLayout === layout));
    }
    if (!initializing) onLayoutChange?.(layout);
  }

  for (const button of root.querySelectorAll("[data-playground-layout]")) {
    listen(button, "click", () => setEditorLayout(button.dataset.playgroundLayout));
  }
  listen(compactView, "change", () => {
    const editing = byId("playground-code").contains(document.activeElement);
    applyPanel(compactView.matches && editing ? "code" : root.dataset.panel);
  }, panelListeners.signal);
  applyPanel(root.dataset.panel);

  if (presentation) {
    setEditorLayout("split");
    els.runLook.textContent = "Run";
    for (const child of root.children) {
      if (!child.matches(".cue-feedback, .playground-layout")) child.hidden = true;
    }
    byId("playground-code").hidden = true;
    for (const child of byId("playground-preview").children) {
      child.hidden = !child.matches(".playground-stage, .stage-caption");
    }
  }
  els.copyLinkButton.hidden = !onCopyLink;
  els.exampleSelect.append(new Option(newSketch.label, newSketch.id));
  for (const [label, examples] of [
    ["Playground", editorExamples.filter(({ reference }) => !reference)],
    ["Three.js adaptations", editorExamples.filter(({ reference }) => reference)],
    ["Original sketches", archivedExamples],
  ]) {
    const group = document.createElement("optgroup");
    group.label = label;
    for (const example of examples) group.append(new Option(example.label, example.id));
    els.exampleSelect.append(group);
  }

  listen(els.exampleSelect, "change", (event) => {
    const id = event.target.value;
    const previous = state.selectedExample.id;
    if (id === previous) return;
    els.exampleSelect.value = previous;
    if (onPresetRequest) onPresetRequest(id, els.exampleSelect);
    else loadDraft({ preset: id, newSketch: !id }, { persist: true });
  });
  listen(els.runButton, "click", (event) => runSketch("block", event));
  setLookControls(false);
  listen(els.runWholeSketch, "click", (event) => runSketch("buffer", event));
  listen(els.runLook, "click", (event) => runSketch("buffer", event));
  listen(els.resetButton, "click", () => {
    const id = state.selectedExample.id;
    if (onResetRequest) onResetRequest(id, els.resetButton);
    else loadDraft({ preset: id, newSketch: !id, entry: draftEntry }, { persist: true });
  });
  if (onCopyLink) listen(els.copyLinkButton, "click", () => onCopyLink(draftSnapshot()));
  listen(els.copySourceButton, "click", copySource);
  listen(els.outputPicker, "change", () => inspectOutput(els.outputPicker.value));
  listen(els.returnOutput, "click", () => {
    inspectOutput("");
    els.outputPicker.focus({ preventScroll: true });
  });
  listen(els.jumpToCue, "click", () => {
    const producer = inspectedOutput && host?.outputProducer(inspectedOutput, els.code.value);
    if (!producer) return;
    applyPanel("code");
    editorPresentation.revealRange(producer.range);
  });
  listen(els.playPreview, "click", (event) => {
    const fullscreen = root.querySelector("[data-enter-presentation]");
    fullscreen.focus({ preventScroll: true });
    void runSketch("buffer", event);
  });
  listen(els.code, "input", () => {
    if (!rendererReady && els.code.value !== state.selectedExample.code.trimStart()) autoRunOnReady = false;
    revision++;
    state.locallyEdited = true;
    state.explicitCode ||= state.selectedExample === newSketch;
    state.rawCode = null;
    state.legacyDraft = Boolean(state.selectedExample.usesLegacyControls?.(els.code.value));
    notifyDraft();
    refreshInspection();
    if (rendererUnavailable) showFallback("Live preview unavailable.", true);
    else if (!hasWorkingOutput) {
      state.waitingForPlay = false;
      els.playPreview.hidden = true;
      showInitialPreview(editorExamples.includes(state.selectedExample), true);
    }
  });
  listen(els.code, "keydown", (event) => {
    if (event.key !== "Enter") return;
    const gesture = event.altKey ? "block" : event.ctrlKey ? (event.shiftKey ? "buffer" : "line") : null;
    if (!gesture) return;
    event.preventDefault();
    runSketch(gesture, event);
  });
  listen(els.clearButton, "click", async () => {
    if (!rendererReady || state.runtime._lost) return;
    previewRun = undefined;
    const output = byId("scene-output").value;
    const entry = draftEntry;
    const selection = lookSelection;
    const attempt = ++invocation;
    try {
      const id = await host.clear(state.runtime.synth[output]);
      if (!rendererReady || selection !== lookSelection) return;
      refreshInspection();
      if (entry !== draftEntry) return;
      hasWorkingOutput = host.availableOutputs().length > 0;
      runningSketch = undefined;
      if (attempt === invocation) {
        clearError();
        setStatus("Scene cleared (" + id + ")");
      }
      syncComponentControls([output]);
      updateParameterStatus();
    } catch (error) {
      if (attempt === invocation) report(error);
    }
  });
  listen(byId("shutdown-btn"), "click", () => void stop().catch(console.error));
  if (onRetryRequest) listen(els.retryButton, "click", () => onRetryRequest(els.retryButton));
  listen(els.still, "error", () => {
    els.still.hidden = true;
    els.fallbackLabel.textContent = "Still image unavailable.";
  });

  loadDraft(draft ?? (waitForSnapshot ? { newSketch: true, review: true } : undefined));
  initializing = false;
  const ready = initializeRenderer();

  async function initializeRenderer() {
    const recover = (error) => {
      if (stopping || rendererUnavailable) return;
      invocation++;
      rendererReady = false;
      rendererUnavailable = true;
      updateParameterStatus();
      onRendererUnavailable?.();
      els.retryButton.hidden = !onRetryRequest;
      els.runButton.disabled = true;
      els.runWholeSketch.disabled = true;
      els.runLook.disabled = true;
      els.clearButton.disabled = true;
      els.playPreview.hidden = true;
      showFallback("Live preview unavailable.", true);
      refreshInspection();
      report(error);
      void teardownRenderer()?.catch(console.error);
    };

    try {
      const [width, height] = canvasSize();
      Object.assign(els.canvas, { width, height });
      const runtime = await Triode.create({
        canvas: els.canvas, width, height, detectAudio: false, makeGlobal: false, autoLoop: false, forceWebGL,
        onError: (error) => error.stage === "Device" ? recover(error) : report(error),
      });
      state.runtime = runtime;
      if (stopping || rendererUnavailable) {
        await teardownRenderer();
        return;
      }
      creatingHost = true;
      try {
        host = await createSceneHost(runtime, report);
      } finally {
        creatingHost = false;
      }
      if (stopping || rendererUnavailable) {
        await teardownRenderer();
        return;
      }
      const resize = () => host?.resize(...canvasSize());
      resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(byId("stage-frame"));
      listen(window, "resize", resize);
      observeRenderer?.(runtime, host, () => runtime.renderer.getAnimationLoop(), { DataUtils, Mesh });
      await runtime.renderer.setAnimationLoop(tick);
      if (stopping || rendererUnavailable) return;

      rendererReady = true;
      els.runButton.disabled = false;
      els.runWholeSketch.disabled = false;
      els.runLook.disabled = false;
      els.clearButton.disabled = false;
      els.playPreview.disabled = false;
      refreshInspection();
      const runnable = editorExamples.includes(state.selectedExample);
      if (autoRunOnReady) runSketch("buffer");
      else if (state.waitingForPlay || state.explicitCode || state.reviewBeforeRun || !runnable) {
        showLoadedStatus(state.explicitCode || (runnable && state.reviewBeforeRun));
      } else {
        setStatus("Draft ready. Run to apply it.");
      }
    } catch (error) {
      recover(cueError(error, "Startup"));
      await teardownRenderer();
    }
  }

  return {
    ready,
    dispose,
    loadDraft,
    draftSnapshot,
    revisionSnapshot,
    applySnapshot: applyPrivateSnapshot,
    selectSnapshot: selectPrivateSnapshot,
    setLayout: setEditorLayout,
    previewRevision,
    setArchiveLinks,
    setShareStatus,
    canvas: els.canvas,
    pauseAudio: () => audioBands?.stop(),
  };
}
