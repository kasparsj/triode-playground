function extensionUrl(address) {
  const url = new URL(address, document.baseURI);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new TypeError('An extension needs an HTTPS URL or a local HTTP URL.');
  }
  return url.href;
}

function parameterSnapshot(readParameters) {
  const value = readParameters ? readParameters() : {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Extension parameters must be an object.');
  }
  const entries = Object.entries(value);
  if (entries.some(([, parameter]) =>
    !Number.isFinite(parameter) && typeof parameter !== 'string' && typeof parameter !== 'boolean' && parameter !== null)) {
    throw new TypeError('Extension parameters must be scalar values.');
  }
  return Object.fromEntries(entries);
}

function sameParameters(previous, next) {
  return previous !== undefined && Object.keys(previous).length === Object.keys(next).length &&
    Object.keys(next).every(key => Object.hasOwn(previous, key) && Object.is(previous[key], next[key]));
}

const inputIntervalMs = 100;

export async function connectExtension(signal, address, readParameters, reportError, input) {
  signal.throwIfAborted();
  const url = extensionUrl(address);
  if (readParameters !== undefined && typeof readParameters !== 'function') {
    throw new TypeError('Expected an extension parameter callback.');
  }
  const canvas = document.createElement('canvas');
  if (input) canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Unable to create the extension canvas.');

  const iframe = document.createElement('iframe');
  iframe.hidden = true;
  iframe.title = 'Triode extension';
  iframe.referrerPolicy = 'no-referrer';
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.src = url;
  const channel = new MessageChannel();
  const listeners = new AbortController();
  const maxDimension = 4096;
  const timeoutMs = 10000;

  return new Promise((resolve, reject) => {
    let active = true;
    let prepared = false;
    let started = false;
    let hasFrame = false;
    let pending = false;
    // A reply is eligible only after capture completes and the request is posted.
    let sent = false;
    let requestId = 0;
    let lastInput;
    let nextInputAt = 0;
    let lastParameters;
    let preparationError;
    let animation;
    let timeout;
    let frameUpdated;

    function release() {
      if (!active) return;
      active = false;
      listeners.abort();
      cancelAnimationFrame(animation);
      clearTimeout(timeout);
      channel.port1.close();
      channel.port2.close();
      iframe.remove();
      input?.release();
    }

    function fail(error) {
      if (!active) return;
      release();
      if (!prepared) reject(error);
      else if (!started) preparationError = error;
      else reportError(new Error(`The hosted sketch stopped. Run the cue to reconnect. ${error.message}`, { cause: error }));
    }

    function setDeadline(message) {
      clearTimeout(timeout);
      timeout = setTimeout(() => fail(new Error(message)), timeoutMs);
    }

    function prepare() {
      clearTimeout(timeout);
      prepared = true;
      resolve({ canvas, start, release, check });
    }

    function check() {
      if (preparationError) throw preparationError;
    }

    async function requestFrame(now) {
      if (!active || pending || (input && now < nextInputAt)) return;
      let bitmap;
      try {
        const frame = input?.getFrame();
        if (input && !frame) return;
        const parameters = parameterSnapshot(readParameters);
        if (lastInput === frame && sameParameters(lastParameters, parameters)) return;
        pending = true;
        if (input) {
          nextInputAt = now + inputIntervalMs;
          if (hasFrame) setDeadline(`The extension timed out capturing or rendering ${input.label}.`);
          bitmap = await input.capture(frame);
          if (!active) return;
          if (!(bitmap instanceof ImageBitmap)) {
            throw new Error(`The extension could not capture ${input.label}.`);
          }
          const current = input.getFrame();
          if (!current || current.passes !== frame.passes || current.sizeVersion !== frame.sizeVersion) {
            pending = false;
            if (hasFrame) clearTimeout(timeout);
            return;
          }
        } else if (prepared) {
          setDeadline('The extension did not return a frame.');
        }
        const message = { type: 'render', parameters };
        if (input) {
          Object.assign(message, { input: bitmap, requestId: ++requestId });
          channel.port1.postMessage(message, [bitmap]);
          bitmap = undefined;
          nextInputAt = performance.now() + inputIntervalMs;
        } else {
          channel.port1.postMessage(message);
        }
        lastInput = frame;
        lastParameters = parameters;
        sent = true;
      } catch (error) {
        fail(error);
      } finally {
        if (bitmap instanceof ImageBitmap) bitmap.close();
      }
    }

    function update(now) {
      animation = requestAnimationFrame(update);
      requestFrame(now);
    }

    function start(onFrame) {
      started = true;
      listeners.abort();
      frameUpdated = onFrame;
      if (input) {
        setDeadline(`The extension did not return its first frame for ${input.label}. Make sure the output is drawing.`);
      }
      if (active && (input || readParameters)) animation = requestAnimationFrame(update);
    }

    channel.port1.onmessage = ({ data }) => {
      const bitmap = data?.bitmap;
      try {
        if (!active) return;
        if (input && !started) {
          if (data?.type === 'ready') {
            if (!prepared) prepare();
            return;
          }
          if (data?.type !== 'error') return;
        } else if (!sent || (input && data?.requestId !== requestId)) {
          return;
        }
        if (data?.type === 'error') {
          throw new Error(typeof data.message === 'string' ? data.message : 'The extension could not render.');
        }
        if (data?.type !== 'frame' || !(bitmap instanceof ImageBitmap) ||
            !bitmap.width || !bitmap.height || bitmap.width > maxDimension || bitmap.height > maxDimension) {
          throw new Error('The extension returned an invalid frame.');
        }
        const resized = canvas.width !== bitmap.width || canvas.height !== bitmap.height;
        if (hasFrame && resized) throw new Error('The hosted sketch changed its frame size.');
        if (resized) Object.assign(canvas, { width: bitmap.width, height: bitmap.height });
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0);
        clearTimeout(timeout);
        pending = false;
        sent = false;
        hasFrame = true;
        if (!prepared) prepare();
        frameUpdated?.(resized);
      } catch (error) {
        fail(error);
      } finally {
        if (bitmap instanceof ImageBitmap) bitmap.close();
      }
    };
    channel.port1.onmessageerror = () => fail(new Error('The extension sent an unreadable frame.'));
    const startup = { once: true, signal: listeners.signal };
    iframe.addEventListener('load', () => {
      try {
        // The sandbox gives the frame an opaque origin. Send the port only to this frame.
        const message = { type: 'triode-extension-connect' };
        if (input) message.input = true;
        iframe.contentWindow.postMessage(message, '*', [channel.port2]);
        if (!input) requestFrame();
      } catch (error) {
        fail(error);
      }
    }, startup);
    iframe.addEventListener('error', () => fail(new Error('The extension page could not load.')), startup);
    signal.addEventListener('abort', () => fail(signal.reason), startup);
    setDeadline(input ? 'The extension did not acknowledge texture input.' : 'The extension did not return a frame.');
    document.body.append(iframe);
  });
}
