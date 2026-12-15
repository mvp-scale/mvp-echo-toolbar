/**
 * EN-10/MP-19 (no dictated text in the log) and EN-13 (sidecar output), driven
 * through a real child process standing in for sherpa-onnx.
 */
const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub();
silenceLogger();
const logged = [];
require.cache[require.resolve('../app/main/logger.js')].exports.log = (...a) => logged.push(
  a.map((p) => (p instanceof Error ? `${p.message}\n${p.stack}` : String(p))).join(' '),
);
const LocalSidecarAdapter = require('../app/stt/adapters/local-sidecar-adapter');
const { liveChildCount } = require('../app/main/child-registry');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-sherpa-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => { logged.length = 0; });

const SECRET = 'zebra quartz confidential';
const RESULT = JSON.stringify({ lang: '', text: SECRET, timestamps: [] });
let n = 0;

/** An adapter whose "sherpa" is a node script with the given body. */
function adapterRunning(body) {
  const bin = path.join(dir, `fake-${n++}`);
  fs.writeFileSync(bin, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  const a = new LocalSidecarAdapter();
  a.activeModelId = 'local-fast';
  a.modelManager = {
    getBinaryPath: () => bin, isModelDownloaded: () => true, getModelPath: () => dir, listModels: () => [],
  };
  return a;
}
const posix = { skip: process.platform === 'win32' };

describe('EN-10 — dictated text stays out of the log', posix, () => {
  for (const stream of ['stdout', 'stderr']) {
    test(`a successful result on ${stream} is returned but never logged`, async () => {
      const a = adapterRunning(`process.${stream}.write(${JSON.stringify(RESULT + '\n')});`);
      assert.strictEqual((await a.transcribe('x.wav')).text, SECRET);
      assert.ok(logged.length > 0);
      assert.ok(!logged.join('\n').includes('zebra'), logged.join('\n'));
    });
  }

  test('a non-zero exit keeps the diagnostic but drops the result line', async () => {
    const a = adapterRunning(`process.stderr.write('onnxruntime: bad model\\n' + ${JSON.stringify(RESULT)} + '\\n'); process.exitCode = 3;`);
    await assert.rejects(a.transcribe('x.wav'), (e) => {
      assert.match(e.message, /code 3/);
      assert.match(e.message, /bad model/);
      assert.ok(!e.message.includes('zebra'), e.message);
      return true;
    });
    assert.ok(!logged.join('\n').includes('zebra'));
  });
});

describe('EN-10 — the load proof never reads or logs the result text', posix, () => {
  test('probe passes on a result line and the dictated words stay out of the log and the return value', async () => {
    const a = adapterRunning(`process.stderr.write(${JSON.stringify(RESULT + '\n')});`);
    const r = await a.probe('local-fast');
    assert.strictEqual(r.success, true, JSON.stringify(r));
    assert.ok(!JSON.stringify(r).includes('zebra'));
    assert.ok(!logged.join('\n').includes('zebra'), logged.join('\n'));
  });
});

describe('EN-13 — sidecar output', posix, () => {
  test('exit 0 with no result line is an error, not "no speech", and quotes nothing', async () => {
    const a = adapterRunning(`process.stderr.write('RESULT: ' + ${JSON.stringify(SECRET)} + '\\n');`);
    await assert.rejects(a.transcribe('x.wav'), (e) => {
      assert.match(e.message, /unreadable|unparseable/i);
      assert.ok(!e.message.includes('zebra'));
      return true;
    });
  });

  test('a real empty result is still success', async () => {
    const a = adapterRunning(`process.stderr.write('{"text":""}\\n');`);
    assert.strictEqual((await a.transcribe('x.wav')).text, '');
  });

  test('a multi-byte character split across two chunks survives', async () => {
    const a = adapterRunning(`
      const b = Buffer.from('{"text":"caf\\u00e9"}\\n'); const cut = b.indexOf(0xc3) + 1;
      process.stderr.write(b.subarray(0, cut)); setTimeout(() => process.stderr.write(b.subarray(cut)), 80);`);
    assert.strictEqual((await a.transcribe('x.wav')).text, 'café');
  });

  test('a timeout kill says so', async () => {
    const a = adapterRunning('setTimeout(() => {}, 20000);');
    a.timeoutMs = 400;
    const run = a.transcribe('x.wav');
    const outcome = assert.rejects(run, /timed out/);
    // MP-11 contract: registered while running, gone once ended.
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(liveChildCount(), 1);
    await outcome;
    assert.strictEqual(liveChildCount(), 0);
  });
});

describe('MP-11 contract — ffmpeg is registered while it runs', posix, () => {
  test('tracked during the conversion, gone after', async () => {
    const { EngineManager } = require('../app/stt/engine-manager');
    const wav = path.join(dir, 'out.wav');
    const bin = path.join(dir, 'fake-ffmpeg');
    fs.writeFileSync(bin, `#!${process.execPath}\nsetTimeout(() => require('fs').writeFileSync(process.argv.at(-1), 'x'), 300);\n`, { mode: 0o755 });
    const mgr = new EngineManager();
    mgr._getFfmpegPath = () => bin;
    const run = mgr._convertWebmToWav('in.webm', wav);
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(liveChildCount(), 1);
    await run;
    assert.strictEqual(liveChildCount(), 0);
  });
});
