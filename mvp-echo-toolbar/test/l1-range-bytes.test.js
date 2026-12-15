/**
 * Each request must deliver exactly its own bytes. The final size check cannot
 * see a short range in the middle: later ranges write past it, and the file has
 * the right size with a hole of zeros in it.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { downloadFile, downloadParts } = require('../app/main/model-downloader');

const body = Buffer.alloc(4000);
for (let i = 0; i < body.length; i++) body[i] = 1 + (i % 250);

const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

/**
 * @param files   url -> contents
 * @param deliver (url, wanted bytes, range start or null) -> what actually arrives
 */
function server(files, { ranges = true, stream = false, deliver = (_u, b) => b } = {}) {
  return async (url, init = {}) => {
    const file = files[url];
    if (init.method === 'HEAD') {
      return { ok: true, status: 200, headers: new Map([
        ['content-length', String(file.length)], ...(ranges ? [['accept-ranges', 'bytes']] : []),
      ]) };
    }
    const m = /bytes=(\d+)-(\d+)/.exec(init.headers?.Range ?? '');
    const sent = deliver(url, m ? file.subarray(Number(m[1]), Number(m[2]) + 1) : file, m ? Number(m[1]) : null);
    const res = { ok: true, status: m ? 206 : 200, arrayBuffer: async () => toArrayBuffer(sent) };
    if (stream) {
      res.body = (async function* chunks() {
        for (let i = 0; i < sent.length; i += 300) yield sent.subarray(i, i + 300);
      }());
    }
    return res;
  };
}

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l1-range-'));
  fs.writeFileSync(path.join(dir, 'finished.onnx'), 'complete');
  return { dir, dest: path.join(dir, 'model.onnx') };
}

/** The download failed as a download: nothing new, nothing complete removed. */
async function assertRefused(run) {
  const { dir, dest } = scratch();
  await assert.rejects(run(dest), (error) => {
    assert.match(error.message, /size mismatch/);
    assert.strictEqual(error.phase, undefined, 'not a load failure');
    return true;
  });
  assert.deepStrictEqual(fs.readdirSync(dir), ['finished.onnx']);
  fs.rmSync(dir, { recursive: true, force: true });
}

const opts = { connections: 4, minChunkBytes: 1000, expectedBytes: 4000 };

describe('per-range byte count', () => {
  for (const stream of [false, true]) {
    const how = stream ? 'streamed' : 'whole';

    test(`${how}: a short MIDDLE range is refused although the file would be full size`, () => assertRefused(
      (dest) => downloadFile('u', dest, { ...opts, fetchImpl: server({ u: body }, {
        stream, deliver: (_u, b, start) => (start === 1000 ? b.subarray(0, 400) : b),
      }) })));

    test(`${how}: an over-long range is refused before the excess is written`, () => assertRefused(
      (dest) => downloadFile('u', dest, { ...opts, fetchImpl: server({ u: body }, {
        stream, deliver: (_u, b, start) => (start === 1000 ? body.subarray(1000, 2600) : b),
      }) })));

    test(`${how}: exact ranges still assemble the file`, async () => {
      const { dir, dest } = scratch();
      await downloadFile('u', dest, { ...opts, fetchImpl: server({ u: body }, { stream }) });
      assert.deepStrictEqual(fs.readFileSync(dest), body);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  const parts = { p0: body.subarray(0, 2500), p1: body.subarray(2500) };

  test('parts: a short range inside an earlier part is refused', () => assertRefused(
    (dest) => downloadParts(['p0', 'p1'], dest, { ...opts, fetchImpl: server(parts, {
      deliver: (url, b, start) => (url === 'p0' && start === 0 ? b.subarray(0, 10) : b),
    }) })));

  test('parts without Range support: a short earlier part is refused', () => assertRefused(
    (dest) => downloadParts(['p0', 'p1'], dest, { ...opts, fetchImpl: server(parts, {
      ranges: false, deliver: (url, b) => (url === 'p0' ? b.subarray(0, 2000) : b),
    }) })));

  test('parts without Range support: an over-long part that a later one would cover is refused', () => assertRefused(
    (dest) => downloadParts(['p0', 'p1'], dest, { ...opts, fetchImpl: server(parts, {
      ranges: false, deliver: (url, b) => (url === 'p0' ? body.subarray(0, 3000) : b),
    }) })));
});
