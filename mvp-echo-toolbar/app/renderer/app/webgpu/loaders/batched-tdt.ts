/**
 * Batched greedy TDT decode for recorded windows: the lab's batched_tdt.py ported onto the encoder and
 * joiner sessions a parakeet.js 1.4.4 model already holds (the library is neither forked nor patched).
 * One encoder run for a padded batch; the decode makes one joiner run per step for the items it is given.
 * Frame advance, state update and word building follow parakeet.js's own single decode, and the first
 * batch of every load is compared with it: any difference and this model decodes one window at a time.
 * No dictated text is logged.
 */

export interface TdtInput {
  ort: { Tensor: new (type: any, data: any, dims: number[]) => any };
  joiner: { run(feeds: Record<string, unknown>): Promise<Record<string, any>> };
  /** Encoder output [B, D, T]. */
  data: ArrayLike<number>;
  dims: ReadonlyArray<number>;
  /** Encoder frames to decode per item. */
  lens: number[];
  blankId: number;
  vocab: number;
  maxTokensPerStep: number;
  layers: number;
  hidden: number;
}

export interface TdtItem {
  ids: number[];
  /** Encoder frame each token came from, and the frame it ends at. */
  frames: number[];
  ends: number[];
  confs: number[];
}

const dataOf = async (t: any): Promise<any> => (typeof t.getData === 'function' ? t.getData() : t.data);

export async function batchedTdtDecode(p: TdtInput): Promise<TdtItem[]> {
  const [B, D, T] = p.dims;
  const { blankId, vocab, layers, hidden } = p;
  const items: TdtItem[] = Array.from({ length: B }, () => ({ ids: [], frames: [], ends: [], confs: [] }));
  const t = new Array<number>(B).fill(0);
  const emitted = new Array<number>(B).fill(0);
  const last = new Array<number>(B).fill(blankId);
  const s1 = new Float32Array(layers * B * hidden);
  const s2 = new Float32Array(layers * B * hidden);

  for (;;) {
    const act: number[] = [];
    for (let b = 0; b < B; b++) if (t[b] < p.lens[b]) act.push(b);
    const n = act.length;
    if (!n) return items;

    const enc = new Float32Array(n * D);
    const in1 = new Float32Array(layers * n * hidden);
    const in2 = new Float32Array(layers * n * hidden);
    act.forEach((b, i) => {
      for (let d = 0; d < D; d++) enc[i * D + d] = p.data[b * D * T + d * T + t[b]];
      for (let l = 0; l < layers; l++) {
        const from = (l * B + b) * hidden;
        in1.set(s1.subarray(from, from + hidden), (l * n + i) * hidden);
        in2.set(s2.subarray(from, from + hidden), (l * n + i) * hidden);
      }
    });
    const out = await p.joiner.run({
      encoder_outputs: new p.ort.Tensor('float32', enc, [n, D, 1]),
      targets: new p.ort.Tensor('int32', Int32Array.from(act, (b) => last[b]), [n, 1]),
      target_length: new p.ort.Tensor('int32', new Int32Array(n).fill(1), [n]),
      input_states_1: new p.ort.Tensor('float32', in1, [layers, n, hidden]),
      input_states_2: new p.ort.Tensor('float32', in2, [layers, n, hidden]),
    });
    const logits = await dataOf(out.outputs);
    const n1 = await dataOf(out.output_states_1);
    const n2 = await dataOf(out.output_states_2);
    const width = logits.length / n;

    act.forEach((b, i) => {
      const at = i * width;
      let tok = 0;
      for (let k = 1; k < vocab; k++) if (logits[at + k] > logits[at + tok]) tok = k;
      let step = 0;
      for (let k = 1; k < width - vocab; k++) if (logits[at + vocab + k] > logits[at + vocab + step]) step = k;
      const blank = tok === blankId;
      if (!blank) {
        for (let l = 0; l < layers; l++) {
          const from = (l * n + i) * hidden;
          s1.set(n1.subarray(from, from + hidden), (l * B + b) * hidden);
          s2.set(n2.subarray(from, from + hidden), (l * B + b) * hidden);
        }
        let sum = 0;
        for (let k = 0; k < vocab; k++) sum += Math.exp(logits[at + k] - logits[at + tok]);
        last[b] = tok;
        items[b].ids.push(tok);
        items[b].frames.push(t[b]);
        items[b].ends.push(Math.min(p.lens[b], t[b] + (step > 0 ? step : 1)));
        items[b].confs.push(1 / sum);
        emitted[b]++;
      }
      if (step > 0) { t[b] += step; emitted[b] = 0; }
      else if (blank || emitted[b] >= p.maxTokensPerStep) { t[b] += 1; emitted[b] = 0; }
    });
    for (const x of Object.values(out)) (x as any)?.dispose?.();
  }
}

export interface BatchResult {
  text: string;
  words?: Array<Record<string, unknown>>;
  confidence?: number;
  metrics?: Record<string, number>;
  processingTimeMs?: number;
}

const round = (v: number, places: number) => +v.toFixed(places);

/** Token pieces to words and times, as parakeet.js does it (`▁` starts a word). */
function toResult(raw: any, item: TdtItem, words: boolean): BatchResult {
  const stride = raw.subsampling * raw.windowStride;
  const found: Array<{ text: string; start_time: number; end_time: number; confs: number[] }> = [];
  item.ids.forEach((id, i) => {
    const piece: string = raw.tokenizer.id2token[id];
    if (piece === raw.tokenizer.blankToken) return;
    const starts = piece.startsWith('▁');
    const clean = starts ? piece.slice(1) : piece;
    const open = found[found.length - 1];
    const end = item.ends[i] * stride;
    if (starts || !open) found.push({ text: clean, start_time: item.frames[i] * stride, end_time: end, confs: [item.confs[i]] });
    else { open.text += clean; open.end_time = end; open.confs.push(item.confs[i]); }
  });
  const said = found.filter((w) => w.text).map((w) => ({
    text: w.text,
    start_time: round(w.start_time, 3),
    end_time: round(w.end_time, 3),
    confidence: round(w.confs.reduce((a, b) => a + b, 0) / w.confs.length, 4),
  }));
  return {
    text: raw._normalizer(raw.tokenizer.decode(item.ids)),
    ...(words ? { words: said } : {}),
    ...(said.length ? { confidence: round(said.reduce((a, w) => a + w.confidence, 0) / said.length, 4) } : {}),
  };
}

/** Features of each window (parakeet.js's own preprocessor), padded into one encoder run. */
async function encodeBatch(raw: any, audios: Float32Array[]) {
  const feats: Array<{ features: Float32Array; T: number; melBins: number; validLength?: number }> = [];
  for (const audio of audios) feats.push(await raw.computeFeatures(audio, 16000));
  const B = feats.length;
  const mel = feats[0].melBins;
  const T = Math.max(...feats.map((f) => f.T));
  const signal = new Float32Array(B * mel * T);
  feats.forEach((f, b) => {
    for (let m = 0; m < mel; m++) signal.set(f.features.subarray(m * f.T, (m + 1) * f.T), (b * mel + m) * T);
  });
  const input = new raw.ort.Tensor('float32', signal, [B, mel, T]);
  const length = new raw.ort.Tensor('int64', BigInt64Array.from(feats, (f) => BigInt(f.validLength ?? f.T)), [B]);
  try {
    const out = await raw.encoderSession.run({ audio_signal: input, length });
    const enc = out.outputs ?? Object.values(out)[0];
    const data = await dataOf(enc);
    // What the single decode walks: every output frame its own (unpadded) input would have made.
    const lens = feats.map((f) => Math.min(enc.dims[2], Math.ceil(f.T / raw.subsampling)));
    return { data, dims: enc.dims as number[], lens };
  } finally {
    input.dispose?.();
    length.dispose?.();
  }
}

/**
 * One encoder run for all the windows. The decode then goes window by window unless `batchJoiner`: a decoder
 * with int8 (dynamically quantised) weights shares one activation scale across its batch, so what a window says
 * would depend on its neighbours (measured with the int8 decoders: word times move). Only a row whose decoder
 * was shown to be identical batched may set it.
 */
export async function decodeBatched(raw: any, audios: Float32Array[], words: boolean, batchJoiner = false): Promise<BatchResult[]> {
  const t0 = performance.now();
  const { data, dims, lens } = await encodeBatch(raw, audios);
  const decode = (d: ArrayLike<number>, shape: number[], n: number[]) => batchedTdtDecode({
    ort: raw.ort, joiner: raw.joinerSession, data: d, dims: shape, lens: n,
    blankId: raw.blankId, vocab: raw.tokenizer.id2token.length,
    maxTokensPerStep: raw.maxTokensPerStep, layers: raw.predLayers, hidden: raw.predHidden,
  });
  let items: TdtItem[];
  if (batchJoiner) items = await decode(data, dims, lens);
  else {
    const [, D, T] = dims;
    items = [];
    for (let b = 0; b < audios.length; b++) items.push(...await decode(data.subarray(b * D * T, (b + 1) * D * T), [1, D, T], [lens[b]]));
  }
  const ms = Math.round((performance.now() - t0) / audios.length);
  return items.map((item) => ({ ...toResult(raw, item, words), processingTimeMs: ms }));
}

const said = (r: BatchResult, words: boolean) => JSON.stringify([
  r.text,
  words ? (r.words ?? []).map((w: any) => [w.text, w.start_time, w.end_time]) : null,
]);

/**
 * The batched port behind its parity guard. `single` is the library's own decode. State lives with the
 * loaded model, so a reload checks again.
 */
export function batchedTranscriber(
  raw: any,
  single: (audio: Float32Array, o: { words: boolean }) => Promise<BatchResult>,
  log: (line: string) => void = (line) => console.log(line),
  batchJoiner = false,
): (audios: Float32Array[], o: { words: boolean }) => Promise<BatchResult[]> {
  let state: 'unchecked' | 'proven' | 'off' = 'unchecked';

  const oneByOne = async (audios: Float32Array[], o: { words: boolean }) => {
    const out: BatchResult[] = [];
    for (const audio of audios) out.push(await single(audio, o));
    return out;
  };

  return async (audios, o) => {
    if (state === 'off' || audios.length < 2) return oneByOne(audios, o);
    let batched: BatchResult[];
    try {
      batched = await decodeBatched(raw, audios, o.words, batchJoiner);
    } catch (e: any) {
      state = 'off';
      log(`[ParakeetWorker] batched decode failed, using batch 1: ${String(e?.message ?? e).slice(0, 200)}`);
      return oneByOne(audios, o);
    }
    if (state === 'proven') return batched;
    const reference = await oneByOne(audios, o);
    const differing = reference.filter((r, i) => said(r, o.words) !== said(batched[i], o.words)).length;
    state = differing ? 'off' : 'proven';
    log(`[ParakeetWorker] batch parity check: ${differing} of ${audios.length} windows differ; ${differing ? 'using batch 1' : 'batching'}`);
    return reference;
  };
}
