/**
 * WP3 — CPU loaders (plan §3b): args builders, stubs, and the adapter's use of
 * them. Rows here are fixtures; two checks read the shipped registry to prove
 * the loader table and the real transducer row line up with the code.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub();
silenceLogger();

const { createRegistry } = require('../app/stt/model-registry');
const shipped = require('../app/stt/model-registry');
const { loaders, getLoader } = require('../app/stt/adapters/loaders');
const ctc = require('../app/stt/adapters/loaders/sherpa-nemo-ctc');
const transducer = require('../app/stt/adapters/loaders/sherpa-transducer');
const { makeUnavailableLoader } = require('../app/stt/adapters/loaders/unavailable');
const { LocalModelManager, filesInDir } = require('../app/stt/local-model-manager');
const LocalSidecarAdapter = require('../app/stt/adapters/local-sidecar-adapter');
const { EngineManager } = require('../app/stt/engine-manager');

const f = (name, arg, bytes) => ({ name, ...(arg ? { arg } : {}), bytes, sha256: null });
const ROWS = [
  { id: 'local-fx-a', engine: 'local', loader: 'sherpa-nemo-ctc', status: 'experimental', storeKey: 'fxa', label: 'A',
    defaultVariant: 'int8', variants: { int8: { files: [f('m.onnx', '--nemo-ctc-model', 3), f('t.txt', '--tokens', 2)] } } },
  { id: 'local-fx-b', engine: 'local', loader: 'sherpa-nemo-ctc', status: 'experimental', storeKey: 'fxb', label: 'B',
    defaultVariant: 'int8', variants: { int8: { files: [f('m.onnx', '--nemo-ctc-model', 3), f('t.txt', '--tokens', 2)] } } },
  { id: 'local-fx-td', engine: 'local', loader: 'sherpa-transducer', status: 'experimental', storeKey: 'fxt', label: 'T',
    defaultVariant: 'int8', loaderOptions: { numThreads: 2 },
    variants: { int8: { files: [
      f('enc.onnx', '--encoder', 4), { name: 'enc.onnx.data', sidecarOf: 'enc.onnx', bytes: null },
      f('dec.onnx', '--decoder', null), f('join.onnx', '--joiner', 1), f('voc.txt', '--tokens', 1),
    ] } } },
  { id: 'local-fx-cohere', engine: 'local', loader: 'sherpa-cohere', status: 'unavailable', statusReason: 'Needs a newer sherpa.',
    storeKey: 'fxc', label: 'C', defaultVariant: 'int8', variants: { int8: { files: [] } } },
  // Demoted-later case: status still says experimental but the loader is a stub.
  { id: 'local-fx-cactus', engine: 'local', loader: 'cactus', status: 'experimental', statusReason: null,
    storeKey: 'fxk', label: 'K', defaultVariant: 'int8', variants: { int8: { files: [] } } },
];
const registry = createRegistry({ models: ROWS });

let root;
let binDir;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-loaders-'));
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-loaders-bin-'));
  const put = (key, name, size) => {
    fs.mkdirSync(path.join(root, 'cpu', key), { recursive: true });
    fs.writeFileSync(path.join(root, 'cpu', key, name), Buffer.alloc(size));
  };
  put('fxa', 'm.onnx', 3); put('fxa', 't.txt', 2);
  put('fxb', 'm.onnx', 3); put('fxb', 't.txt', 2);
  put('fxt', 'enc.onnx', 4); put('fxt', 'enc.onnx.data', 7); put('fxt', 'dec.onnx', 9);
  put('fxt', 'join.onnx', 1); put('fxt', 'voc.txt', 1);
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

let n = 0;
/** A "sherpa" that reports its own command line as the transcript, after `delayMs`. */
function fakeSherpa(delayMs = 0) {
  const bin = path.join(binDir, `fake-${n++}`);
  fs.writeFileSync(bin, `#!${process.execPath}\nconst a = process.argv.slice(2);\n`
    + `setTimeout(() => process.stderr.write(JSON.stringify({ text: a.join(' ') }) + '\\n'), ${delayMs});\n`, { mode: 0o755 });
  return bin;
}
function adapterWith(bin, opts = {}) {
  const a = new LocalSidecarAdapter({ registry });
  a.modelManager = new LocalModelManager({ registry, modelsRoot: root });
  a.modelManager.getBinaryPath = () => bin;
  a._saveConfig = () => {};
  a.activeModelId = opts.active || null;
  return a;
}
const posix = { skip: process.platform === 'win32' };

describe('args builders', () => {
  const files = [{ arg: '--nemo-ctc-model', path: '/d/model.int8.onnx' }, { arg: '--tokens', path: '/d/tokens.txt' }];

  test('sherpa-nemo-ctc args are byte-identical to the ones the adapter always built', () => {
    const built = ctc.buildArgs({ files, audioPath: '/a.wav' });
    assert.deepStrictEqual(built, {
      ok: true,
      args: ['--nemo-ctc-model=/d/model.int8.onnx', '--tokens=/d/tokens.txt', '--num-threads=4', '/a.wav'],
    });
  });

  test('flag order does not depend on the order files are listed in', () => {
    const built = ctc.buildArgs({ files: [...files].reverse(), audioPath: '/a.wav' });
    assert.strictEqual(built.args[0], '--nemo-ctc-model=/d/model.int8.onnx');
  });

  test('sherpa-transducer args: encoder, decoder, joiner, tokens, model type, threads, audio', () => {
    const built = transducer.buildArgs({
      files: [
        { arg: '--tokens', path: '/m/v.txt' }, { arg: '--joiner', path: '/m/j.onnx' },
        { arg: '--decoder', path: '/m/d.onnx' }, { arg: '--encoder', path: '/m/e.onnx' },
      ],
      audioPath: '/a.wav',
    });
    assert.deepStrictEqual(built.args, [
      '--encoder=/m/e.onnx', '--decoder=/m/d.onnx', '--joiner=/m/j.onnx', '--tokens=/m/v.txt',
      '--model-type=nemo_transducer', '--num-threads=4', '/a.wav',
    ]);
  });

  test('the shipped transducer row yields a complete command line (sidecar data file is not a flag)', () => {
    const row = shipped.get('local-fluid-speech-pro');
    const built = transducer.buildArgs({ files: filesInDir(row, '/m'), audioPath: '/a.wav' });
    assert.strictEqual(built.ok, true);
    assert.deepStrictEqual(built.args.map((a) => a.split('=')[0]),
      ['--encoder', '--decoder', '--joiner', '--tokens', '--model-type', '--num-threads', '/a.wav']);
  });

  test('a missing required file is a structured refusal that names the flag', () => {
    const built = transducer.buildArgs({ files: [{ arg: '--encoder', path: '/m/e.onnx' }], audioPath: '/a.wav' });
    assert.strictEqual(built.ok, false);
    assert.strictEqual(built.code, 'not-installed');
    assert.match(built.error, /--decoder/);
  });

  test('loader names equal the CPU names in the registry loader table, and stubs carry its reason', () => {
    const cpu = Object.entries(shipped.LOADERS).filter(([, v]) => v.engine === 'local');
    assert.deepStrictEqual(Object.keys(loaders).sort(), cpu.map(([k]) => k).sort());
    for (const [name, meta] of cpu) {
      assert.strictEqual(getLoader(name).runtime, meta.runtime, name);
      if (!meta.runtime) assert.strictEqual(getLoader(name).reason, meta.reason, name);
    }
  });

  test('an unknown loader name is null, not a throw', () => {
    assert.strictEqual(getLoader('nope'), null);
    assert.strictEqual(getLoader('toString'), null);
  });
});

describe('stub loaders', () => {
  for (const name of ['sherpa-cohere', 'cactus']) {
    test(`${name}: unavailable shapes, never spawns, never throws`, async () => {
      const loader = getLoader(name);
      const calls = [];
      const ctx = { row: { id: 'x' }, binaryPath: '/bin', files: [], spawnImpl: (...a) => calls.push(a) };

      const r = await loader.transcribe('/does/not/exist.wav', ctx);
      assert.deepStrictEqual(r, {
        success: false, text: '', error: `unavailable: ${loader.reason}`, code: 'loader-unavailable',
      });
      assert.strictEqual(await loader.isAvailable(ctx), false);
      assert.deepStrictEqual(await loader.getHealth(ctx),
        { gpu: null, model: 'x', status: 'unavailable', reason: loader.reason });
      assert.strictEqual(loader.buildArgs(ctx).ok, false);
      assert.deepStrictEqual(calls, []);
    });
  }

  test("the row's own reason is shown verbatim", async () => {
    const stub = makeUnavailableLoader('z', 'loader reason');
    const r = await stub.transcribe('x.wav', { row: { id: 'r', statusReason: 'Row says so.' } });
    assert.strictEqual(r.error, 'unavailable: Row says so.');
  });

  test('no context at all still answers', async () => {
    const stub = makeUnavailableLoader('z', 'why');
    assert.strictEqual((await stub.transcribe('x.wav')).success, false);
    assert.strictEqual((await stub.getHealth()).model, null);
  });
});

describe('LocalModelManager paths come from the row', () => {
  const mm = new LocalModelManager({ registry, modelsRoot: root });

  test('a downloaded row resolves to <root>/cpu/<storeKey>', () => {
    assert.strictEqual(mm.getModelPath('local-fx-a'), path.join(root, 'cpu', 'fxa'));
  });

  test('a unknown id has no path, and is not downloaded', () => {
    assert.strictEqual(mm.getModelPath('local-nope'), null);
    assert.strictEqual(mm.isModelDownloaded('local-nope'), false);
  });

  test('present at the recorded sizes (null = existence) is downloaded; a short file is not', () => {
    assert.strictEqual(mm.isModelDownloaded('local-fx-a'), true);
    assert.strictEqual(mm.isModelDownloaded('local-fx-td'), true, 'null bytes only need the file to exist');
    fs.writeFileSync(path.join(root, 'cpu', 'fxb', 'm.onnx'), Buffer.alloc(1));
    assert.strictEqual(mm.isModelDownloaded('local-fx-b'), false);
    fs.writeFileSync(path.join(root, 'cpu', 'fxb', 'm.onnx'), Buffer.alloc(3));
  });

  test('a row with no files is never "downloaded"', () => {
    assert.strictEqual(mm.isModelDownloaded('local-fx-cohere'), false);
  });

  test('getModelFiles lists only flagged files, under the row directory', () => {
    assert.deepStrictEqual(mm.getModelFiles('local-fx-td').map((x) => x.arg),
      ['--encoder', '--decoder', '--joiner', '--tokens']);
    assert.ok(mm.getModelFiles('local-fx-td').every((x) => x.path.startsWith(path.join(root, 'cpu', 'fxt'))));
  });

  test('listModels comes from the registry and marks unavailable rows non-selectable', () => {
    const list = mm.listModels();
    assert.deepStrictEqual(list.map((m) => m.id), ROWS.map((r) => r.id));
    const cohere = list.find((m) => m.id === 'local-fx-cohere');
    assert.strictEqual(cohere.selectable, false);
    assert.strictEqual(cohere.statusReason, 'Needs a newer sherpa.');
    assert.strictEqual(list.find((m) => m.id === 'local-fx-a').downloaded, true);
  });

  test('no registry: the single bundled model, as before', () => {
    const bare = new LocalModelManager({ registry: null, modelsRoot: root });
    assert.deepStrictEqual(bare.listModels().map((m) => m.group), ['local']);
    assert.strictEqual(bare.getModelPath('local-fx-a'), null);
  });
});

describe('LocalSidecarAdapter through the loaders', posix, () => {
  test('RC-1: switching the CPU model mid-recording does not change the in-flight model', async () => {
    const a = adapterWith(fakeSherpa(300), { active: 'local-fx-a' });
    // The recording froze model A at record start; the user then picks B.
    const inflight = a.transcribe('/rec.wav', { model: 'local-fx-a' });
    await new Promise((r) => setTimeout(r, 50));
    await a.switchModel('local-fx-b');
    assert.strictEqual(a.activeModelId, 'local-fx-b');

    const result = await inflight;
    assert.strictEqual(result.model, 'local-fx-a');
    assert.ok(result.text.includes(path.join('cpu', 'fxa', 'm.onnx')), result.text);
    assert.ok(!result.text.includes(path.join('cpu', 'fxb')), result.text);
  });

  test('a recording that names its model uses it even when another is active', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-a' });
    const result = await a.transcribe('/rec.wav', { model: 'local-fx-b' });
    assert.strictEqual(result.model, 'local-fx-b');
    assert.ok(result.text.includes(path.join('cpu', 'fxb', 'm.onnx')));
  });

  test('with no model named, the active one runs (callers that do not freeze a plan)', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-b' });
    assert.strictEqual((await a.transcribe('/rec.wav')).model, 'local-fx-b');
  });

  test('CTC command line through the adapter is exactly flags + 4 threads + audio', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-a' });
    const { text } = await a.transcribe('/rec.wav');
    const dir = path.join(root, 'cpu', 'fxa');
    assert.strictEqual(text,
      `--nemo-ctc-model=${path.join(dir, 'm.onnx')} --tokens=${path.join(dir, 't.txt')} --num-threads=4 /rec.wav`);
  });

  test('the transducer loader runs with the row thread count and model type', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-td' });
    const { text } = await a.transcribe('/rec.wav');
    assert.match(text, /^--encoder=.*enc\.onnx --decoder=.*dec\.onnx --joiner=.*join\.onnx --tokens=.*voc\.txt --model-type=nemo_transducer --num-threads=2 \/rec\.wav$/);
  });

  test('a stub loader fails honestly, with its code, even with no binary and no files', async () => {
    const a = adapterWith(null, { active: 'local-fx-cactus' });
    await assert.rejects(a.transcribe('/rec.wav'), (e) => {
      assert.strictEqual(e.code, 'loader-unavailable');
      assert.match(e.message, /^unavailable: Needs the Cactus engine/);
      return true;
    });
  });

  test('an unavailable row is refused with its own reason and code', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-a' });
    await assert.rejects(a.transcribe('/rec.wav', { model: 'local-fx-cohere' }), (e) => {
      assert.strictEqual(e.code, 'model-unavailable');
      assert.strictEqual(e.message, 'unavailable: Needs a newer sherpa.');
      return true;
    });
  });

  test('an id the registry does not know is refused, not run as CTC', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-a' });
    await assert.rejects(a.transcribe('/rec.wav', { model: 'local-nope' }), (e) => e.code === 'model-unavailable');
  });

  test('a row whose files are not installed says so, with code not-installed', async () => {
    fs.rmSync(path.join(root, 'cpu', 'fxb'), { recursive: true, force: true });
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-a' });
    await assert.rejects(a.transcribe('/rec.wav', { model: 'local-fx-b' }), (e) => {
      assert.strictEqual(e.code, 'not-installed');
      return true;
    });
  });

  test('switchModel refuses an unavailable row with its reason and leaves the choice alone', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-a' });
    await assert.rejects(a.switchModel('local-fx-cohere'), /Needs a newer sherpa\./);
    assert.strictEqual(a.activeModelId, 'local-fx-a');
  });

  test('isAvailable is false for a stub-backed or unavailable selection, with the reason', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-cohere' });
    a.modelManager.isModelDownloaded = () => true;
    const r = await a.isAvailable();
    assert.strictEqual(r.available, false);
    assert.match(r.error, /Needs a newer sherpa/);
  });

  test('getHealth reports a stub honestly and listModels says unavailable', async () => {
    const a = adapterWith(fakeSherpa(), { active: 'local-fx-cactus' });
    const h = await a.getHealth();
    assert.strictEqual(h.state, 'unavailable');
    assert.strictEqual(h.extra.loader.status, 'unavailable');
    const states = Object.fromEntries((await a.listModels()).map((m) => [m.id, m.state]));
    assert.strictEqual(states['local-fx-cohere'], 'unavailable');
    assert.strictEqual(states['local-fx-td'], 'available');
  });
});

describe('EngineManager with these rows', () => {
  function manager() {
    const m = new EngineManager({ registry });
    m._needsWavConversion = () => false;
    return m;
  }

  test('engine:switch-model refuses a non-selectable row with its reason, and nothing changes', async () => {
    const m = manager();
    const before = m.state;
    const r = await m.switchModel('local-fx-cohere');
    assert.deepStrictEqual(r, { success: false, error: 'Needs a newer sherpa.', code: 'model-unavailable' });
    assert.strictEqual(m.state, before);
  });

  test('processAudio failures carry the loader code', async () => {
    const m = manager();
    const r = await m.processAudio(new Uint8Array([1, 2, 3]), { model: 'local-fx-cactus' });
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'loader-unavailable');
    assert.match(r.error, /^unavailable: /);
  });

  test('switchAdapter is gone (C5: nothing called it)', () => {
    assert.strictEqual(manager().switchAdapter, undefined);
  });

  test('listModels merges the registry-backed CPU rows', async () => {
    const m = manager();
    const ids = (await m.listModels()).map((x) => x.id);
    for (const r of ROWS) assert.ok(ids.includes(r.id), r.id);
  });
});
