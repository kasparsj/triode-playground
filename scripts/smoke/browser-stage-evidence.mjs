import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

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
  const viewportRow = document.createElement('canvas');
  viewportRow.height = 1;
  const viewportContext = viewportRow.getContext('2d', { willReadFrequently: true });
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
  function exposedStage(canvas, points) {
    const box = canvas.getBoundingClientRect();
    return points.every((fraction) => document.elementFromPoint(box.x + box.width * fraction, box.y + box.height / 2) === canvas);
  }

  let witness;
  function startWitness(points) {
    const stamp = document.createElement('canvas');
    stamp.width = 48;
    stamp.height = 2;
    stamp.style.cssText = 'position:fixed;left:0;top:0;width:48px;height:2px;z-index:2147483647;pointer-events:none';
    document.body.append(stamp);
    witness = { points, stamp, context: stamp.getContext('2d'), draws: {} };
    return { at: performance.now(), origin: performance.timeOrigin };
  }
  function witnessDraw(canvas, event) {
    if (!witness) return;
    const { points, context, draws } = witness;
    const { x, y, width, height } = canvas.getBoundingClientRect();
    const rowY = Math.floor(y + height / 2);
    const samples = points.map((point) => Math.floor(x + point * width));
    const left = Math.floor(x);
    const rowWidth = Math.ceil(x + width) - left;
    if (viewportRow.width !== rowWidth) viewportRow.width = rowWidth;
    viewportContext.clearRect(0, 0, rowWidth, 1);
    // Sample at viewport pixel centers. The stage can occupy a fractional CSS
    // box, including when a parse message adds a scrollbar.
    viewportContext.drawImage(canvas, x - left, y - rowY, width, height);
    const colors = samples.map((column) =>
      Array.from(viewportContext.getImageData(column - left, 0, 1, 1).data));
    // Paint the draw ID outside the stage in the same compositor frame.
    for (let bit = 0; bit < 24; bit++) {
      context.fillStyle = event.frame & (1 << bit) ? '#fff' : '#000';
      context.fillRect(bit * 2, 0, 2, 2);
    }
    draws[event.frame] = { draw: event, sampledAt: performance.now(), samples, rowY,
      pixels: colors, box: { x, y, width, height }, exposed: samples.every((column) =>
        document.elementFromPoint(column + 0.5, rowY + 0.5) === canvas) };
  }
  async function finishWitness(frames) {
    const { stamp, draws } = witness;
    stamp.remove();
    witness = undefined;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const matched = [];
    const captures = [];
    for (const { id, image, metadata } of frames) {
      const { timestamp } = metadata ?? {};
      const blob = await (await fetch('data:image/png;base64,' + image)).blob();
      const bitmap = await createImageBitmap(blob);
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      const bits = context.getImageData(0, 1, 48, 1).data;
      let frame = 0;
      for (let bit = 0; bit < 24; bit++) if (bits[(bit * 2 + 1) * 4] > 127) frame |= 1 << bit;
      const stage = draws[frame];
      const at = timestamp === undefined ? stage?.sampledAt : timestamp * 1000 - performance.timeOrigin;
      const capture = { id, frame, metadata, at, sampledAt: stage?.sampledAt, box: stage?.box };
      captures.push(capture);
      if (!stage?.exposed) {
        capture.state = stage ? 'occluded stage' : 'missing draw stamp';
        continue;
      }
      const pixels = stage.samples.map((column) => Array.from(context.getImageData(column, stage.rowY, 1, 1).data));
      const maxDelta = Math.max(...pixels.flatMap((pixel, index) =>
        pixel.map((channel, i) => Math.abs(channel - stage.pixels[index][i]))));
      Object.assign(capture, { maxDelta, pixels, stagePixels: stage.pixels });
      if (maxDelta > 6 || at + 2 < stage.sampledAt) {
        capture.state = maxDelta > 6 ? 'different pixels' : 'compositor clock before stage';
        continue;
      }
      capture.state = 'matched';
      matched.push({ id, at, timestamp, ...stage, pixels, stagePixels: stage.pixels });
    }
    return { matched, captures, witnessed: Object.keys(draws).length };
  }
  window.stageEvidence = { stageRow, outputRow, outputY, createCanvasReader, exposedStage,
    startWitness, witnessDraw, finishWitness };
}

export async function visibleStageScreenshot(page, path, fractions, { limit = 4, waitMs = 210 } = {}) {
  const before = await page.evaluate((points) => window.stageEvidence.startWitness(points), fractions);
  const frames = [];
  const chromium = page.context().browser().browserType().name() === 'chromium';
  const session = chromium ? await page.context().newCDPSession(page) : undefined;
  try {
    if (session) {
      let resolveFrames;
      const ready = new Promise((resolve) => { resolveFrames = resolve; });
      session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
        void session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
        if (frames.length < limit) frames.push({ id: frames.length + 1, image: data, metadata });
        if (frames.length === limit) resolveFrames();
      });
      await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
      await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, waitMs))]);
      await session.send('Page.stopScreencast');
    } else {
      const png = await page.screenshot({ scale: 'css' });
      frames.push({ id: 1, image: png.toString('base64') });
    }
  } finally {
    await session?.detach();
  }
  const result = await page.evaluate((images) => window.stageEvidence.finishWitness(images), frames);
  const frame = result.matched.find((capture) => !chromium || capture.timestamp !== undefined);
  if (!frame) {
    await writeFile(path + '.json', JSON.stringify(result, null, 2));
    for (const capture of frames) {
      await writeFile(path.replace(/\.png$/, `-unmatched-${capture.id}.png`), Buffer.from(capture.image, 'base64'));
    }
  }
  assert.ok(frame,
    ['No clocked compositor capture matched the stage', frames.length, 'compositor frames and', result.witnessed, 'stage draws'].join(' '));
  await writeFile(path, Buffer.from(frames.find(({ id }) => id === frame.id).image, 'base64'));
  return { before, after: frame, captures: result.captures,
    method: chromium ? 'Page.screencastFrame' : 'visible page screenshot' };
}
