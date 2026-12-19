/** Area D — quit aborts downloads (MP-11); progress throttle (MP-10); read buffer (MP-14). */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const downloader = require('../app/main/model-downloader');
const { ensureModel } = require('../app/main/model-store');
const { createModelServer } = require('../app/main/model-server');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'd-dl-'));
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const head = { ok: true, status: 200, headers: new Map([['content-length', '4096']]) };
/** Yields one chunk, then never anything again. */
const hungBody = () => ({
  async *[Symbol.asyncIterator]() { yield Buffer.alloc(1024); await new Promise(() => {}); },
});
const hungFetch = async (_u, init) => (init.method === 'HEAD' ? head : { ok: true, status: 200, body: hungBody() });

describe('MP-11 — abortAllDownloads', () => {
  test('removes every live .part at once, rejects, and leaves completed files alone', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'vocab.txt'), 'done');
    const dest = path.join(dir, 'encoder.onnx');
    const single = downloader.downloadFile('u', dest, { fetchImpl: hungFetch });
    const multiDest = path.join(dir, 'encoder.data');
    const multi = downloader.downloadParts(['a'], multiDest, { fetchImpl: hungFetch });
    const outcomes = Promise.allSettled([single, multi]);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(`${dest}.part`) && fs.existsSync(`${multiDest}.part`));

    downloader.abortAllDownloads('quit');
    // Synchronous: the process may exit before any catch block runs.
    const left = [dest, multiDest].map((d) => `${d}.part`).filter((f) => fs.existsSync(f)).map((f) => {
      try { fs.rmSync(f, { force: true }); return `${path.basename(f)}: second remove ok, exists=${fs.existsSync(f)}`; }
      catch (e) { return `${path.basename(f)}: ${e.code}`; }
    });
    assert.deepStrictEqual(left, [], `left behind on ${process.platform} node ${process.version}`);
    const results = await outcomes;
    assert.deepStrictEqual(results.map((r) => r.status), ['rejected', 'rejected']);
    assert.match(results[0].reason.message, /aborted: quit/);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'vocab.txt'), 'utf8'), 'done');
  });

  test('a download still sizing the file never creates a .part afterwards', async () => {
    const dest = path.join(tmp(), 'a.bin');
    let release;
    let gets = 0;
    const p = downloader.downloadFile('u', dest, {
      fetchImpl: (_u, init) => {
        if (init.method === 'HEAD') return new Promise((r) => { release = r; });
        gets++;
        return Promise.resolve({ ok: true, status: 200, body: hungBody() });
      },
    });
    const outcome = p.then(() => 'ok', (e) => e.message);
    await flush();
    downloader.abortAllDownloads('quit');
    release(head);
    assert.match(await Promise.race([outcome, new Promise((r) => setTimeout(() => r('hung'), 500))]), /aborted: quit/);
    assert.strictEqual(gets, 0);
    assert.ok(!fs.existsSync(`${dest}.part`));
  });

  test('a later download is unaffected', async () => {
    downloader.abortAllDownloads('quit');
    const dest = path.join(tmp(), 'b.bin');
    await downloader.downloadFile('u', dest, {
      fetchImpl: async (_u, init) => (init.method === 'HEAD'
        ? head
        : { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4096) }),
    });
    assert.strictEqual(fs.statSync(dest).size, 4096);
  });
});

describe('MP-10 — progress is throttled at the store', () => {
  const manifest = { x: [{ key: 'encoderUrl', name: 'e', bytes: 100_000 }, { key: 'decoderUrl', name: 'd', bytes: 100_000 }] };
  const run = async ({ ticks, now }) => {
    const seen = [];
    await ensureModel('x', {
      dir: tmp(), manifest, urlFor: (n) => n, fetchImpl: () => {}, now,
      onProgress: (p) => seen.push(p),
      download: async (_u, _d, opts) => {
        for (let i = 1; i <= ticks; i++) opts.onProgress({ loaded: Math.round((opts.expectedBytes * i) / ticks) });
      },
    });
    return seen;
  };

  test('thousands of chunks become at most one message per whole percent, ending at 100%', async () => {
    const seen = await run({ ticks: 10_000, now: () => 0 });
    assert.ok(seen.length <= 103, `got ${seen.length}`);
    assert.strictEqual(seen.at(-1).pct, 100);
    assert.strictEqual(seen.at(-1).loaded, 200_000);
  });

  test('the final total is sent even though 100% was already shown', async () => {
    const seen = await run({ ticks: 100_000, now: () => 0 });
    assert.strictEqual(seen.at(-1).loaded, seen.at(-1).total);
  });

  test('a slow link still heartbeats between percents, so it does not look stalled', async () => {
    let clock = 0;
    const seen = await run({ ticks: 1000, now: () => (clock += 600) });
    assert.ok(seen.length > 300 && seen.length < 1300, `got ${seen.length}`);
  });
});

describe('MP-14 — model server read buffer', () => {
  test('files are streamed in 1 MiB reads', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'm.bin'), Buffer.alloc(3 << 20, 7));
    const server = createModelServer({ dir });
    const original = fs.createReadStream;
    let options;
    fs.createReadStream = (file, o) => { options = o; return original(file, o); };
    try {
      await server.start();
      const bytes = await new Promise((resolve, reject) => {
        http.get(server.urlFor('m.bin'), (res) => {
          let n = 0;
          res.on('data', (c) => { n += c.length; });
          res.on('end', () => resolve(n));
        }).on('error', reject);
      });
      assert.strictEqual(bytes, 3 << 20);
      assert.strictEqual(options.highWaterMark, 1 << 20);
    } finally {
      fs.createReadStream = original;
      await server.close();
    }
  });
});
