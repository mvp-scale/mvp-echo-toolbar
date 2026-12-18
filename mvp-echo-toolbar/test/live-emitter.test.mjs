import { test, describe } from 'node:test';
import assert from 'node:assert';
const { createLiveEmitter, policyWords } = await import('../app/renderer/app/live/local-agreement.ts');
const { liveConfigFor } = await import('../app/renderer/app/live/live-config.ts');
const { energyVad, sileroVad, createVad, VAD_FRAME } = await import('../app/renderer/app/live/vad.ts');

const w = (s) => s.split(' ').filter(Boolean);

describe('LocalAgreement emitter', () => {
  test('balanced releases a word only after 4 decodes agree on it, and never takes it back', () => {
    const e = createLiveEmitter('balanced');
    assert.deepStrictEqual(e.partial(w('the cat')), []);
    assert.deepStrictEqual(e.partial(w('the cat sat')), []);
    assert.deepStrictEqual(e.partial(w('The cat sat on')), []);
    assert.deepStrictEqual(e.partial(w('the cat sat on the')), ['the', 'cat']);
    assert.strictEqual(e.text(), 'the cat');
    assert.deepStrictEqual(e.partial(w('a dog ran')), [], 'a contradiction releases nothing');
    assert.strictEqual(e.text(), 'the cat');
    assert.deepStrictEqual(e.commit(w('the cat sat down')), ['sat', 'down'], 'the commit only appends');
    assert.strictEqual(e.text(), 'the cat sat down');
    assert.strictEqual(e.released(), 0, 'a new utterance');
  });

  test('sentence releases nothing before the commit', () => {
    const e = createLiveEmitter('sentence');
    for (let i = 0; i < 9; i++) assert.deepStrictEqual(e.partial(w('list the files')), []);
    assert.deepStrictEqual(e.commit(w('list the files')), ['list', 'the', 'files']);
  });

  test('raw releases at once', () => {
    assert.deepStrictEqual(createLiveEmitter('raw').partial(w('hi there')), ['hi', 'there']);
    assert.deepStrictEqual(policyWords('balanced', [w('a'), w('a'), w('a')]), []);
  });
});

describe('live config', () => {
  test('offline models: the open buffer every 300 ms, 600 ms quiet, caps 12 and 28 s, balanced', () => {
    const c = liveConfigFor('webgpu');
    assert.deepStrictEqual(
      [c.mode, c.emit, c.stepS, c.silenceS, c.softCapS, c.hardCapS],
      ['buffered', 'balanced', 0.3, 0.6, 12, 28],
    );
  });
  test('a terminal gets sentence mode, streaming or not', () => {
    assert.strictEqual(liveConfigFor('local', { emit: 'sentence' }).emit, 'sentence');
    assert.strictEqual(liveConfigFor('webgpu', { streaming: true, emit: 'sentence' }).emit, 'sentence');
  });
  test('a streaming model streams in 560 ms steps and emits its words as they come', () => {
    const c = liveConfigFor('webgpu', { streaming: true });
    assert.deepStrictEqual([c.mode, c.emit, c.stepS], ['stream', 'raw', 0.56]);
  });
  test('a model that cannot be called while recording', () => {
    assert.strictEqual(liveConfigFor('local', { none: true }).mode, 'none');
  });
});

describe('VAD', () => {
  test('the energy gate hears sound, not silence', async () => {
    const v = energyVad();
    assert.strictEqual(await v.probability(new Float32Array(VAD_FRAME)), 0);
    assert.strictEqual(await v.probability(new Float32Array(VAD_FRAME).fill(0.1)), 1);
  });

  test('Silero: 64 samples of context plus the frame, and the state is fed back', async () => {
    const calls = [];
    class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } }
    let n = 0;
    const session = { run: async (feeds) => { calls.push(feeds); n++; return { output: { data: [n / 10] }, stateN: { data: new Float32Array(256).fill(n) } }; } };
    const v = sileroVad({ ort: { Tensor }, session });
    const frame = (x) => new Float32Array(VAD_FRAME).fill(x);
    assert.strictEqual(await v.probability(frame(1)), 0.1);
    assert.strictEqual(await v.probability(frame(2)), 0.2);
    assert.deepStrictEqual(calls[0].input.dims, [1, 576]);
    assert.strictEqual(calls[0].input.data[0], 0, 'first context is zeros');
    assert.strictEqual(calls[1].input.data[0], 1, 'context is the tail of the previous input');
    assert.strictEqual(calls[1].input.data[64], 2);
    assert.deepStrictEqual(calls[1].state.dims, [2, 1, 128]);
    assert.strictEqual(calls[1].state.data[0], 1);
    assert.strictEqual(calls[1].sr.type, 'int64');
  });

  test('when Silero cannot be loaded the energy gate takes over and the log says so', async () => {
    const lines = [];
    const v = createVad(async () => { throw new Error('no wasm'); }, (l) => lines.push(l));
    assert.strictEqual(await v.probability(new Float32Array(VAD_FRAME).fill(0.1)), 1);
    assert.strictEqual(await v.probability(new Float32Array(VAD_FRAME)), 0);
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /Silero VAD unavailable/);
  });

  test('a Silero run failure falls back to the energy gate for the rest of the session, logged once', async () => {
    const lines = []; let runs = 0;
    const runtime = {
      ort: { Tensor: class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } } },
      session: { run: async () => { runs++; throw new Error('wasm aborted'); } },
    };
    const v = createVad(async () => runtime, (l) => lines.push(l));
    assert.strictEqual(await v.probability(new Float32Array(VAD_FRAME)), 0, 'silence is not speech');
    assert.strictEqual(await v.probability(new Float32Array(VAD_FRAME).fill(0.1)), 1);
    assert.strictEqual(runs, 1, 'the broken session is not run again');
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /Silero VAD failed.*wasm aborted.*energy gate/);
  });
});
