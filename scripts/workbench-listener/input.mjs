const limit = 128;

export function readPairingCode(input, { signal, prompt }) {
  return new Promise((resolve, reject) => {
    const value = Buffer.alloc(limit);
    const wasRaw = input.isRaw === true;
    let length = 0;
    let raw = false;
    function finish(ok) {
      input.pause();
      input.off('data', data);
      input.off('end', end);
      input.off('close', fail);
      input.off('error', fail);
      signal.removeEventListener('abort', fail);
      if (raw) {
        try { input.setRawMode(wasRaw); } catch { ok = false; }
      }
      const result = ok && length ? value.toString('ascii', 0, length) : null;
      value.fill(0);
      if (result !== null) resolve(result);
      else reject(new Error('Pairing input cancelled or invalid.'));
    }
    function fail() { finish(false); }
    function end() { finish(true); }
    function data(chunk) {
      if (!Buffer.isBuffer(chunk) || chunk.length > limit + 2) return fail();
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i];
        if (byte === 13 || byte === 10) {
          if (i !== chunk.length - 1 && !(byte === 13 && i === chunk.length - 2 && chunk[i + 1] === 10)) return fail();
          return end();
        }
        if (raw && (byte === 127 || byte === 8)) {
          if (length) value[--length] = 0;
        } else {
          if (byte < 33 || byte > 126 || length === limit) return fail();
          value[length++] = byte;
        }
      }
    }
    try {
      if (signal.aborted || input.destroyed || input.readableEnded) return fail();
      if (input.isTTY) {
        input.setRawMode(true);
        raw = true;
        prompt();
      }
      signal.addEventListener('abort', fail, { once: true });
      input.once('error', fail);
      input.once('end', end);
      input.once('close', fail);
      input.on('data', data);
      input.resume();
    } catch { fail(); }
  });
}
