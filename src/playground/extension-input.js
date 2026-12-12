import { RenderTarget, UnsignedByteType } from 'three';
import { withRendererState } from '../../engine/src/output.js';
import { createBlit } from '../../engine/src/tsl/renderer.js';

const maxInputDimension = 256;

// Own a private readback target. The output history can be reused by the next draw
// as soon as the blit and readback commands have been submitted.
export function createExtensionInput(renderer, output, getFrame) {
  let target;
  let blit;
  let reading = false;
  let released = false;

  async function capture(frame) {
    const source = frame.target;
    const scale = Math.min(1, maxInputDimension / Math.max(source.width, source.height));
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    reading = true;
    try {
      if (!target) {
        target = new RenderTarget(width, height, { depthBuffer: false, type: UnsignedByteType });
        blit = createBlit(source.texture);
      } else {
        target.setSize(width, height);
      }
      withRendererState(renderer, () => blit.draw(renderer, source.texture, target));
      const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
      if (released) return;
      const image = new ImageData(width, height);
      const stride = pixels.length / height;
      for (let row = 0; row < height; row++) {
        const sourceRow = renderer.backend.isWebGLBackend ? height - row - 1 : row;
        const start = sourceRow * stride;
        image.data.set(pixels.subarray(start, start + width * 4), row * width * 4);
      }
      return await createImageBitmap(image, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    } finally {
      reading = false;
      if (released) target?.dispose();
    }
  }

  return {
    label: output.label, getFrame, capture,
    release() {
      released = true;
      blit?.dispose();
      if (!reading) target?.dispose();
    },
  };
}
