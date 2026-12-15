/** MP-20 (handlers resolve {success:false}) and EN-11 (typed-array audio). */
const { test, describe } = require('node:test');
const assert = require('node:assert');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
const { stub } = installElectronStub();
silenceLogger();
const logged = [];
require.cache[require.resolve('../app/main/logger.js')].exports.log = (...a) => logged.push(a.join(' '));
const handlers = new Map();
stub.ipcMain.handle = (ch, fn) => handlers.set(ch, fn);
const { EngineManager } = require('../app/stt/engine-manager');
const fs = require('fs');

function setup() {
  const mgr = new EngineManager();
  const wrote = [];
  mgr.remoteAdapter.transcribe = async (p) => {
    wrote.push(fs.readFileSync(p));
    return { text: 'ok', processingTime: 1, engine: 'e', language: 'en', model: 'm' };
  };
  handlers.clear();
  mgr.setupIPC({});
  return { mgr, wrote, call: (ch, ...args) => handlers.get(ch)({}, ...args) };
}

const bytes = [1, 2, 3, 250, 5];

describe('EN-11 — processAudio takes typed arrays', () => {
  for (const [label, make] of [
    ['Uint8Array', () => Uint8Array.from(bytes)],
    ['ArrayBuffer', () => Uint8Array.from(bytes).buffer],
    ['legacy number[]', () => bytes.slice()],
  ]) {
    test(`${label}: same bytes on disk, true length logged`, async () => {
      const { wrote, call } = setup();
      logged.length = 0;
      const res = await call('processAudio', make(), { model: 'parakeet-tdt-0.6b-v2-int8' });
      assert.strictEqual(res.success, true);
      assert.deepStrictEqual([...wrote[0]], bytes);
      assert.ok(logged.some((l) => /Processing audio.*\b5\b/.test(l)), logged.join('\n'));
    });
  }
});

describe('MP-20 — bad input resolves {success:false}, never rejects', () => {
  for (const [channel, arg] of [
    ['processAudio', null], ['processAudio', 'text'],
    ['webgpu:store-transcription', null], ['cloud:configure', undefined],
  ]) {
    test(`${channel}(${JSON.stringify(arg)})`, async () => {
      const { call } = setup();
      const res = await call(channel, arg);
      assert.strictEqual(res.success, false);
      assert.strictEqual(typeof res.error, 'string');
    });
  }

  test('cloud:configure does not claim success when the disk write failed', async () => {
    const { mgr, call } = setup();
    mgr.remoteAdapter.configPath = '/nonexistent-dir/x/config.json';
    const res = await call('cloud:configure', { endpointUrl: 'http://h:1', apiKey: '' });
    assert.strictEqual(res.success, false);
  });
});
