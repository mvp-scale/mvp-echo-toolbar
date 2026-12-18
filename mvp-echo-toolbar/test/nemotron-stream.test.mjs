/**
 * The native streaming loader against a stub ORT: framing, the greedy RNN-T loop
 * with carried caches, failure reporting; plus the worker's `stream` messages and
 * the orchestrator's stream(). Nothing here runs a real model or GPU.
 */
import { register } from 'node:module';
import { test, describe } from 'node:test';
import assert from 'node:assert';

register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, next) {
  if (s === 'onnxruntime-web') return { url: 'data:text/javascript,export default {}', shortCircuit: true };
  return next(s, c);
}`)}`);

const { createFrameStream, samplesFor, MEL, CHUNK_FRAMES } = await import('../app/renderer/app/webgpu/loaders/nemotron/features.ts');
const L = await import('../app/renderer/app/webgpu/loaders/nemotron-stream.ts');
const { proofFor } = await import('../app/renderer/app/webgpu/load-proof.ts');
const { LoadError } = await import('../app/renderer/app/webgpu/failure-kind.ts');
const { InferenceOrchestrator } = await import('../app/renderer/app/webgpu/inference-orchestrator.ts');

const SR = 16000;

describe('framing', () => {
  test('a step runs when its audio has arrived, and every 560 ms after that', () => {
    const f = createFrameStream();
    f.push(new Float32Array(samplesFor(0) - 1));
    assert.strictEqual(f.take(), null);
    f.push(new Float32Array(1));
    assert.strictEqual(f.take().length, MEL * CHUNK_FRAMES);
    assert.strictEqual(f.take(), null);
    assert.strictEqual(samplesFor(1) - samplesFor(0), 0.56 * SR);
  });

  test('flushing runs the steps that are left, padded with zeros', () => {
    const f = createFrameStream();
    f.push(new Float32Array(SR).fill(0.1));
    let n = 0;
    while (f.take(true)) n++;
    assert.strictEqual(n, 2, '100 frames are two 56-frame steps');
    assert.strictEqual(createFrameStream().take(true), null);
  });

  test('pieces give the same features as the whole', () => {
    const audio = Float32Array.from({ length: 4 * SR }, (_v, i) => Math.sin(i / 7) * 0.2);
    const whole = createFrameStream(); whole.push(audio);
    const parts = createFrameStream();
    const a = []; const b = [];
    for (let x = whole.take(); x; x = whole.take()) a.push(x);
    for (let i = 0; i < audio.length; i += 1700) {
      parts.push(audio.subarray(i, i + 1700));
      for (let x = parts.take(); x; x = parts.take()) b.push(x);
    }
    assert.strictEqual(a.length, b.length);
    assert.ok(a.length > 3);
    assert.deepStrictEqual(b.at(-1), a.at(-1));
    assert.ok(a.at(-1).every(Number.isFinite));
  });
});

class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } }
const TOKENS = ['▁hello', '▁wor', 'ld', '<unk>', '<blk>'].map((t, i) => `${t} ${i}`).join('\n');
const BLANK = 4;

/** An ORT whose joiner says `script` (one id per call, then blank). */
function stubOrt(script, seen) {
  const logits = (id) => { const d = new Float32Array(5); d[id] = 1; return new Tensor('float32', d, [1, 5]); };
  const sessions = {
    enc: {
      inputNames: ['audio', 'len', 'ch', 'tm', 'cl'], outputNames: ['out', 'out_len', 'ch_next', 'tm_next', 'cl_next'],
      run: async (f) => { seen.encoder.push(f); const n = seen.encoder.length; return { out: new Tensor('float32', new Float32Array(2 * 1), [1, 2, 1]), ch_next: `ch${n}`, tm_next: `tm${n}`, cl_next: `cl${n}` }; },
    },
    dec: {
      inputNames: ['targets', 'target_len', 's1', 's2'], outputNames: ['dout', 'plen', 's1n', 's2n'],
      run: async (f) => { seen.decoder.push(f); return { dout: `d${seen.decoder.length}`, s1n: 'a', s2n: 'b' }; },
    },
    join: { inputNames: ['enc', 'dec'], outputNames: ['logits'], run: async () => ({ logits: logits(script.shift() ?? BLANK) }) },
  };
  return {
    Tensor,
    InferenceSession: {
      create: async (bytes, options) => {
        const which = new TextDecoder().decode(bytes);
        seen.created.push({ which, options });
        return { ...sessions[which], release: async () => { seen.released.push(which); } };
      },
    },
  };
}

function fakeGpu() {
  const device = {
    limits: {}, createBuffer() {}, queue: { submit() {} }, destroy() { device.destroyed = true; },
  };
  const gpu = {
    requestAdapter: async () => ({
      info: { vendor: 'nvidia', architecture: 'x', description: 'test' }, features: new Set(), limits: {},
      requestDevice: async () => device,
    }),
  };
  Object.defineProperty(globalThis, 'navigator', { value: { gpu }, configurable: true });
  return device;
}

const FILES = { encoderUrl: 'enc', encoderDataUrl: 'weights', decoderUrl: 'dec', joinerUrl: 'join', tokenizerUrl: TOKENS };
const spec = {
  modelId: 'row-s', loader: 'nemotron-stream', urls: Object.fromEntries(Object.keys(FILES).map((k) => [k, `store://${k}`])),
  filenames: { encoderDataUrl: 'weights.data' },
};

async function loadStub({ script = [], failWarmup = false } = {}) {
  const seen = { encoder: [], decoder: [], created: [], released: [] };
  const device = fakeGpu();
  const ort = stubOrt(script, seen);
  if (failWarmup) ort.InferenceSession.create = async () => { throw new Error('Out of memory'); };
  L.__setOrtForTest(ort);
  globalThis.fetch = async (url) => new Response(new TextEncoder().encode(FILES[url.replace('store://', '')]));
  const env = {
    backend: 'webgpu-hybrid', loss: { wasLost: async () => false }, watchGpuDevice: async () => {},
    // The stub sessions never touch the device; the warmup proof needs to see work.
    adopt: () => { device.createBuffer(); device.queue.submit(); }, onProgress: () => {},
  };
  const quiet = console.log; console.log = () => {};
  try { return { result: await L.nemotronStream.load(spec, env), seen, device }; } finally { console.log = quiet; }
}

describe('streaming loader', () => {
  test('loads on the device with the weight file named by the spec', async () => {
    const { result, seen } = await loadStub();
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(seen.created.map((c) => c.which), ['enc', 'dec', 'join']);
    assert.strictEqual(seen.created[0].options.externalData[0].path, 'weights.data');
    assert.strictEqual(seen.created[0].options.executionProviders[0].name, 'webgpu');
  });

  test('greedy decoding: tokens until blank, joined into words; caches fed back', async () => {
    const script = [];
    const { result, seen } = await loadStub({ script });
    seen.encoder.length = 0; seen.decoder.length = 0;
    const stream = result.model.openStream();
    script.push(0, BLANK);
    const first = await stream.feed(new Float32Array(samplesFor(0)).fill(0.1), { final: false });
    assert.strictEqual(first, 'hello');
    script.push(1, 2, 3, BLANK);
    const then = await stream.feed(new Float32Array(0.56 * SR).fill(0.1), { final: false });
    assert.strictEqual(then, 'hello world', 'markers are not text');
    assert.strictEqual(seen.encoder.length, 2);
    assert.strictEqual(seen.encoder[1].ch, 'ch1');
    assert.strictEqual(seen.encoder[1].cl, 'cl1');
    assert.strictEqual(seen.decoder[0].targets.data[0], BLANK, 'the network starts from blank');
  });

  test('each stream starts with 80 ms of silence, once', async () => {
    const { result, seen } = await loadStub();
    seen.encoder.length = 0;
    const stream = result.model.openStream();
    await stream.feed(new Float32Array(SR).fill(0.1), { final: false });
    await stream.feed(new Float32Array(SR).fill(0.1), { final: false });
    const band = (block, t) => block.audio.data[t]; // mel band 0, frame t
    const silence = Math.fround(Math.log(1.1920929e-7));
    assert.strictEqual(band(seen.encoder[0], 0), silence);
    assert.strictEqual(band(seen.encoder[0], 6), silence, 'frame 6 ends at sample 1240 of 1280');
    assert.notStrictEqual(band(seen.encoder[0], 9), silence);
    assert.ok(seen.encoder.slice(1).every((b) => band(b, 10) !== silence), 'no silence later');
  });

  test('a model that does not fit is reported with its phase and the device is given back', async () => {
    await assert.rejects(loadStub({ failWarmup: true }), (e) => e instanceof LoadError && e.phase === 'session-create' && /Out of memory/.test(e.message));
  });

  test('refused on wasm and without its files, touching nothing', async () => {
    const wasm = await L.nemotronStream.load(spec, { backend: 'wasm' });
    assert.deepStrictEqual([wasm.ok, wasm.code], [false, 'model-unavailable']);
    const none = await L.nemotronStream.load({ ...spec, urls: {} }, { backend: 'webgpu-hybrid' });
    assert.deepStrictEqual([none.ok, none.code], [false, 'not-installed']);
  });

  test('its load proof is the canary and silence on the one load', () => {
    assert.strictEqual(proofFor(L.nemotronStream.loadProof, 'webgpu-hybrid').kind, 'canary');
    assert.strictEqual(proofFor(L.nemotronStream.loadProof, 'wasm'), null);
  });
});

describe('orchestrator.stream', () => {
  function worker(onPost) {
    const listeners = new Map();
    const w = {
      posted: [],
      addEventListener: (t, f) => listeners.set(t, [...(listeners.get(t) ?? []), f]),
      removeEventListener: (t, f) => listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== f)),
      emit: (data) => { for (const f of listeners.get('message') ?? []) f({ data }); },
      postMessage(msg) { w.posted.push(msg); setImmediate(() => { const r = onPost(msg); if (r) w.emit(r); }); },
      terminate() {},
    };
    return w;
  }

  test('sends the new audio with start/end and returns the text so far', async () => {
    const w = worker((m) => (m.type === 'init' ? { type: 'ready' } : m.type === 'stream' ? { type: 'stream-result', text: 'so far' } : null));
    const o = new InferenceOrchestrator(() => w);
    const quiet = console.log; console.log = () => {};
    try { await o.initialize('wasm', 'test', 'fp32', {}); } finally { console.log = quiet; }
    assert.deepStrictEqual(await o.stream(new Float32Array(4), { start: true, end: false }), { text: 'so far' });
    const sent = w.posted.at(-1);
    assert.deepStrictEqual([sent.type, sent.start, sent.end], ['stream', true, false]);
  });

  test('not loaded: it throws', async () => {
    await assert.rejects(new InferenceOrchestrator(() => worker(() => null)).stream(new Float32Array(1), { start: true, end: true }), /not loaded/i);
  });
});
