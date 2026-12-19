/**
 * MP-03 — a download that stops delivering bytes must fail, release the
 * single-flight lock, and delete nothing that was already complete. The bound is
 * on SILENCE, never on total time.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { downloadFile, downloadParts } = require('../app/main/model-downloader');
const { ensureModel } = require('../app/main/model-store');
const { DEADLINES, DeadlineError } = require('../app/stt/deadlines');

const STALL = DEADLINES.DOWNLOAD_STALL_MS;
const never = () => new Promise(() => {});
const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-stall-'));
// Real disk writes happen between chunks, so yield real time (captured before
// any test fakes the clock), not a fixed number of event-loop turns.
const realSetTimeout = setTimeout;
const flush = () => new Promise((r) => realSetTimeout(r, 500));
// Under CPU load a fixed flush can end before the disk write does (C9): wait on the result.
async function settle(out, ms = 3000) {
  for (let waited = 0; !out.done && waited < ms; waited += 20) await new Promise((r) => realSetTimeout(r, 20));
}
function watch(promise) {
  const out = { done: false };
  promise.then((v) => { out.done = true; out.value = v; }, (e) => { out.done = true; out.error = e; });
  return out;
}
const head = (len, ranges = false) => ({
  ok: true, status: 200,
  headers: new Map([['content-length', String(len)], ...(ranges ? [['accept-ranges', 'bytes']] : [])]),
});
/** A body whose chunks are released by the test. */
function manualBody() {
  const queue = []; let wake = null; let waiting = false;
  return {
    push(chunk) { waiting = false; queue.push(chunk); wake?.(); },
    end() { waiting = false; queue.push(null); wake?.(); },
    /** Resolves once the downloader has written what it was given and asks for more. */
    async idle() {
      for (let i = 0; i < 1000 && !waiting; i++) await new Promise((r) => realSetTimeout(r, 10));
      assert.ok(waiting, 'the download never came back for the next chunk');
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!queue.length) { waiting = true; await new Promise((r) => { wake = r; }); }
        waiting = false;
        const c = queue.shift();
        if (c === null) return;
        yield c;
      }
    },
  };
}

describe('stall timer', () => {
  test('body that yields then goes silent: rejects, aborts, removes .part', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const dest = path.join(tmpdir(), 'a.bin');
    const body = manualBody(); body.push(Buffer.alloc(1024));
    let signal;
    const out = watch(downloadFile('u', dest, {
      fetchImpl: async (_u, init) => {
        if (init.method === 'HEAD') return head(4096);
        signal = init.signal;
        return { ok: true, status: 200, body };
      },
    }));
    await body.idle();
    t.mock.timers.tick(STALL - 1); await flush();
    assert.strictEqual(out.done, false);
    t.mock.timers.tick(1);
    // closing and removing the .part is real disk I/O: wait for it, however slow the disk
    await settle(out);
    assert.match(out.error.message, /timed out/);
    assert.strictEqual(signal.aborted, true);
    assert.strictEqual(fs.existsSync(`${dest}.part`), false);
  });

  test('slow but alive: every chunk rearms, so total time is unlimited', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const dest = path.join(tmpdir(), 'a.bin');
    const body = manualBody();
    const out = watch(downloadFile('u', dest, {
      fetchImpl: async (_u, init) => (init.method === 'HEAD' ? head(5) : { ok: true, body }),
    }));
    await body.idle();
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(STALL - 1);
      body.push(Buffer.from([i])); await body.idle();
    }
    body.end(); await settle(out);
    assert.strictEqual(out.error, undefined);
    assert.strictEqual(out.value.bytes, 5);
  });

  test('response headers that never arrive are bounded too', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const out = watch(downloadFile('u', path.join(tmpdir(), 'a'), {
      fetchImpl: async (_u, init) => (init.method === 'HEAD' ? head(4) : never()),
    }));
    await flush(); t.mock.timers.tick(STALL); await settle(out);
    assert.match(out.error.message, /timed out/);
  });

  test('a hung HEAD gives up and the GET still runs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const out = watch(downloadFile('u', path.join(tmpdir(), 'a'), {
      fetchImpl: async (_u, init) => (init.method === 'HEAD'
        ? never()
        : { ok: true, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }),
    }));
    await flush(); t.mock.timers.tick(DEADLINES.DOWNLOAD_HEAD_MS); await flush(); await settle(out);
    assert.strictEqual(out.value?.bytes, 2, out.error?.message);
  });

  test('a range queued behind busy connections is not called stalled while bytes flow', async (t) => {
    // Chromium allows 6 HTTP/1.1 connections per host; we ask for 8 ranges.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = manualBody();
    let release;
    const queued = new Promise((r) => { release = r; });
    const out = watch(downloadFile('u', path.join(tmpdir(), 'a'), {
      connections: 2, minChunkBytes: 1,
      fetchImpl: async (_u, init) => {
        if (init.method === 'HEAD') return head(8, true);
        if (init.headers.Range === 'bytes=0-3') return { ok: true, body: first };
        await queued;
        return { ok: true, arrayBuffer: async () => new Uint8Array(4).buffer };
      },
    }));
    await first.idle();
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(STALL - 1);
      first.push(Buffer.from([i])); await first.idle();
    }
    first.end(); release(); await settle(out);
    assert.strictEqual(out.value?.bytes, 8, out.error?.message);
  });

  test('received chunks are not retained while the download runs', async () => {
    require('node:v8').setFlagsFromString('--expose-gc');
    const gc = require('node:vm').runInNewContext('gc');
    const body = manualBody();
    const refs = [];
    const out = watch(downloadFile('u', path.join(tmpdir(), 'a'), {
      fetchImpl: async (_u, init) => (init.method === 'HEAD' ? head(20) : { ok: true, body }),
    }));
    await flush();
    for (let i = 0; i < 20; i++) {
      // In its own scope so the test itself keeps no strong reference.
      (() => { const c = new Uint8Array([i]); refs.push(new WeakRef(c)); body.push(c); })();
      await body.idle();
    }
    // A WeakRef stays strong until the turn that made it ends.
    await flush(); gc(); await flush(); gc();
    const held = refs.filter((r) => r.deref()).length;
    const midDownload = !out.done;
    // Finish first, so a failure here does not leave the stall timer running.
    body.end(); await settle(out);
    assert.strictEqual(midDownload, true, 'measured mid-download');
    assert.ok(held <= 2, `${held} of ${refs.length} chunks still reachable`);
    assert.strictEqual(out.value?.bytes, 20, out.error?.message);
  });

  test('a stall reports DeadlineError even when fetch rejects with its own abort error first', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const out = watch(downloadFile('u', path.join(tmpdir(), 'a'), {
      fetchImpl: async (_u, init) => {
        if (init.method === 'HEAD') return head(4);
        // Like a real fetch: its abort listener is registered before ours.
        return new Promise((_, reject) => init.signal.addEventListener('abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      },
    }));
    await flush(); t.mock.timers.tick(STALL); await settle(out);
    assert.ok(out.error instanceof DeadlineError, out.error?.message);
  });

  test('one failed range aborts its siblings, and they report no more progress', async () => {
    const sibling = manualBody();
    let signal; let progress = 0;
    const dest = path.join(tmpdir(), 'a');
    const out = watch(downloadFile('u', dest, {
      connections: 2, minChunkBytes: 1, onProgress: () => { progress += 1; },
      fetchImpl: async (_u, init) => {
        if (init.method === 'HEAD') return head(8, true);
        if (init.headers.Range === 'bytes=0-3') { signal = init.signal; return { ok: true, body: sibling }; }
        return { ok: false, status: 500 };
      },
    }));
    await settle(out);
    assert.match(out.error.message, /HTTP 500/);
    assert.strictEqual(signal.aborted, true);
    sibling.push(Buffer.alloc(4)); await flush();
    assert.strictEqual(progress, 0);
    assert.strictEqual(fs.existsSync(`${dest}.part`), false);
  });

  test('downloadParts: parallel parts are bounded by the same stall timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const dest = path.join(tmpdir(), 'a');
    const out = watch(downloadParts(['p0', 'p1'], dest, {
      expectedBytes: 4,
      fetchImpl: async (_u, init) => (init.method === 'HEAD' ? head(2) : { ok: true, body: manualBody() }),
    }));
    await flush(); t.mock.timers.tick(STALL); await settle(out);
    assert.match(out.error.message, /timed out/);
    assert.strictEqual(fs.existsSync(`${dest}.part`), false);
  });

  test('downloadParts: an unsizeable earlier part fails BEFORE downloading anything', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let gets = 0;
    const out = watch(downloadParts(['p0', 'p1'], path.join(tmpdir(), 'a'), {
      expectedBytes: 4,
      fetchImpl: async (url, init) => {
        if (init.method === 'HEAD') return url === 'p0' ? never() : head(2);
        gets += 1; return { ok: true, arrayBuffer: async () => new Uint8Array(2).buffer };
      },
    }));
    await flush(); t.mock.timers.tick(DEADLINES.DOWNLOAD_HEAD_MS); await settle(out);
    assert.match(out.error.message, /could not determine the size/);
    assert.ok(out.error instanceof DeadlineError, 'a timed-out HEAD must stay a timeout');
    assert.strictEqual(gets, 0);
  });
});

describe('ensureModel after a stall', () => {
  test('lock is released, a second call starts fresh, nothing complete is deleted', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const dir = tmpdir();
    const manifest = {
      fp16: [{ name: 'done.bin', bytes: 2, key: 'tokenizerUrl' }, { name: 'enc.bin', bytes: 4, key: 'encoderUrl' }],
      fp32: [{ name: 'old.bin', bytes: 3, key: 'encoderUrl' }],
    };
    fs.writeFileSync(path.join(dir, 'done.bin'), 'ok');
    fs.writeFileSync(path.join(dir, 'old.bin'), 'old');
    let stall = true; let gets = 0;
    const opts = {
      dir, manifest, urlFor: (f) => f,
      fetchImpl: async (_u, init) => {
        if (init.method === 'HEAD') return head(4);
        gets += 1;
        return stall ? { ok: true, body: manualBody() }
          : { ok: true, arrayBuffer: async () => new Uint8Array(4).buffer };
      },
    };
    const first = watch(ensureModel('fp16', opts));
    const joined = watch(ensureModel('fp16', opts));
    await flush(); t.mock.timers.tick(STALL); await settle(first); await settle(joined);
    assert.match(first.error.message, /timed out/);
    assert.match(joined.error.message, /timed out/);
    assert.strictEqual(fs.existsSync(path.join(dir, 'done.bin')), true);
    assert.strictEqual(fs.existsSync(path.join(dir, 'old.bin')), true, 'a timeout must never prune');

    stall = false;
    const second = watch(ensureModel('fp16', opts));
    await settle(second);
    assert.strictEqual(second.error, undefined);
    assert.strictEqual(second.done, true);
    assert.strictEqual(gets, 2);
  });
});

describe('downloadStallAbort switched off', () => {
  test('silence past the limit does not fail the download; it finishes when bytes return', async (t) => {
    process.env.MVP_NO_DOWNLOAD_STALL_ABORT = '1';
    t.after(() => { delete process.env.MVP_NO_DOWNLOAD_STALL_ABORT; });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const dest = path.join(tmpdir(), 'off.bin');
    const body = manualBody(); body.push(Buffer.alloc(1024));
    const out = watch(downloadFile('u', dest, {
      fetchImpl: async (_u, init) => (init.method === 'HEAD' ? head(2048) : { ok: true, status: 200, body }),
    }));
    await flush(); t.mock.timers.tick(STALL * 3); await flush();
    assert.strictEqual(out.done, false);
    body.push(Buffer.alloc(1024)); body.end();
    await flush(); await flush();
    assert.strictEqual(out.error, undefined);
    assert.strictEqual(fs.statSync(dest).size, 2048);
  });
});
