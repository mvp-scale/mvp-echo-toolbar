/**
 * Parallel range downloader — the piece that gets a 1,182 MB encoder onto a
 * machine in under 30 seconds instead of three minutes.
 *
 * HuggingFace throttles per CONNECTION, not per client. Measured against their
 * CDN: 4.9 MB/s on one stream, 50.7 MB/s on eight. Same link, no credentials.
 * So the download is not bandwidth-bound, it is connection-bound, and the fix
 * is range requests in parallel.
 *
 * Everything here is exercised through an injected fetch, so the logic is
 * testable without Electron, without a network, and without moving a gigabyte.
 * The only part that cannot be covered here is Chromium's actual `net.fetch`,
 * which is why that is the injected seam rather than a hard dependency.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { planRanges, downloadFile, downloadParts } = require('../app/main/model-downloader');

/** Serves part N for a URL ending in the part's index. */
function partFetch(parts) {
  return async (url) => {
    const i = Number(/(\d+)$/.exec(url)?.[1] ?? 0);
    const p = parts[i] || parts[0];
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-length', String(p.length)]]),
      arrayBuffer: async () => p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength),
    };
  };
}

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-dl-'));

/**
 * A fake server holding `body`, honouring Range when `ranges` is true.
 * `failRange` makes one specific range fail, to exercise the partial-failure path.
 */
function fakeFetch(body, { ranges = true, failRange = null, onRequest = () => {} } = {}) {
  return async (url, init = {}) => {
    onRequest(init);
    const range = init.headers?.Range || init.headers?.range;

    if (init.method === 'HEAD' || (!range && init.method === undefined && false)) {
      return {
        ok: true,
        status: 200,
        headers: new Map([
          ['content-length', String(body.length)],
          ...(ranges ? [['accept-ranges', 'bytes']] : []),
        ]),
      };
    }

    if (range) {
      if (!ranges) return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(0) };
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      const [start, end] = [Number(m[1]), Number(m[2])];
      if (failRange && start === failRange) throw new Error('chunk failed');
      const slice = body.subarray(start, end + 1);
      return { ok: true, status: 206, arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) };
    }

    return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(0) };
  };
}

/** Like partFetch, but each part honours HEAD and Range — as a real CDN does. */
function rangedPartFetch(parts, { ranges = true } = {}) {
  return async (url, init = {}) => {
    const i = Number(/(\d+)$/.exec(url)?.[1] ?? 0);
    const p = parts[i] || parts[0];
    if (init.method === 'HEAD') {
      return { ok: true, status: 200, headers: new Map([
        ['content-length', String(p.length)],
        ...(ranges ? [['accept-ranges', 'bytes']] : []),
      ]) };
    }
    const range = init.headers?.Range;
    if (range && ranges) {
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      const sl = p.subarray(Number(m[1]), Number(m[2]) + 1);
      return { ok: true, status: 206, arrayBuffer: async () => sl.buffer.slice(sl.byteOffset, sl.byteOffset + sl.byteLength) };
    }
    return { ok: true, status: 200, arrayBuffer: async () => p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength) };
  };
}

/** Deterministic bytes so a mis-assembled file is detectable, not just wrong-sized. */
function makeBody(n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = i % 251;
  return b;
}

describe('planRanges — every byte exactly once', () => {
  test('splits into the requested number of chunks', () => {
    assert.strictEqual(planRanges(1000, 4, 1).length, 4);
  });

  test('covers the whole file with no gaps and no overlap', () => {
    const ranges = planRanges(1000, 7, 1);

    assert.strictEqual(ranges[0].start, 0);
    assert.strictEqual(ranges[ranges.length - 1].end, 999, 'the last byte must be included');
    for (let i = 1; i < ranges.length; i++) {
      assert.strictEqual(ranges[i].start, ranges[i - 1].end + 1,
        `gap or overlap between chunk ${i - 1} and ${i}`);
    }
  });

  test('a file smaller than the connection count does not produce empty chunks', () => {
    // 3 bytes over 8 connections must not yield five zero-length requests; a
    // zero-length range is a malformed request, not a no-op.
    const ranges = planRanges(3, 8, 1);

    assert.ok(ranges.length <= 3, `expected at most 3 chunks, got ${ranges.length}`);
    for (const r of ranges) assert.ok(r.end >= r.start, 'no empty or inverted range');
  });

  test('a single-byte file yields one range', () => {
    assert.deepStrictEqual(planRanges(1, 8, 1), [{ start: 0, end: 0 }]);
  });

  test('one connection is the whole file', () => {
    assert.deepStrictEqual(planRanges(500, 1, 1), [{ start: 0, end: 499 }]);
  });
});

describe('downloadFile — assembles correctly', () => {
  test('parallel chunks reassemble to the exact original bytes', async () => {
    const dir = tmpdir();
    const body = makeBody(100_000);
    const dest = path.join(dir, 'model.onnx');

    await downloadFile('https://example/model', dest, {
      connections: 8,
      minChunkBytes: 1024,
      fetchImpl: fakeFetch(body),
    });

    assert.deepStrictEqual(fs.readFileSync(dest), body,
      'a mis-ordered chunk write corrupts the model silently — byte equality is the only real check');
  });

  test('it actually issues parallel range requests', async () => {
    const dir = tmpdir();
    const body = makeBody(80_000);
    let rangeRequests = 0;

    await downloadFile('https://example/model', path.join(dir, 'm'), {
      connections: 8,
      minChunkBytes: 1024,
      fetchImpl: fakeFetch(body, { onRequest: (init) => { if (init.headers?.Range) rangeRequests++; } }),
    });

    assert.strictEqual(rangeRequests, 8, 'the whole point is N connections, not one');
  });

  test('a server without Range support still produces a correct file', async () => {
    // Not every host honours Range. Assuming it did would silently truncate.
    const dir = tmpdir();
    const body = makeBody(50_000);
    const dest = path.join(dir, 'm');

    await downloadFile('https://example/model', dest, {
      connections: 8,
      minChunkBytes: 1024,
      fetchImpl: fakeFetch(body, { ranges: false }),
    });

    assert.deepStrictEqual(fs.readFileSync(dest), body);
  });

  test('progress is reported and reaches the total', async () => {
    const dir = tmpdir();
    const body = makeBody(60_000);
    let last = 0;

    await downloadFile('https://example/model', path.join(dir, 'm'), {
      connections: 4,
      minChunkBytes: 1024,
      fetchImpl: fakeFetch(body),
      onProgress: ({ loaded }) => { last = Math.max(last, loaded); },
    });

    assert.strictEqual(last, 60_000, 'a progress callback that never reaches 100% is what stalled the old timeout');
  });
});

describe('downloadFile — never leaves a corrupt file behind', () => {
  test('a failed chunk leaves NO file at the destination', async () => {
    const dir = tmpdir();
    const dest = path.join(dir, 'model.onnx');
    const body = makeBody(80_000);

    await assert.rejects(downloadFile('https://example/model', dest, {
      connections: 8,
      minChunkBytes: 1024,
      fetchImpl: fakeFetch(body, { failRange: 10_000 }),
    }));

    assert.strictEqual(fs.existsSync(dest), false,
      'a partial file at the real path is indistinguishable from a good one on the next launch');
  });

  test('it does not leave the .part file behind either', async () => {
    const dir = tmpdir();
    const dest = path.join(dir, 'model.onnx');

    await assert.rejects(downloadFile('https://example/model', dest, {
      connections: 8,
      minChunkBytes: 1024,
      fetchImpl: fakeFetch(makeBody(80_000), { failRange: 10_000 }),
    }));

    assert.deepStrictEqual(fs.readdirSync(dir), [], 'no junk left behind on failure');
  });

  test('a size mismatch is caught rather than written', async () => {
    const dir = tmpdir();
    const dest = path.join(dir, 'model.onnx');
    const body = makeBody(1000);

    // Server advertises 1000 but the single-stream body is short.
    const lyingFetch = async (_url, init = {}) => {
      if (init.method === 'HEAD') {
        return { ok: true, status: 200, headers: new Map([['content-length', '1000']]) };
      }
      const short = body.subarray(0, 400);
      return { ok: true, status: 200, arrayBuffer: async () => short.buffer.slice(short.byteOffset, short.byteOffset + short.byteLength) };
    };

    await assert.rejects(
      downloadFile('https://example/model', dest, { connections: 1, fetchImpl: lyingFetch }),
      /size/i,
    );
    assert.strictEqual(fs.existsSync(dest), false);
  });

  test('an existing complete file is not re-downloaded', async () => {
    const dir = tmpdir();
    const dest = path.join(dir, 'model.onnx');
    const body = makeBody(5000);
    fs.writeFileSync(dest, body);
    let fetched = false;

    await downloadFile('https://example/model', dest, {
      connections: 4,
      minChunkBytes: 1024,
      expectedBytes: 5000,
      fetchImpl: async () => { fetched = true; throw new Error('should not fetch'); },
    });

    assert.strictEqual(fetched, false, 'the whole point is not downloading it again');
  });

  test('an existing file of the WRONG size is replaced, not trusted', async () => {
    const dir = tmpdir();
    const dest = path.join(dir, 'model.onnx');
    fs.writeFileSync(dest, Buffer.alloc(17));
    const body = makeBody(5000);

    await downloadFile('https://example/model', dest, {
      connections: 4,
      minChunkBytes: 1024,
      expectedBytes: 5000,
      fetchImpl: fakeFetch(body),
    });

    assert.deepStrictEqual(fs.readFileSync(dest), body,
      'a truncated leftover must self-heal, or the app is stuck loading a corrupt model forever');
  });
});

/**
 * Multi-part assets.
 *
 * GitHub caps a release asset at 2 GB, and the fp32 encoder's weights sidecar is
 * 2,323 MB. Splitting it is not a workaround for that limit so much as a better
 * shape overall: concurrent part-URLs give the same parallelism as Range
 * requests without depending on the server honouring Range at all, which
 * deletes the fallback path and the "server lied about ranges" failure mode.
 *
 * Reassembly is the risk. A part written at the wrong offset produces a file of
 * exactly the right SIZE and entirely wrong CONTENT, and the only symptom is a
 * model that fails to load after a multi-gigabyte download.
 */
describe('downloadParts — reassembling a split asset', () => {
  test('parts are joined in order, byte-identical to the original', async () => {
    const dir = tmpdir();
    const body = makeBody(90_000);
    const parts = [body.subarray(0, 30_000), body.subarray(30_000, 61_000), body.subarray(61_000)];
    const dest = path.join(dir, 'encoder.onnx');

    await downloadParts(
      parts.map((_, i) => `https://example/part${i}`),
      dest,
      { fetchImpl: partFetch(parts) },
    );

    assert.deepStrictEqual(fs.readFileSync(dest), body,
      'a part at the wrong offset yields the right size and the wrong file');
  });

  test('parts of UNEQUAL size still land at the right offsets', async () => {
    // The naive bug: assume every part is the size of the first one.
    const dir = tmpdir();
    const body = makeBody(50_000);
    const parts = [body.subarray(0, 1_000), body.subarray(1_000, 49_000), body.subarray(49_000)];
    const dest = path.join(dir, 'e.onnx');

    await downloadParts(parts.map((_, i) => `https://example/p${i}`), dest, { fetchImpl: partFetch(parts) });

    assert.deepStrictEqual(fs.readFileSync(dest), body);
  });

  test('all parts are fetched concurrently, not one after another', async () => {
    const dir = tmpdir();
    const body = makeBody(60_000);
    const parts = [body.subarray(0, 20_000), body.subarray(20_000, 40_000), body.subarray(40_000)];
    let inFlight = 0, peak = 0;

    await downloadParts(parts.map((_, i) => `https://example/p${i}`), path.join(dir, 'e'), {
      fetchImpl: async (url, init) => {
        inFlight++; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        return partFetch(parts)(url, init);
      },
    });

    assert.ok(peak > 1, `parts must overlap — peak concurrency was ${peak}`);
  });

  test('one bad part leaves nothing behind', async () => {
    const dir = tmpdir();
    const body = makeBody(60_000);
    const parts = [body.subarray(0, 30_000), body.subarray(30_000)];

    await assert.rejects(downloadParts(
      ['https://example/p0', 'https://example/p1'],
      path.join(dir, 'e.onnx'),
      { fetchImpl: async (url, init) => {
        if (url.endsWith('p1')) throw new Error('part failed');
        return partFetch(parts)(url, init);
      } },
    ));

    assert.deepStrictEqual(fs.readdirSync(dir), [], 'a half-assembled model must not survive');
  });

  test('a single-element part list behaves like a plain download', async () => {
    const dir = tmpdir();
    const body = makeBody(10_000);
    const dest = path.join(dir, 'e');

    await downloadParts(['https://example/only'], dest, { fetchImpl: partFetch([body]) });

    assert.deepStrictEqual(fs.readFileSync(dest), body);
  });
});

/**
 * Parts must ALSO be range-parallel, not one connection each.
 *
 * Measured against the real release: fp16 (one file, 8 ranges) ran at 116 MB/s,
 * while fp32 (two parts, one request each) managed 57 MB/s and took 41.8s —
 * over the 30-second budget purely because two parts meant two connections.
 * The number of parts is a packaging detail imposed by GitHub's 2 GB cap; it
 * must not decide how many connections the download gets.
 */
describe('downloadParts — concurrency comes from ranges, not part count', () => {
  test('two parts still produce many concurrent requests', async () => {
    const dir = tmpdir();
    const body = makeBody(160_000);
    const parts = [body.subarray(0, 80_000), body.subarray(80_000)];
    let requests = 0;

    await downloadParts(['https://example/p0', 'https://example/p1'], path.join(dir, 'e'), {
      connections: 8,
      minChunkBytes: 1024,
      fetchImpl: async (url, init) => { requests++; return rangedPartFetch(parts)(url, init); },
    });

    assert.ok(requests > parts.length + 2,
      `expected many ranged requests across 2 parts, got ${requests}`);
  });

  test('and the file is still byte-identical', async () => {
    const dir = tmpdir();
    const body = makeBody(160_000);
    const parts = [body.subarray(0, 80_000), body.subarray(80_000)];
    const dest = path.join(dir, 'e');

    await downloadParts(['https://example/p0', 'https://example/p1'], dest, {
      connections: 8, minChunkBytes: 1024, fetchImpl: rangedPartFetch(parts),
    });

    assert.deepStrictEqual(fs.readFileSync(dest), body);
  });

  test('a part whose server refuses ranges still lands correctly', async () => {
    const dir = tmpdir();
    const body = makeBody(60_000);
    const parts = [body.subarray(0, 30_000), body.subarray(30_000)];
    const dest = path.join(dir, 'e');

    await downloadParts(['https://example/p0', 'https://example/p1'], dest, {
      connections: 8, minChunkBytes: 1024, fetchImpl: rangedPartFetch(parts, { ranges: false }),
    });

    assert.deepStrictEqual(fs.readFileSync(dest), body);
  });
});

/**
 * Per-call AbortSignal and the post-download sha256 check (model install flow).
 * A cancel is the user's, not the process's: it must stop THIS download, remove
 * its .part, and leave everything else alone.
 */
describe('per-call AbortSignal', () => {
  const sha256 = (b) => require('crypto').createHash('sha256').update(b).digest('hex');

  /** A GET that never answers until its request signal aborts. */
  const hangingFetch = (body, onGet) => async (url, init = {}) => {
    if (init.method === 'HEAD') {
      return { ok: true, status: 200, headers: new Map([['content-length', String(body.length)]]) };
    }
    onGet?.();
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  };

  test('aborting mid-download rejects with the signal reason and removes the .part', async () => {
    const dir = tmpdir();
    const body = makeBody(10_000);
    const dest = path.join(dir, 'f');
    const controller = new AbortController();
    const reason = new Error('user cancelled');

    const p = downloadFile('https://example/f', dest, {
      expectedBytes: body.length, signal: controller.signal,
      fetchImpl: hangingFetch(body, () => controller.abort(reason)),
    });

    await assert.rejects(p, (e) => e === reason);
    assert.strictEqual(fs.existsSync(dest), false);
    assert.strictEqual(fs.existsSync(`${dest}.part`), false);
  });

  test('an already-aborted signal does no work at all', async () => {
    const dir = tmpdir();
    let requests = 0;
    const controller = new AbortController();
    controller.abort(new Error('nope'));

    await assert.rejects(downloadFile('https://example/f', path.join(dir, 'f'), {
      expectedBytes: 5, signal: controller.signal, fetchImpl: async () => { requests++; return { ok: false }; },
    }), /nope/);
    assert.strictEqual(requests, 0);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  test('aborting during the HEAD does not wait out the HEAD deadline', async () => {
    const dir = tmpdir();
    const controller = new AbortController();
    const started = Date.now();
    const p = downloadFile('https://example/f', path.join(dir, 'f'), {
      expectedBytes: 5, signal: controller.signal,
      fetchImpl: () => new Promise(() => {}), // a fetch that ignores its signal
    });
    setTimeout(() => controller.abort(new Error('cancel')), 20);
    await assert.rejects(p, /cancel/);
    assert.ok(Date.now() - started < 2000);
  });

  test('downloadParts honours the same signal', async () => {
    const dir = tmpdir();
    const controller = new AbortController();
    const dest = path.join(dir, 'f');
    const p = downloadParts(['https://example/p0', 'https://example/p1'], dest, {
      expectedBytes: 100, signal: controller.signal,
      fetchImpl: hangingFetch(makeBody(50), () => controller.abort(new Error('stop'))),
    });
    await assert.rejects(p, /stop/);
    assert.strictEqual(fs.existsSync(`${dest}.part`), false);
  });

  test('one download aborted does not abort another with its own signal', async () => {
    const dir = tmpdir();
    const body = makeBody(8_000);
    const a = new AbortController();
    const first = downloadFile('https://example/a', path.join(dir, 'a'), {
      expectedBytes: body.length, signal: a.signal, fetchImpl: hangingFetch(body, () => a.abort(new Error('a'))),
    });
    const second = downloadFile('https://example/b', path.join(dir, 'b'), {
      expectedBytes: body.length, signal: new AbortController().signal, fetchImpl: fakeFetch(body),
    });
    await assert.rejects(first, /a/);
    await second;
    assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'b')), body);
  });

  test('without a signal nothing changes', async () => {
    const dir = tmpdir();
    const body = makeBody(8_000);
    await downloadFile('https://example/f', path.join(dir, 'f'), { expectedBytes: body.length, fetchImpl: fakeFetch(body) });
    assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'f')), body);
  });

  describe('sha256', () => {
    test('a matching hash lets the file land', async () => {
      const dir = tmpdir();
      const body = makeBody(20_000);
      const dest = path.join(dir, 'f');
      await downloadFile('https://example/f', dest, {
        expectedBytes: body.length, sha256: sha256(body).toUpperCase(), fetchImpl: fakeFetch(body),
      });
      assert.deepStrictEqual(fs.readFileSync(dest), body);
    });

    test('a mismatch rejects with SHA_MISMATCH, leaves no file and no .part', async () => {
      const dir = tmpdir();
      const body = makeBody(20_000);
      const dest = path.join(dir, 'f');
      await assert.rejects(downloadFile('https://example/f', dest, {
        expectedBytes: body.length, sha256: sha256(Buffer.from('other')), fetchImpl: fakeFetch(body),
      }), (e) => e.code === 'SHA_MISMATCH' && /sha256 mismatch/.test(e.message));
      assert.strictEqual(fs.existsSync(dest), false);
      assert.strictEqual(fs.existsSync(`${dest}.part`), false);
    });

    test('a mismatch never replaces a file already at the destination', async () => {
      const dir = tmpdir();
      const body = makeBody(20_000);
      const dest = path.join(dir, 'f');
      fs.writeFileSync(dest, Buffer.from('old but present'));
      await assert.rejects(downloadFile('https://example/f', dest, {
        expectedBytes: body.length, sha256: '0'.repeat(64), fetchImpl: fakeFetch(body),
      }), (e) => e.code === 'SHA_MISMATCH');
      assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'old but present');
    });

    test('null or absent sha256 means there is nothing to check', async () => {
      const dir = tmpdir();
      const body = makeBody(20_000);
      await downloadFile('https://example/f', path.join(dir, 'f'), { expectedBytes: body.length, sha256: null, fetchImpl: fakeFetch(body) });
      assert.ok(fs.existsSync(path.join(dir, 'f')));
    });

    test('downloadParts checks the joined file', async () => {
      const dir = tmpdir();
      const body = makeBody(60_000);
      const parts = [body.subarray(0, 30_000), body.subarray(30_000)];
      const dest = path.join(dir, 'e');
      const opts = { connections: 4, minChunkBytes: 1024, expectedBytes: body.length, fetchImpl: rangedPartFetch(parts) };

      await assert.rejects(downloadParts(['https://example/p0', 'https://example/p1'], dest, { ...opts, sha256: '1'.repeat(64) }),
        (e) => e.code === 'SHA_MISMATCH');
      assert.strictEqual(fs.existsSync(dest), false);

      await downloadParts(['https://example/p0', 'https://example/p1'], dest, { ...opts, sha256: sha256(body) });
      assert.deepStrictEqual(fs.readFileSync(dest), body);
    });

    test('a cached file of the right size is not re-hashed or re-fetched', async () => {
      const dir = tmpdir();
      const dest = path.join(dir, 'f');
      fs.writeFileSync(dest, Buffer.alloc(10));
      const res = await downloadFile('https://example/f', dest, {
        expectedBytes: 10, sha256: 'f'.repeat(64), fetchImpl: async () => { throw new Error('network'); },
      });
      assert.strictEqual(res.fromCache, true);
    });
  });
});
