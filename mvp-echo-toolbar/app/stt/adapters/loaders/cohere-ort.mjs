/**
 * Cohere Transcribe 2 Nano on ONNX Runtime: one runtime-agnostic port used by BOTH the CPU path
 * (onnxruntime-node, `createCohere`) and the WebGPU loader (`webgpu/loaders/cohere.ts`, onnxruntime-web).
 * The caller injects `ort` (its `Tensor` class) and the two sessions. No transcript text is ever logged.
 *
 * Model: CohereLabs/cohere-transcribe-2.0-nano (Apache-2.0) exported to ONNX by ryusei-46
 * (rev 6166e6d, Apache-2.0): `onnx/encoder_q4.onnx` + `onnx/decoder_q4.onnx` (4-bit MatMulNBits,
 * fp32 activations, no shader-f16 needed) and `tokenizer.json`.
 * Feature front-end and prompt follow the export card: pre-emphasis 0.97, n_fft 512, symmetric Hann 400,
 * hop 160, Slaney 128 mels, log(x + 2^-24), per-bin mean / unbiased-std normalisation. The FFT and
 * normalisation structure follows rjwittams/earshot `features.ts` (Apache-2.0).
 */

export const SAMPLE_RATE = 16000;
const N_FFT = 512; const WIN = 400; const HOP = 160; const N_MELS = 128; const N_BINS = N_FFT / 2 + 1;
const PREEMPH = 0.97; const LOG_GUARD = 2 ** -24; const EPS = 1e-5;
const LAYERS = 4; // decoder layers (cross_k_0..3, past_k_0..3)
const LANGS = ['ar', 'de', 'el', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh'];
export const MAX_SINGLE_PASS_SECONDS = 30; // card: 35 s; capped at 30 (ORT #33755 silent-zero on large tensors)

// ---- Slaney mel filterbank (librosa htk=False, norm='slaney', 0..8000 Hz) ---------------------------------------
const F_SP = 200 / 3; const MIN_LOG_HZ = 1000; const MIN_LOG_MEL = MIN_LOG_HZ / F_SP; const LOGSTEP = Math.log(6.4) / 27;
const hzToMel = (f) => (f >= MIN_LOG_HZ ? MIN_LOG_MEL + Math.log(f / MIN_LOG_HZ) / LOGSTEP : f / F_SP);
const melToHz = (m) => (m >= MIN_LOG_MEL ? MIN_LOG_HZ * Math.exp(LOGSTEP * (m - MIN_LOG_MEL)) : F_SP * m);
let filterCache = null;
/** [128 * 257] row-major. */
export function melFilters() {
  if (filterCache) return filterCache;
  const lo = hzToMel(0); const hi = hzToMel(SAMPLE_RATE / 2);
  const pts = Array.from({ length: N_MELS + 2 }, (_, i) => melToHz(lo + ((hi - lo) * i) / (N_MELS + 1)));
  const out = new Float32Array(N_MELS * N_BINS);
  for (let m = 0; m < N_MELS; m++) {
    const norm = 2 / (pts[m + 2] - pts[m]);
    for (let k = 0; k < N_BINS; k++) {
      const f = (k * SAMPLE_RATE) / N_FFT;
      const w = Math.max(0, Math.min((f - pts[m]) / (pts[m + 1] - pts[m]), (pts[m + 2] - f) / (pts[m + 2] - pts[m + 1])));
      out[m * N_BINS + k] = w * norm;
    }
  }
  filterCache = out; return out;
}

// ---- log-mel ------------------------------------------------------------------------------------------------------
const WIN_OFF = (N_FFT - WIN) / 2;
const hann = new Float64Array(N_FFT);
for (let i = 0; i < WIN; i++) hann[WIN_OFF + i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
const M = N_FFT / 2; const LOG2M = Math.log2(M);
const rev = new Uint16Array(M);
for (let i = 0; i < M; i++) { let r = 0; for (let b = 0; b < LOG2M; b++) r |= ((i >> b) & 1) << (LOG2M - 1 - b); rev[i] = r; }
const cosM = new Float64Array(M / 2); const sinM = new Float64Array(M / 2);
for (let i = 0; i < M / 2; i++) { cosM[i] = Math.cos((2 * Math.PI * i) / M); sinM[i] = -Math.sin((2 * Math.PI * i) / M); }
const cosN = new Float64Array(M + 1); const sinN = new Float64Array(M + 1);
for (let k = 0; k <= M; k++) { cosN[k] = Math.cos((2 * Math.PI * k) / N_FFT); sinN[k] = -Math.sin((2 * Math.PI * k) / N_FFT); }

function fftM(re, im) {
  for (let i = 0; i < M; i++) {
    const j = rev[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let size = 2; size <= M; size <<= 1) {
    const half = size >> 1; const step = M / size;
    for (let start = 0; start < M; start += size) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const c = cosM[t]; const s = sinM[t]; const a = start + k; const b = a + half;
        const tr = re[b] * c - im[b] * s; const ti = re[b] * s + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}

function powerSpectrum(frame, re, im, power) {
  for (let n = 0; n < M; n++) { re[n] = frame[2 * n]; im[n] = frame[2 * n + 1]; }
  fftM(re, im);
  for (let k = 0; k <= M; k++) {
    const a = k % M; const b = (M - k) % M;
    const ar = re[a]; const ai = im[a]; const br = re[b]; const bi = im[b];
    const er = (ar + br) / 2; const ei = (ai - bi) / 2; const or = (ai + bi) / 2; const oi = (br - ar) / 2;
    const c = cosN[k]; const s = sinN[k];
    const xr = er + c * or - s * oi; const xi = ei + c * oi + s * or;
    power[k] = xr * xr + xi * xi;
  }
}

function sparse(filters) {
  const rows = [];
  for (let m = 0; m < N_MELS; m++) {
    const row = filters.subarray(m * N_BINS, (m + 1) * N_BINS);
    let lo = 0; let hi = N_BINS;
    while (lo < N_BINS && row[lo] === 0) lo++;
    while (hi > lo && row[hi - 1] === 0) hi--;
    rows.push({ lo, w: Float64Array.from(row.subarray(lo, hi)) });
  }
  return rows;
}

/** 16 kHz mono Float32 -> { data: Float32Array(frames * 128), frames }. */
export function logMel(audio, filters = melFilters()) {
  const T = audio.length; const frames = Math.floor(T / HOP);
  if (frames < 2) throw new Error('audio too short');
  const mel = sparse(filters);
  const x = new Float32Array(T); x[0] = audio[0];
  for (let i = 1; i < T; i++) x[i] = audio[i] - PREEMPH * audio[i - 1];
  const out = new Float32Array(frames * N_MELS);
  const frame = new Float64Array(N_FFT); const re = new Float64Array(M); const im = new Float64Array(M); const power = new Float64Array(N_BINS);
  for (let f = 0; f < frames; f++) {
    const start = f * HOP - N_FFT / 2 + WIN_OFF;
    for (let k = 0; k < WIN; k++) { const idx = start + k; frame[WIN_OFF + k] = idx >= 0 && idx < T ? x[idx] * hann[WIN_OFF + k] : 0; }
    powerSpectrum(frame, re, im, power);
    const o = f * N_MELS;
    for (let m = 0; m < N_MELS; m++) { const { lo, w } = mel[m]; let s = 0; for (let j = 0; j < w.length; j++) s += w[j] * power[lo + j]; out[o + m] = Math.log(s + LOG_GUARD); }
  }
  const mean = new Float64Array(N_MELS); const sq = new Float64Array(N_MELS);
  for (let f = 0; f < frames; f++) for (let m = 0; m < N_MELS; m++) mean[m] += out[f * N_MELS + m];
  for (let m = 0; m < N_MELS; m++) mean[m] /= frames;
  for (let f = 0; f < frames; f++) for (let m = 0; m < N_MELS; m++) { const d = out[f * N_MELS + m] - mean[m]; sq[m] += d * d; }
  const inv = new Float64Array(N_MELS);
  for (let m = 0; m < N_MELS; m++) inv[m] = 1 / (Math.sqrt(sq[m] / (frames - 1)) + EPS);
  for (let f = 0; f < frames; f++) for (let m = 0; m < N_MELS; m++) out[f * N_MELS + m] = (out[f * N_MELS + m] - mean[m]) * inv[m];
  return { data: out, frames };
}

// ---- tokenizer (HF tokenizer.json, decode only) --------------------------------------------------------------------
export class Tokenizer {
  constructor(json) {
    this.added = new Map((json.added_tokens || []).map((a) => [a.content, a.id]));
    this.special = new Set(this.added.values());
    const v = json.model.vocab;
    const size = Math.max(...Object.values(v), ...this.special) + 1;
    this.vocab = new Array(size);
    for (const [tok, id] of Object.entries(v)) this.vocab[id] = tok;
    this.start = v['▁'];
    if (this.start === undefined) throw new Error('tokenizer has no start token');
  }

  id(token) {
    const i = this.added.get(token);
    if (i === undefined) throw new Error(`unknown token ${token}`);
    return i;
  }

  /** `▁ <|startofcontext|> <|startoftranscript|> <|pnc|> <|verbatim|> <|lang|>` */
  prompt(language = 'en') {
    if (!LANGS.includes(language)) throw new Error(`unsupported language ${language}`);
    return [this.start, this.id('<|startofcontext|>'), this.id('<|startoftranscript|>'), this.id('<|pnc|>'), this.id('<|verbatim|>'), this.id(`<|${language}|>`)];
  }

  get eos() { return this.id('<|endoftext|>'); }

  decode(ids) {
    const bytes = []; const enc = new TextEncoder();
    for (const t of ids) {
      if (this.special.has(t)) continue;
      const piece = this.vocab[t];
      if (piece === undefined) continue;
      const m = /^<0x([0-9A-Fa-f]{2})>$/.exec(piece);
      if (m) bytes.push(parseInt(m[1], 16));
      else for (const b of enc.encode(piece.replaceAll('▁', ' '))) bytes.push(b);
    }
    const text = new TextDecoder().decode(new Uint8Array(bytes));
    return text.startsWith(' ') ? text.slice(1) : text;
  }
}

// ---- decoder loop --------------------------------------------------------------------------------------------------
const names = (p) => Array.from({ length: LAYERS }, (_, i) => `${p}_${i}`);

/** Greedy decode with an explicit KV cache. Returns the generated ids (no prompt, no EOS). */
export async function greedyDecode(ort, decoder, cross, prompt, { maxTokens, eos }) {
  const feedsBase = { ...cross };
  let past = {}; const pk = names('past_k'); const pv = names('past_v');
  for (const n of [...pk, ...pv]) past[n] = new ort.Tensor('float32', new Float32Array(0), [1, 4, 0, 128]);
  let ids = prompt; const out = [];
  for (let step = 0; step < maxTokens; step++) {
    const input = new ort.Tensor('int64', BigInt64Array.from(ids, (v) => BigInt(v)), [1, ids.length]);
    const res = await decoder.run({ ...feedsBase, ...past, input_ids: input });
    const logits = res.logits.data; let best = 0;
    for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
    const next = {};
    names('present_k').forEach((n, i) => { next[pk[i]] = res[n]; });
    names('present_v').forEach((n, i) => { next[pv[i]] = res[n]; });
    if (step > 0) for (const t of Object.values(past)) t.dispose?.();
    res.logits.dispose?.();
    past = next;
    if (best === eos) break;
    out.push(best); ids = [best];
  }
  for (const t of Object.values(past)) t.dispose?.();
  return out;
}

// ---- windows -------------------------------------------------------------------------------------------------------
/** Pieces of at most `maxSec`, each cut at the quietest 100 ms of the last 6 s before the limit. */
export function planWindows(audio, maxSec = MAX_SINGLE_PASS_SECONDS) {
  const max = Math.floor(maxSec * SAMPLE_RATE); const parts = []; let at = 0;
  while (audio.length - at > max) {
    const from = at + max - 6 * SAMPLE_RATE; let best = at + max; let bv = Infinity;
    for (let i = Math.max(at + SAMPLE_RATE, from); i + 1600 <= at + max; i += 800) {
      let e = 0; for (let j = 0; j < 1600; j++) e += audio[i + j] * audio[i + j];
      if (e < bv) { bv = e; best = i + 800; }
    }
    parts.push(audio.subarray(at, best)); at = best;
  }
  parts.push(audio.subarray(at));
  return parts;
}

/** True when no 20 ms block reaches `floor` RMS: the per-bin normalisation turns near-constant input into
 *  featureless frames, and the model then invents words. A digital-silence gate, not a VAD. */
export function isSilent(audio, floor = 0.003) {
  const B = 320;
  for (let i = 0; i + B <= audio.length; i += B) { let e = 0; for (let j = 0; j < B; j++) e += audio[i + j] * audio[i + j]; if (Math.sqrt(e / B) >= floor) return false; }
  return audio.length < B ? true : audio.slice(audio.length - (audio.length % B)).every((v) => Math.abs(v) < floor);
}

function resample(audio, from) {
  if (from === SAMPLE_RATE) return audio;
  const n = Math.floor((audio.length * SAMPLE_RATE) / from); const out = new Float32Array(n); const r = from / SAMPLE_RATE;
  for (let i = 0; i < n; i++) { const p = i * r; const a = Math.floor(p); const f = p - a; out[i] = audio[a] * (1 - f) + (audio[Math.min(a + 1, audio.length - 1)]) * f; }
  return out;
}

export class CohereModel {
  constructor({ ort, encoder, decoder, tokenizer, filters = melFilters(), language = 'en', maxPassSeconds = MAX_SINGLE_PASS_SECONDS }) {
    Object.assign(this, { ort, encoder, decoder, tokenizer, filters, language, maxPassSeconds });
  }

  async transcribePass(wav) {
    const t0 = performance.now();
    const { data, frames } = logMel(wav, this.filters);
    const enc = await this.encoder.run({ input_features: new this.ort.Tensor('float32', data, [1, frames, N_MELS]) });
    const cross = {}; for (const n of [...names('cross_k'), ...names('cross_v')]) cross[n] = enc[n];
    enc.timestamp_logprobs?.dispose?.();
    const t1 = performance.now();
    const maxTokens = Math.min(480, Math.ceil((wav.length / SAMPLE_RATE) * 10) + 24);
    let ids;
    try { ids = await greedyDecode(this.ort, this.decoder, cross, this.tokenizer.prompt(this.language), { maxTokens, eos: this.tokenizer.eos }); } finally { for (const t of Object.values(cross)) t.dispose?.(); }
    return { text: this.tokenizer.decode(ids), tokens: ids.length, metrics: { encodeMs: Math.round(t1 - t0), decodeMs: Math.round(performance.now() - t1), tokens: ids.length } };
  }

  async transcribe(audio, sampleRate = SAMPLE_RATE) {
    const wav = resample(audio, sampleRate);
    if (wav.length < 2 * HOP || isSilent(wav)) return { text: '', metrics: { passes: 0 } };
    let text = ''; const m = { encodeMs: 0, decodeMs: 0, tokens: 0, passes: 0 };
    for (const part of planWindows(wav, this.maxPassSeconds)) {
      if (part.length < 2 * HOP) continue;
      const r = await this.transcribePass(part);
      text += (text && r.text ? ' ' : '') + r.text; m.encodeMs += r.metrics.encodeMs; m.decodeMs += r.metrics.decodeMs; m.tokens += r.tokens; m.passes++;
    }
    return { text, metrics: m };
  }
}

/** CPU path: files read from `dir` (onnx/encoder_q4.onnx, onnx/decoder_q4.onnx, tokenizer.json) with an injected onnxruntime-node. */
export async function createCohere({ ort, dir, threads = 4, language = 'en' }) {
  // computed specifiers: this file is also bundled for the renderer, which never calls createCohere
  const [fsName, pathName] = ['node:fs', 'node:path'];
  const fs = await import(/* @vite-ignore */ fsName);
  const path = await import(/* @vite-ignore */ pathName);
  const opts = { executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: threads };
  const encoder = await ort.InferenceSession.create(path.join(dir, 'onnx', 'encoder_q4.onnx'), opts);
  const decoder = await ort.InferenceSession.create(path.join(dir, 'onnx', 'decoder_q4.onnx'), opts);
  const tokenizer = new Tokenizer(JSON.parse(fs.readFileSync(path.join(dir, 'tokenizer.json'), 'utf8')));
  return new CohereModel({ ort, encoder, decoder, tokenizer, language });
}

/** Same, from bytes: `read(relativePath)` returns a Uint8Array (onnxruntime-web wasm EP, or any ort). */
export async function createCohereWeb({ ort, read, language = 'en', ep = 'wasm' }) {
  const opts = { executionProviders: [ep], graphOptimizationLevel: 'all' };
  const encoder = await ort.InferenceSession.create(read('onnx/encoder_q4.onnx'), opts);
  const decoder = await ort.InferenceSession.create(read('onnx/decoder_q4.onnx'), opts);
  const tokenizer = new Tokenizer(JSON.parse(new TextDecoder().decode(read('tokenizer.json'))));
  return new CohereModel({ ort, encoder, decoder, tokenizer, language });
}
