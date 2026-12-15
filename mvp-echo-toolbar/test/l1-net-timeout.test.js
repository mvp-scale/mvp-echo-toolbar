/**
 * A timeout from Chromium's network stack (net.fetch) is a timeout like our own:
 * model:ensure must answer `transient`, so the renderer retries the model store
 * instead of fetching the same model again from the hub.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { downloadFile, downloadParts } = require('../app/main/model-downloader');
const { ensureFailure } = require('../app/stt/deadlines');

const head = (n) => ({ ok: true, status: 200, headers: new Map([
  ['content-length', String(n)], ['accept-ranges', 'bytes'],
]) });
const opts = { connections: 2, minChunkBytes: 10, expectedBytes: 100 };
const dest = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'l1-net-')), 'model.onnx');

/** What model:ensure would answer. */
const answer = (run) => run.then(() => assert.fail('resolved'), ensureFailure);

const failing = (message, { onHead = false, midBody = false } = {}) => async (_url, init = {}) => {
  if (init.method === 'HEAD') {
    if (onHead) throw new Error(message);
    return head(50);
  }
  if (!midBody) throw new Error(message);
  return { ok: true, status: 206, body: (async function* b() { yield Buffer.alloc(5); throw new Error(message); }()) };
};

describe('Chromium network timeouts', () => {
  for (const code of ['net::ERR_CONNECTION_TIMED_OUT', 'net::ERR_TIMED_OUT']) {
    test(`${code} on the request is transient, with Chromium's own message`, async () => {
      assert.deepStrictEqual(await answer(downloadFile('u', dest(), { ...opts, fetchImpl: failing(code) })),
        { success: false, error: code, transient: true });
    });
    test(`${code} part-way through a body is transient`, async () => {
      const fetchImpl = failing(code, { midBody: true });
      assert.strictEqual((await answer(downloadFile('u', dest(), { ...opts, fetchImpl }))).transient, true);
    });
    test(`${code} in a split download is transient`, async () => {
      const fetchImpl = failing(code);
      assert.strictEqual((await answer(downloadParts(['a', 'b'], dest(), { ...opts, fetchImpl }))).transient, true);
    });
  }

  test('a part that cannot be sized because HEAD timed out is transient', async () => {
    const fetchImpl = failing('net::ERR_CONNECTION_TIMED_OUT', { onHead: true });
    assert.strictEqual((await answer(downloadParts(['a', 'b'], dest(), { ...opts, fetchImpl }))).transient, true);
  });

  for (const message of ['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_CERT_AUTHORITY_INVALID', 'HTTP 404']) {
    test(`${message} is not a timeout: the hub fallback is unchanged`, async () => {
      const reply = await answer(downloadFile('u', dest(), { ...opts, fetchImpl: failing(message) }));
      assert.deepStrictEqual(reply, { success: false, error: message });
    });
  }
});
