/**
 * Batched greedy TDT decode (webgpu/loaders/batched-tdt.ts) against stub sessions: a batch must say
 * exactly what each window says alone, and the parity guard must fall back to batch 1 for good.
 * Real-model parity is scripts/batched-parity-probe.mjs.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';

const { batchedTdtDecode, batchedTranscriber } = await import('../app/renderer/app/webgpu/loaders/batched-tdt.ts');

class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } }
const ort = { Tensor };
const ID2 = ['▁a', '▁b', 'c', '▁d', '<blk>'];
const BLANK = 4;
const V = ID2.length;
const D = 2;

/**
 * A joiner whose answer depends only on the item's own inputs: the frame says which token and how far to step
 * (frame[0] = token, frame[1] = duration), and a frame is emitted once (state[0] remembers the last frame token).
 */
function joiner(calls = []) {
  return {
    async run(f) {
      const n = f.encoder_outputs.dims[0];
      calls.push(n);
      const logits = new Float32Array(n * (V + 3));
      const s1 = new Float32Array(2 * n * 4);
      const s2 = new Float32Array(2 * n * 4);
      for (let b = 0; b < n; b++) {
        const tok = f.encoder_outputs.data[b * D];
        const step = f.encoder_outputs.data[b * D + 1];
        const already = f.input_states_1.data[b * 4] === tok + 1;
        const id = already && step === 0 ? BLANK : tok;
        logits[b * (V + 3) + id] = 10;
        logits[b * (V + 3) + V + step] = 1;
        for (let l = 0; l < 2; l++) s1[(l * n + b) * 4] = tok + 1;
      }
      return {
        outputs: new Tensor('float32', logits, [n, 1, 1, V + 3]),
        output_states_1: new Tensor('float32', s1, [2, n, 4]),
        output_states_2: new Tensor('float32', s2, [2, n, 4]),
      };
    },
  };
}

/** Items as [token, step] per frame, padded into [B, D, T]. */
function batch(items) {
  const T = Math.max(...items.map((i) => i.length));
  const data = new Float32Array(items.length * D * T).fill(9);
  items.forEach((frames, b) => frames.forEach(([tok, step], t) => {
    data[b * D * T + t] = tok;
    data[b * D * T + T + t] = step;
  }));
  return { data, dims: [items.length, D, T], lens: items.map((i) => i.length) };
}

const P = (j, e) => ({ ort, joiner: j, ...e, blankId: BLANK, vocab: V, maxTokensPerStep: 10, layers: 2, hidden: 4 });

const ITEMS = [
  [[0, 0], [1, 2], [0, 0], [2, 0], [4, 0]],
  [[3, 1], [4, 0]],
  [[4, 0], [4, 0], [1, 0], [1, 0], [2, 3], [0, 0], [0, 0], [3, 0]],
];

describe('batched greedy TDT', () => {
  test('a batch says exactly what each window says alone, with one joiner call per step', async () => {
    const calls = [];
    const together = await batchedTdtDecode(P(joiner(calls), batch(ITEMS)));
    const alone = [];
    for (const item of ITEMS) alone.push((await batchedTdtDecode(P(joiner(), batch([item]))))[0]);
    assert.deepStrictEqual(together, alone);
    assert.deepStrictEqual(together[1].ids, [3]);
    assert.ok(together[0].ids.length >= 3);
    assert.strictEqual(calls[0], 3);
    assert.strictEqual(calls.at(-1), 1, 'finished items leave the batch');
  });

  test('a token that neither steps nor blanks stops after maxTokensPerStep', async () => {
    const j = { async run(f) {
      const n = f.encoder_outputs.dims[0];
      const logits = new Float32Array(n * (V + 1)); for (let b = 0; b < n; b++) logits[b * (V + 1)] = 1;
      return { outputs: new Tensor('float32', logits, [n, 1, 1, V + 1]), output_states_1: new Tensor('float32', new Float32Array(2 * n * 4), [2, n, 4]), output_states_2: new Tensor('float32', new Float32Array(2 * n * 4), [2, n, 4]) };
    } };
    const [one] = await batchedTdtDecode({ ...P(j, batch([[[0, 0], [0, 0]]])), maxTokensPerStep: 3 });
    assert.deepStrictEqual(one.frames, [0, 0, 0, 1, 1, 1]);
  });
});

/** A parakeet.js-shaped model: the features ARE the frames (8 mel frames per encoder frame, 2 "mel bins"). */
function rawModel({ singleText, encoderRuns = [] } = {}) {
  const raw = {
    ort, blankId: BLANK, maxTokensPerStep: 10, predLayers: 2, predHidden: 4, subsampling: 8, windowStride: 0.01,
    _normalizer: (s) => s,
    tokenizer: { id2token: ID2, blankToken: '<blk>', decode: (ids) => ids.map((i) => ID2[i].replace('▁', ' ')).join('').trim() },
    joinerSession: joiner(),
    async computeFeatures(audio) {
      const T = audio.length * 8; // one sample is one encoder frame here
      const features = new Float32Array(2 * T);
      audio.forEach((v, t) => { features[t * 8] = v; features[T + t * 8] = 0; });
      return { features, T, melBins: 2, validLength: T };
    },
    encoderSession: {
      async run({ audio_signal: s }) {
        const [B, mel, T] = s.dims;
        encoderRuns.push(B);
        const Te = Math.ceil(T / 8);
        const out = new Float32Array(B * mel * Te);
        for (let b = 0; b < B; b++) for (let m = 0; m < mel; m++) for (let t = 0; t < Te; t++) out[(b * mel + m) * Te + t] = s.data[(b * mel + m) * T + t * 8];
        return { outputs: new Tensor('float32', out, [B, mel, Te]) };
      },
    },
    singles: 0,
  };
  const single = async (audio, _o = {}) => {
    raw.singles++;
    const f = await raw.computeFeatures(audio);
    const e = (await raw.encoderSession.run({ audio_signal: new Tensor('float32', f.features, [1, 2, f.T]) })).outputs;
    encoderRuns.pop();
    const [r] = await batchedTdtDecode(P(raw.joinerSession, { data: e.data, dims: e.dims, lens: [e.dims[2]] }));
    return { text: singleText ?? raw.tokenizer.decode(r.ids), words: [] };
  };
  return { raw, single };
}

const A = [Float32Array.from([0, 1, 2]), Float32Array.from([3]), Float32Array.from([1, 0])];
const quiet = () => {};

describe('parity guard', () => {
  test('the first batch is checked against single decodes; after that batches run alone', async () => {
    const runs = [];
    const { raw, single } = rawModel({ encoderRuns: runs });
    const calls = [];
    raw.joinerSession = joiner(calls);
    const t = batchedTranscriber(raw, single, quiet);
    const first = await t(A, { words: false });
    assert.strictEqual(raw.singles, 3);
    assert.deepStrictEqual(runs, [3]);
    const second = await t(A, { words: false });
    assert.strictEqual(raw.singles, 3, 'proven: no more single decodes');
    assert.deepStrictEqual(second.map((r) => r.text), first.map((r) => r.text));
    assert.strictEqual(second.length, 3);
    assert.ok(calls.length && calls.every((n) => n === 1), 'the decoder stays at batch 1 unless the row says otherwise');
    calls.length = 0;
    await batchedTranscriber(raw, single, quiet, true)(A, { words: false });
    assert.ok(calls.includes(3), 'opted in: one joiner call per step');
  });

  test('a batch that says something else is not used, now or later', async () => {
    const runs = []; const lines = [];
    const { raw, single } = rawModel({ singleText: 'something else', encoderRuns: runs });
    const t = batchedTranscriber(raw, single, (l) => lines.push(l));
    assert.deepStrictEqual((await t(A, { words: false })).map((r) => r.text), ['something else', 'something else', 'something else']);
    await t(A, { words: false });
    assert.deepStrictEqual(runs, [3], 'no second batched run');
    assert.match(lines.join('\n'), /batch 1/);
    assert.doesNotMatch(lines.join('\n'), /something/, 'no dictated text in the log');
  });

  test('a batched run that throws falls back to batch 1', async () => {
    const { raw, single } = rawModel();
    let n = 0;
    const real = raw.encoderSession.run;
    raw.encoderSession.run = async (f) => { if (f.audio_signal.dims[0] > 1) { n++; throw new Error('static batch'); } return real(f); };
    const t = batchedTranscriber(raw, single, quiet);
    assert.strictEqual((await t(A, { words: false })).length, 3);
    await t(A, { words: false });
    assert.strictEqual(n, 1);
    assert.strictEqual(raw.singles, 6);
  });

  test('one window never uses the batched path', async () => {
    const runs = [];
    const { raw, single } = rawModel({ encoderRuns: runs });
    await batchedTranscriber(raw, single, quiet)([A[0]], { words: false });
    assert.deepStrictEqual(runs, []);
    assert.strictEqual(raw.singles, 1);
  });
});
