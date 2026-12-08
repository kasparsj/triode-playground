import { mountEditor } from "../../../src/editor/index.js";

const root = document.querySelector("#mount");
const fixture = {
  draftChanges: [],
  statuses: [],
  mount({ draft, forceWebGL = true, waitForSnapshot = false } = {}) {
    fixture.draftChanges.length = 0;
    fixture.statuses.length = 0;
    fixture.editor = mountEditor(root, {
      draft,
      forceWebGL,
      waitForSnapshot,
      onDraftChange(draft, change) {
        fixture.draftChanges.push({ draft, change });
      },
      onStatus(status) {
        fixture.statuses.push(status);
      },
      observeRenderer(runtime, _sceneHost, getAnimationLoop) {
        fixture.getAnimationLoop = getAnimationLoop;
        const { canvas, presentation } = runtime;
        const sample = document.createElement("canvas");
        sample.width = sample.height = 1;
        const context = sample.getContext("2d", { willReadFrequently: true });
        let capture = false;
        fixture.requestPixel = () => {
          fixture.pixel = null;
          capture = true;
        };
        const draw = presentation.draw;
        presentation.draw = function (...args) {
          const result = draw.apply(this, args);
          if (capture) {
            context.drawImage(canvas, canvas.width >> 1, canvas.height >> 1, 1, 1, 0, 0, 1, 1);
            fixture.pixel = Array.from(context.getImageData(0, 0, 1, 1).data);
            capture = false;
          }
          return result;
        };
      },
    });
  },
};
window.libraryFixture = fixture;
