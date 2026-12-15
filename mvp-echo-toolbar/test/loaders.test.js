/**
 * WP3 — WebGPU side on the main process: load-spec builders and honest stubs
 * (plan §3b), the registry-backed model manager, and the bridge adapter's
 * registry guard. Rows are fixtures; two checks read the shipped registry.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub();
silenceLogger();

const shipped = require('../app/stt/model-registry');
const { createRegistry } = shipped;
const { SPEC_LOADERS, buildLoadSpec } = require('../app/stt/adapters/loaders/webgpu-specs');
const { WebGpuModelManager } = require('../app/stt/webgpu-model-manager');
const WebGpuBridgeAdapter = require('../app/stt/adapters/webgpu-bridge-adapter');

const file = (name, key, bytes = 1) => ({ name, key, bytes, sha256: null });
const ROWS = [
  { id: 'webgpu-fx-pk', engine: 'webgpu', loader: 'parakeet-js', status: 'ready', label: 'PK', storeKey: 'pk',
    defaultVariant: 'fp16', loaderOptions: { nMels: 128, filenames: { encoder: 'up-enc.onnx', decoder: 'up-dec.onnx' } },
    variants: {
      fp16: { files: [file('up-enc.onnx', 'encoderUrl'), file('up-dec.onnx', 'decoderUrl'), file('v.txt', 'tokenizerUrl')] },
      fp32: { files: [file('up-enc.onnx', 'encoderUrl'), file('up-enc.onnx.data', 'encoderDataUrl'),
        file('up-dec.onnx', 'decoderUrl'), file('v.txt', 'tokenizerUrl')] },
    } },
  { id: 'webgpu-fx-plain', engine: 'webgpu', loader: 'parakeet-js', status: 'experimental', label: 'PL', storeKey: '',
    defaultVariant: 'fp16', variants: { fp16: { files: [file('e.onnx', 'encoderUrl'), file('d.onnx', 'decoderUrl'), file('t.txt', 'tokenizerUrl')] } } },
  { id: 'webgpu-fx-earshot', engine: 'webgpu', loader: 'earshot', status: 'unavailable', statusReason: 'No decoder here.',
    label: 'ES', storeKey: 'es', defaultVariant: 'q4', variants: { q4: { files: [] } } },
  // status says runnable but the loader is a stub: the second line of defence.
  { id: 'webgpu-fx-whistle', engine: 'webgpu', loader: 'whistle-js', status: 'experimental', statusReason: null,
    label: 'WH', storeKey: 'wh', defaultVariant: 'x', variants: { x: { files: [] } } },
  { id: 'local-fx-other', engine: 'local', loader: 'sherpa-nemo-ctc', status: 'ready', label: 'CPU', storeKey: 'c',
    defaultVariant: 'int8', variants: { int8: { files: [] } } },
];
const registry = createRegistry({ models: ROWS });
const urlFor = (f) => `http://127.0.0.1:1/${f.store || f.name}`;

describe('webgpu load-spec builders', () => {
  test('parakeet-js: urls by key, upstream filenames, loaderOptions without them', () => {
    const mm = new WebGpuModelManager({ registry });
    const r = mm.buildLoadSpec('webgpu-fx-pk', 'fp32', urlFor);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.spec, {
      modelId: 'webgpu-fx-pk', loader: 'parakeet-js', variant: 'fp32',
      urls: {
        encoderUrl: 'http://127.0.0.1:1/pk__up-enc.onnx',
        encoderDataUrl: 'http://127.0.0.1:1/pk__up-enc.onnx.data',
        decoderUrl: 'http://127.0.0.1:1/pk__up-dec.onnx',
        tokenizerUrl: 'http://127.0.0.1:1/pk__v.txt',
      },
      filenames: { encoder: 'up-enc.onnx', decoder: 'up-dec.onnx' },
      loaderOptions: { nMels: 128 },
    });
  });

  test('no variant given: the row default; no declared filenames: derived from the files', () => {
    const mm = new WebGpuModelManager({ registry });
    const r = mm.buildLoadSpec('webgpu-fx-plain', null, urlFor);
    assert.strictEqual(r.spec.variant, 'fp16');
    assert.deepStrictEqual(r.spec.filenames, { encoder: 'e.onnx', decoder: 'd.onnx' });
    assert.strictEqual(r.spec.urls.encoderUrl, 'http://127.0.0.1:1/e.onnx');
  });

  test('a missing file key is a structured not-installed refusal', () => {
    const row = { ...ROWS[1], variants: { fp16: { files: [file('e.onnx', 'encoderUrl')] } } };
    const r = buildLoadSpec(row, 'fp16', row.variants.fp16.files, urlFor);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'not-installed');
  });

  for (const [id, loader] of [['webgpu-fx-earshot', 'earshot'], ['webgpu-fx-whistle', 'whistle-js']]) {
    test(`${loader}: an honest unavailable stub that never asks for a URL`, () => {
      const asked = [];
      const r = new WebGpuModelManager({ registry }).buildLoadSpec(id, null, (x) => asked.push(x));
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'loader-unavailable');
      assert.match(r.error, /^unavailable: /);
      assert.deepStrictEqual(asked, []);
    });
  }

  test("the row's own reason wins over the loader's", () => {
    const r = new WebGpuModelManager({ registry }).buildLoadSpec('webgpu-fx-earshot', null, urlFor);
    assert.strictEqual(r.error, 'unavailable: No decoder here.');
  });

  test('unknown id, wrong engine and unknown loader all refuse without throwing', () => {
    const mm = new WebGpuModelManager({ registry });
    assert.strictEqual(mm.buildLoadSpec('webgpu-nope', null, urlFor).code, 'model-unavailable');
    assert.strictEqual(mm.buildLoadSpec('local-fx-other', null, urlFor).code, 'model-unavailable');
    assert.strictEqual(buildLoadSpec({ id: 'x', loader: 'mystery' }, 'v', [], urlFor).code, 'loader-unavailable');
  });

  test('the spec loader names equal the WebGPU names in the registry loader table', () => {
    const gpu = Object.entries(shipped.LOADERS).filter(([, v]) => v.engine === 'webgpu');
    assert.deepStrictEqual(Object.keys(SPEC_LOADERS).sort(), gpu.map(([k]) => k).sort());
    for (const [name, meta] of gpu) {
      assert.strictEqual(SPEC_LOADERS[name].runtime, meta.runtime, name);
      if (!meta.runtime) assert.strictEqual(SPEC_LOADERS[name].reason, meta.reason, name);
    }
  });

  test('the shipped parakeet rows build specs from real file entries', () => {
    const mm = new WebGpuModelManager({ registry: shipped });
    for (const row of shipped.forEngine('webgpu').filter((r) => r.loader === 'parakeet-js' && r.status !== 'unavailable')) {
      const r = mm.buildLoadSpec(row.id, null, (x) => `u/${x.name}`);
      assert.strictEqual(r.ok, true, `${row.id}: ${r.error}`);
      assert.ok(r.spec.urls.encoderUrl && r.spec.urls.decoderUrl && r.spec.urls.tokenizerUrl, row.id);
    }
  });
});

describe('WebGpuModelManager', () => {
  test('lists the WebGPU rows only, with selectability and reasons', () => {
    const list = new WebGpuModelManager({ registry }).listModels();
    assert.deepStrictEqual(list.map((m) => m.id), ['webgpu-fx-pk', 'webgpu-fx-plain', 'webgpu-fx-earshot', 'webgpu-fx-whistle']);
    const es = list.find((m) => m.id === 'webgpu-fx-earshot');
    assert.strictEqual(es.selectable, false);
    assert.strictEqual(es.statusReason, 'No decoder here.');
  });

  test('readiness belongs to the model the renderer named', () => {
    const mm = new WebGpuModelManager({ registry });
    mm.setReady(true, 'webgpu-fx-pk');
    const by = Object.fromEntries(mm.listModels().map((m) => [m.id, m.downloaded]));
    assert.strictEqual(by['webgpu-fx-pk'], true);
    assert.strictEqual(by['webgpu-fx-plain'], false);
    assert.strictEqual(mm.isModelDownloaded(), true);
    mm.setReady(false);
    assert.strictEqual(mm.isModelDownloaded('webgpu-fx-pk'), false);
  });

  test('a report that names no model keeps the old meaning: ready', () => {
    const mm = new WebGpuModelManager({ registry });
    mm.setReady(true);
    assert.strictEqual(mm.isModelDownloaded(), true);
  });

  test('no registry: the built-in model only', () => {
    const mm = new WebGpuModelManager({ registry: null });
    assert.deepStrictEqual(mm.listModels().map((m) => m.group), ['webgpu']);
    assert.strictEqual(mm.listModels().length, 1);
  });
});

describe('WebGpuBridgeAdapter.switchModel is a registry check', () => {
  const fresh = (opts) => {
    const a = new WebGpuBridgeAdapter(opts);
    a._saveConfig = () => {};
    return a;
  };

  test('any WebGPU row can be selected, not just one literal id', async () => {
    const a = fresh({ registry });
    await a.switchModel('webgpu-fx-pk');
    await a.switchModel('webgpu-fx-plain');
    assert.strictEqual(a.activeModelId, 'webgpu-fx-plain');
  });

  test('an unavailable row is refused with its reason; the choice is unchanged', async () => {
    const a = fresh({ registry });
    await a.switchModel('webgpu-fx-pk');
    await assert.rejects(a.switchModel('webgpu-fx-earshot'), (e) => {
      assert.strictEqual(e.message, 'No decoder here.');
      assert.strictEqual(e.code, 'model-unavailable');
      return true;
    });
    assert.strictEqual(a.activeModelId, 'webgpu-fx-pk');
  });

  test('an unknown id and a CPU row are both refused', async () => {
    const a = fresh({ registry });
    await assert.rejects(a.switchModel('webgpu-nope'), /Unknown WebGPU model/);
    await assert.rejects(a.switchModel('local-fx-other'), /Unknown WebGPU model/);
  });

  test('listModels reports unavailable rows as such', async () => {
    const states = Object.fromEntries((await fresh({ registry }).listModels()).map((m) => [m.id, m.state]));
    assert.strictEqual(states['webgpu-fx-earshot'], 'unavailable');
    assert.strictEqual(states['webgpu-fx-pk'], 'download');
  });

  test('no registry: the built-in model still selects, anything else is refused', async () => {
    const a = fresh({ registry: null });
    const [{ id }] = a.modelManager.listModels();
    await a.switchModel(id);
    await assert.rejects(a.switchModel('webgpu-other'), /Unknown WebGPU model/);
  });

  test('buildLoadSpec is reachable through the adapter', () => {
    assert.strictEqual(fresh({ registry }).buildLoadSpec('webgpu-fx-pk', 'fp16', urlFor).ok, true);
  });
});
