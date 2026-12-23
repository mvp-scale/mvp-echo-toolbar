/**
 * A blocked model host with a reachable hub: connection timeouts that receive
 * nothing must stop reading as transient, or the hub is never tried. And a HEAD
 * that is refused says nothing about the file's size.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { downloadFile, downloadParts, MAX_CONNECT_TIMEOUTS } = require('../app/main/model-downloader');
const { ensureFailure } = require('../app/stt/deadlines');

const N = MAX_CONNECT_TIMEOUTS ?? 2;
// Captured before any test fakes the clock: real disk work happens in between.
const realSetTimeout = setTimeout;
const flush = () => new Promise((r) => realSetTimeout(r, 30));

const head = (n) => ({ ok: true, status: 200, headers: new Map([
  ['content-length', String(n)], ['accept-ranges', 'bytes'],
]) });
const opts = { connections: 2, minChunkBytes: 10, expectedBytes: 100 };
const dest = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'm-conn-')), 'model.onnx');
const TIMEOUT = 'net::ERR_CONNECTION_TIMED_OUT';

/** What model:ensure would answer. */
const answer = (run) => run.then(() => assert.fail('resolved'), ensureFailure);
const transient = async (run) => (await answer(run)).transient === true;

const blocked = async () => { throw new Error(TIMEOUT); };
/** Answers, sends `n` bytes, then times out. */
const midBody = (n) => async (_u, init = {}) => {
  if (init.method === 'HEAD') return head(100);
  return { ok: true, status: 206, body: (async function* b() { if (n) yield Buffer.alloc(n); throw new Error(TIMEOUT); }()) };
};

describe('a model host that never connects', () => {
  test('the limit is small, and inside the three load attempts the app makes', () => {
    assert.ok(MAX_CONNECT_TIMEOUTS >= 2 && MAX_CONNECT_TIMEOUTS <= 3, String(MAX_CONNECT_TIMEOUTS));
  });

  for (const [what, run] of [
    ['one file', (d) => downloadFile('u', d, { ...opts, fetchImpl: blocked })],
    ['split parts', (d) => downloadParts(['a', 'b'], d, { ...opts, fetchImpl: blocked })],
  ]) {
    test(`${what}: stops being transient after consecutive empty timeouts, and stays so`, async () => {
      const d = dest();
      const seen = [];
      for (let i = 0; i < N + 2; i++) seen.push(await transient(run(d)));
      assert.deepStrictEqual(seen, seen.map((_, i) => i < N - 1));
    });
  }

  test('our own silence timer counts the same as Chromium\'s timeout', async (t) => {
    const { DEADLINES } = require('../app/stt/deadlines');
    const saved = { ...DEADLINES };
    Object.assign(DEADLINES, { DOWNLOAD_HEAD_MS: 5 });
    t.after(() => Object.assign(DEADLINES, saved));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const d = dest();
    const seen = [];
    for (let i = 0; i < N; i++) {
      const reply = answer(downloadFile('u', d, { ...opts, fetchImpl: () => new Promise(() => {}) }));
      // Until it has given up: on a slow machine a timer may be set later than any fixed wait.
      let done = false;
      reply.then(() => { done = true; }, () => { done = true; });
      for (let step = 0; !done && step < 100; step++) {
        await flush();
        t.mock.timers.tick(step ? saved.DOWNLOAD_STALL_MS : 5);
      }
      assert.ok(done, 'it never gave up');
      seen.push((await reply).transient === true);
    }
    assert.strictEqual(seen.at(-1), false);
    assert.strictEqual(seen[0], true);
  });

  for (const [what, fetchImpl] of [['after some bytes', midBody(5)], ['after the host answered', midBody(0)]]) {
    test(`a timeout ${what} stays transient however often it repeats`, async () => {
      const d = dest();
      for (let i = 0; i < N + 2; i++) {
        assert.strictEqual(await transient(downloadFile('u', d, { ...opts, fetchImpl })), true, `attempt ${i + 1}`);
      }
    });
  }

  for (const [what, between] of [
    ['a mid-download timeout', (d) => answer(downloadFile('u', d, { ...opts, fetchImpl: midBody(5) }))],
    ['another kind of failure', (d) => answer(downloadFile('u', d, { ...opts, fetchImpl: async () => { throw new Error('net::ERR_FAILED'); } }))],
    ['a success', async (d) => {
      await downloadFile('u', d, { fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(100) }), expectedBytes: 100 });
      fs.rmSync(d);
    }],
  ]) {
    test(`${what} breaks the run`, async () => {
      const d = dest();
      const run = () => transient(downloadFile('u', d, { ...opts, fetchImpl: blocked }));
      for (let i = 0; i < N - 1; i++) assert.strictEqual(await run(), true);
      await between(d);
      assert.strictEqual(await run(), true);
    });
  }

  test('giving up deletes no completed file', async () => {
    const d = dest();
    const neighbour = path.join(path.dirname(d), 'vocab.txt');
    fs.writeFileSync(neighbour, 'done');
    fs.writeFileSync(d, 'old bytes');
    for (let i = 0; i < N + 1; i++) await answer(downloadFile('u', d, { ...opts, fetchImpl: blocked }));
    assert.strictEqual(fs.readFileSync(neighbour, 'utf8'), 'done');
    assert.strictEqual(fs.readFileSync(d, 'utf8'), 'old bytes');
  });
});

describe('a refused HEAD', () => {
  /** HEAD is refused, with headers that describe the error page. */
  const refusingHead = (file, asked) => async (_url, init = {}) => {
    if (init.method === 'HEAD') {
      return { ok: false, status: 405, headers: new Map([['content-length', '19'], ['accept-ranges', 'bytes']]) };
    }
    asked.push(init.headers?.Range ?? null);
    return { ok: true, status: 200, arrayBuffer: async () => file.buffer.slice(0) };
  };

  test('gives no size and no ranges: one plain GET delivers the file', async () => {
    const asked = [];
    const d = dest();
    const res = await downloadFile('u', d, { fetchImpl: refusingHead(new Uint8Array(4096), asked), minChunkBytes: 10 });
    assert.strictEqual(res.bytes, 4096);
    assert.deepStrictEqual(asked, [null]);
  });

  test('an unsized last part is fetched whole, and its error length is not an offset', async () => {
    const asked = [];
    const d = dest();
    const res = await downloadParts(['a'], d, {
      fetchImpl: refusingHead(new Uint8Array(4096), asked), expectedBytes: 4096, minChunkBytes: 10,
    });
    assert.strictEqual(res.bytes, 4096);
    assert.deepStrictEqual(asked, [null]);
  });
});
