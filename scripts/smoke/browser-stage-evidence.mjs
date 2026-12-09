import assert from 'node:assert/strict';

// Install with Playwright.addInitScript so the probes can observe the built app.
export function installStageEvidence() {
  const topRow = (height, fraction) => Math.floor(height * fraction);
  const outputY = (renderer, height, fraction) => {
    const y = topRow(height, fraction);
    return renderer.backend.isWebGLBackend ? height - 1 - y : y;
  };
  const copy = document.createElement('canvas');
  copy.height = 1;
  const copyContext = copy.getContext('2d', { willReadFrequently: true });
  const stageRow = (canvas, fraction = 0.5) => {
    const { width, height } = canvas;
    const y = topRow(height, fraction);
    if (copy.width !== width) copy.width = width;
    copyContext.clearRect(0, 0, width, 1);
    copyContext.drawImage(canvas, 0, y, width, 1, 0, 0, width, 1);
    return Array.from(copyContext.getImageData(0, 0, width, 1).data);
  };
  const outputRow = (renderer, output, fromHalfFloat, fraction = 0.5) => {
    const target = output.history.read;
    const y = outputY(renderer, target.height, fraction);
    const width = target.width;
    const texture = target.texture.uuid;
    return renderer.readRenderTargetPixelsAsync(target, 0, y, width, 1).then((values) => ({
      width, y, texture, rgba: Array.from(values, (value) =>
        Math.round(Math.max(0, Math.min(1, fromHalfFloat(value))) * 255)),
    }));
  };

  function createCanvasReader(renderer, canvas, limit) {
    const device = renderer.backend.device;
    const context = renderer.getContext();
    const free = [];
    const pending = new Set();
    let peak = 0;
    let dropped = 0;
    let capacity = 0;
    const bgra = device && navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm';
    const pollGL = () => {
      for (const job of pending) {
        const status = context.clientWaitSync(job.fence, 0, 0);
        if (status === context.TIMEOUT_EXPIRED) continue;
        context.deleteSync(job.fence);
        if (status === context.WAIT_FAILED) {
          job.complete(undefined, 'WebGL canvas fence failed');
          continue;
        }
        const prior = context.getParameter(context.PIXEL_PACK_BUFFER_BINDING);
        const pixels = new Uint8Array(job.width * 4);
        context.bindBuffer(context.PIXEL_PACK_BUFFER, job.buffer);
        context.getBufferSubData(context.PIXEL_PACK_BUFFER, 0, pixels);
        context.bindBuffer(context.PIXEL_PACK_BUFFER, prior);
        job.complete(pixels);
      }
    };
    function capture(event, readback) {
      if (!device) pollGL();
      event.pendingBefore = pending.size;
      if (pending.size >= limit) {
        dropped++;
        event.readback = 'capacity';
        return;
      }
      const { width, height } = canvas;
      const y = topRow(height, 0.5);
      const bytes = Math.ceil(width * 4 / 256) * 256;
      if (bytes !== capacity) {
        if (pending.size) {
          dropped++;
          event.readback = 'resize with reads pending';
          return;
        }
        dispose();
        capacity = bytes;
      }
      const buffer = free.pop() ?? (device
        ? device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
        : context.createBuffer());
      const job = { buffer, width };
      job.complete = (pixels, error) => {
        if (pixels && bgra) {
          for (let i = 0; i < pixels.length; i += 4) [pixels[i], pixels[i + 2]] = [pixels[i + 2], pixels[i]];
        }
        free.push(buffer);
        pending.delete(job);
        event.readback = error ?? 'ready';
        event.readbackResolvedAt = performance.now();
        if (pixels) readback(pixels);
      };
      event.readback = 'pending';
      pending.add(job);
      peak = Math.max(peak, pending.size);
      if (device) {
        // Three configures the destination canvas with COPY_SRC. Copy its current
        // swap-chain texture after the real stage draw and before returning to rAF.
        try {
          const encoder = device.createCommandEncoder();
          encoder.copyTextureToBuffer({ texture: context.getCurrentTexture(), origin: [0, y, 0] },
            { buffer, bytesPerRow: bytes }, [width, 1, 1]);
          device.queue.submit([encoder.finish()]);
          buffer.mapAsync(GPUMapMode.READ).then(() => {
            const pixels = new Uint8Array(buffer.getMappedRange(), 0, width * 4).slice();
            buffer.unmap();
            job.complete(pixels);
          }, (error) => job.complete(undefined, error.message));
        } catch (error) {
          job.complete(undefined, error.message);
        }
      } else {
        const prior = context.getParameter(context.PIXEL_PACK_BUFFER_BINDING);
        const framebuffer = context.getParameter(context.READ_FRAMEBUFFER_BINDING);
        context.bindFramebuffer(context.READ_FRAMEBUFFER, null);
        context.bindBuffer(context.PIXEL_PACK_BUFFER, buffer);
        context.bufferData(context.PIXEL_PACK_BUFFER, bytes, context.STREAM_READ);
        context.readPixels(0, canvas.height - 1 - y, width, 1, context.RGBA, context.UNSIGNED_BYTE, 0);
        job.fence = context.fenceSync(context.SYNC_GPU_COMMANDS_COMPLETE, 0);
        context.bindBuffer(context.PIXEL_PACK_BUFFER, prior);
        context.bindFramebuffer(context.READ_FRAMEBUFFER, framebuffer);
        context.flush();
      }
    }
    async function drain() {
      const deadline = performance.now() + 2000;
      while (pending.size && performance.now() < deadline) {
        if (!device) pollGL();
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
    }
    function dispose() {
      for (const buffer of free.splice(0)) {
        if (device) buffer.destroy();
        else context.deleteBuffer(buffer);
      }
    }
    return { capture, drain, dispose, stats: () => ({ limit, peak, dropped, pending: pending.size }) };
  }
  window.stageEvidence = { stageRow, outputRow, outputY, createCanvasReader };
}
export async function visibleStageScreenshot(page, path, fractions) {
  const before = await page.evaluate((points) => {
    const canvas = document.querySelector('#playground-canvas');
    const { x, y, width, height } = canvas.getBoundingClientRect();
    const clip = { x: Math.ceil(x + scrollX), y: Math.ceil(y + scrollY),
      width: Math.floor(width) - 1, height: Math.floor(height) - 1 };
    const elements = points.map((fraction) => document.elementFromPoint(x + width * fraction, y + height / 2));
    const hits = elements.map((element) => element?.id || element?.tagName);
    return { clip, hits, exposed: elements.every((element) => element === canvas), at: performance.now(),
      draw: window.stageEvidence.lastFrame() };
  }, fractions);
  assert.ok(before.exposed, 'The visible stage is covered at the sampled positions: ' + before.hits.join(', '));
  const png = await page.screenshot({ path, clip: before.clip, scale: 'css' });
  const after = await page.evaluate(async ({ image, points }) => {
    const canvas = document.querySelector('#playground-canvas');
    const { x, y, width, height } = canvas.getBoundingClientRect();
    const exposed = points.every((fraction) => document.elementFromPoint(x + width * fraction, y + height / 2) === canvas);
    const at = performance.now();
    const draw = window.stageEvidence.lastFrame();
    const blob = await (await fetch('data:image/png;base64,' + image)).blob();
    const bitmap = await createImageBitmap(blob);
    const sample = document.createElement('canvas');
    sample.width = bitmap.width;
    sample.height = 1;
    const context = sample.getContext('2d', { willReadFrequently: true });
    context.drawImage(bitmap, 0, Math.floor(bitmap.height / 2), bitmap.width, 1, 0, 0, bitmap.width, 1);
    bitmap.close();
    const pixels = points.map((fraction) =>
      Array.from(context.getImageData(Math.floor(sample.width * fraction), 0, 1, 1).data));
    return { at, draw, exposed, pixels };
  }, { image: png.toString('base64'), points: fractions });
  assert.ok(after.exposed, 'The stage canvas must remain exposed through capture');
  return { before, after };
}
