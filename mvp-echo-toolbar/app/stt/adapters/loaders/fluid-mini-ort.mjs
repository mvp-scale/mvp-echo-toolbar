/**
 * Fluid Speech Mini (FluidVoice-Labs, CC-BY-4.0; mosiah WebGPU copy, rev 4c63803):
 * one runtime-agnostic port of the reference `transcribe.py`, used by BOTH the CPU path
 * (onnxruntime-node) and the WebGPU loader (`webgpu/loaders/fluid-mini.ts`, onnxruntime-web).
 *
 * Four graphs: frontend (chunked conv subsampling), encoder, LSTM decoder, joint (TDT).
 * Everything here is pure JS over typed arrays; the caller injects `ort` (its `Tensor`
 * class) and the four sessions. No transcript text is ever logged.
 */

const LOG_ZERO_GUARD = Math.fround(2 ** -24);
const NORM_EPS = 1e-5;

/** Number of frames after the conv subsampling (same formula as the reference). */
export function subsampled(frames, cfg) {
  const pad = Math.floor((cfg.subsampling_kernel - 1) / 2) * 2 - cfg.subsampling_kernel;
  for (let i = 0; i < cfg.subsampling_layers; i++) {
    frames = Math.floor((frames + pad) / cfg.subsampling_stride + 1.0);
  }
  return frames;
}

/**
 * Time chunks for the frontend graph: each carries one output frame of context on both
 * sides; `skip` is how many leading output frames to drop.
 */
export function frontendPlan(frames, cfg) {
  const factor = cfg.subsampling_stride ** cfg.subsampling_layers;
  const total = subsampled(frames, cfg);
  const step = cfg.frontend_chunk_frames;
  const plan = [];
  for (let a = 0; a < total; a += step) {
    const b = Math.min(a + step, total);
    plan.push({ a, b, s: a ? factor * (a - 1) : 0, e: Math.min(frames, factor * (b + 1)), skip: a ? 1 : 0 });
  }
  return plan;
}

/** PCM16 mono 16 kHz WAV bytes to Float32 (fixtures and tests only). */
export function readWav16k(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 12; let ch = 1; let rate = 16000; let bits = 16;
  while (p + 8 <= buf.length) {
    const id = String.fromCharCode(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
    const size = dv.getUint32(p + 4, true);
    if (id === 'fmt ') { ch = dv.getUint16(p + 10, true); rate = dv.getUint32(p + 12, true); bits = dv.getUint16(p + 22, true); }
    if (id === 'data') {
      if (bits !== 16 || rate !== 16000) throw new Error('fixture must be 16-bit 16 kHz');
      const n = Math.floor(Math.min(size, buf.length - p - 8) / 2 / ch);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0; for (let c = 0; c < ch; c++) s += dv.getInt16(p + 8 + (i * ch + c) * 2, true) / 32768;
        out[i] = s / ch;
      }
      return out;
    }
    p += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

/** Linear resample to the model rate (only used when the caller is not at 16 kHz). */
export function resampleTo(audio, from, to) {
  if (from === to) return audio;
  const n = Math.floor((audio.length * to) / from);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * from) / to; const i0 = Math.floor(x); const f = x - i0;
    out[i] = audio[i0] * (1 - f) + (audio[Math.min(i0 + 1, audio.length - 1)] * f);
  }
  return out;
}

/** Parse a .npy (v1/v2/v3, little-endian f4/f8, C order) into {shape, data: Float32Array}. */
export function parseNpy(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8[0] !== 0x93 || String.fromCharCode(...u8.subarray(1, 6)) !== 'NUMPY') throw new Error('not an npy file');
  const major = u8[6];
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const hl = major === 1 ? dv.getUint16(8, true) : dv.getUint32(8, true);
  const off = major === 1 ? 10 : 12;
  const header = new TextDecoder().decode(u8.subarray(off, off + hl));
  const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1];
  const shape = (/'shape':\s*\(([^)]*)\)/.exec(header)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  if (/'fortran_order':\s*True/.test(header)) throw new Error('fortran order npy');
  const n = shape.reduce((a, b) => a * b, 1);
  const data = new Float32Array(n);
  const base = off + hl;
  if (descr === '<f4') for (let i = 0; i < n; i++) data[i] = dv.getFloat32(base + i * 4, true);
  else if (descr === '<f8') for (let i = 0; i < n; i++) data[i] = dv.getFloat64(base + i * 8, true);
  else throw new Error(`unsupported npy dtype ${descr}`);
  return { shape, data };
}

// radix-2 real FFT magnitude^2 for n_fft (power of two), float64 like the reference.
function makeFft(n) {
  const cos = new Float64Array(n / 2); const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n); }
  const rev = new Uint32Array(n); const bits = Math.log2(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  return (re, im) => {
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1; const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let k = 0, w = 0; k < half; k++, w += step) {
          const a = i + k; const b = a + half;
          const tr = re[b] * cos[w] - im[b] * sin[w]; const ti = re[b] * sin[w] + im[b] * cos[w];
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  };
}

/**
 * Log-mel features exactly as the reference `log_mel`: pre-emphasis, centred STFT,
 * power, mel (filters is [mels, n_fft/2+1] row-major), log, per-bin normalisation over the
 * valid frames, zero beyond. Returns {data [frames*mels], frames, mels, valid}.
 */
export function logMel(wav, cfg, filters) {
  const { n_fft: nFft, hop_length: hop, win_length: win } = cfg;
  const mels = cfg.num_mel_bins; const bins = nFft / 2 + 1;
  const len = wav.length;
  const x = new Float32Array(len);
  if (len) x[0] = wav[0];
  const pre = Math.fround(cfg.preemphasis || 0);
  for (let i = 1; i < len; i++) x[i] = cfg.preemphasis ? Math.fround(wav[i] - Math.fround(pre * wav[i - 1])) : wav[i];
  const window = new Float64Array(nFft); const left = (nFft - win) >> 1;
  for (let i = 0; i < win; i++) window[left + i] = Math.fround(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1)));
  const frames = 1 + Math.floor(len / hop);
  const fft = makeFft(nFft);
  const re = new Float64Array(nFft); const im = new Float64Array(nFft); const power = new Float32Array(bins);
  const mel = new Float32Array(frames * mels);
  const half = nFft >> 1;
  for (let f = 0; f < frames; f++) {
    const start = f * hop - half; // padded index f*hop + i == x index start + i
    for (let i = 0; i < nFft; i++) { const j = start + i; re[i] = (j >= 0 && j < len ? x[j] : 0) * window[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < bins; k++) power[k] = Math.fround(re[k] * re[k] + im[k] * im[k]);
    for (let m = 0; m < mels; m++) {
      let s = 0; const row = m * bins;
      for (let k = 0; k < bins; k++) s += power[k] * filters[row + k];
      mel[f * mels + m] = Math.log(Math.fround(s) + LOG_ZERO_GUARD);
    }
  }
  const valid = Math.min(Math.floor(len / hop), frames);
  const out = new Float32Array(frames * mels);
  for (let m = 0; m < mels; m++) {
    let sum = 0; for (let f = 0; f < valid; f++) sum += mel[f * mels + m];
    const mean = sum / valid;
    let v = 0; for (let f = 0; f < valid; f++) { const d = mel[f * mels + m] - mean; v += d * d; }
    const sd = Math.sqrt(v / Math.max(valid - 1, 1)) + NORM_EPS;
    for (let f = 0; f < valid; f++) out[f * mels + m] = (mel[f * mels + m] - mean) / sd;
  }
  return { data: out, frames, mels, valid };
}

export class Tokenizer {
  constructor(json, cfg) {
    this.pieces = new Map(Object.entries(json.model.vocab).map(([s, i]) => [i, s]));
    this.skip = new Set([cfg.blank_token_id, cfg.pad_token_id]);
    for (const a of json.added_tokens || []) {
      this.pieces.set(a.id, a.content);
      if (a.special) this.skip.add(a.id);
    }
    this.space = (json.decoder && json.decoder.replacement) || '▁';
  }

  decode(ids) {
    let text = '';
    for (const id of ids) if (!this.skip.has(id)) text += this.pieces.get(id) || '';
    text = text.split(this.space).join(' ');
    return text.startsWith(' ') ? text.slice(1) : text;
  }
}

function argmax(a, from, to) {
  let best = from; let bv = a[from];
  for (let i = from + 1; i < to; i++) if (a[i] > bv) { bv = a[i]; best = i; }
  return best;
}

/**
 * Greedy token-and-duration decoding for one clip. `enc` = {data, frames} (row-major
 * [frames, hidden]); `run.decode(token, state)` -> {out, state}; `run.joint(frame, out)` -> logits.
 */
export async function greedyTdt(enc, validLen, cfg, run) {
  const vocab = cfg.vocab_size; const blank = cfg.blank_token_id; const eos = cfg.eos_token_id;
  const hidden = cfg.encoder_hidden_size;
  let dec = await run.decode(blank, null);
  const budget = cfg.max_symbols_per_step * enc.frames - 1;
  const tokens = [];
  let t = 0;
  for (;;) {
    const i = Math.min(t, enc.frames - 1);
    const logits = await run.joint(enc.data.subarray(i * hidden, (i + 1) * hidden), dec.out);
    const token = argmax(logits, 0, vocab);
    let step = cfg.durations[argmax(logits, vocab, logits.length) - vocab];
    if (token === blank && step === 0) step = 1;
    tokens.push(token);
    t += step;
    if (t >= validLen || tokens.length >= budget || token === eos) return tokens;
    if (token !== blank) dec = await run.decode(token, dec);
  }
}

/** Cut audio longer than the single-pass limit at quiet points into pieces of about 30 s. */
export function splitLong(wav, cfg, target = 30.0, search = 10.0) {
  const rate = cfg.sampling_rate; const hop = Math.floor(rate / 50);
  const n = Math.ceil(wav.length / hop);
  const energy = new Float64Array(n);
  for (let b = 0; b < n; b++) {
    let s = 0; const end = Math.min((b + 1) * hop, wav.length);
    for (let i = b * hop; i < end; i++) s += wav[i] * wav[i];
    energy[b] = Math.sqrt(s / hop);
  }
  const smooth = new Float64Array(n); // np.convolve(energy, ones(10)/10, 'same')
  for (let i = 0; i < n; i++) {
    let s = 0; for (let j = i - 5; j <= i + 4; j++) if (j >= 0 && j < n) s += energy[j];
    smooth[i] = s / 10;
  }
  const pieces = []; let start = 0;
  while (wav.length - start > cfg.max_single_pass_seconds * rate) {
    const lo = Math.floor((start + Math.trunc((target - search / 2) * rate)) / hop);
    const hi = Math.floor((start + Math.trunc((target + search / 2) * rate)) / hop);
    let best = lo; for (let i = lo + 1; i < Math.min(hi, n); i++) if (smooth[i] < smooth[best]) best = i;
    const cut = best * hop;
    pieces.push(wav.subarray(start, cut)); start = cut;
  }
  pieces.push(wav.subarray(start));
  return pieces;
}

/** The loaded model: the four sessions, the config and the host's `ort.Tensor`. */
export class FluidMiniModel {
  /**
   * @param {{ort:{Tensor:any}, cfg:object, filters:Float32Array, tokenizer:Tokenizer,
   *   sessions:{frontend:any, encoder:any, decoder:any, joint:any}}} p
   */
  constructor({ ort, cfg, filters, tokenizer, sessions }) {
    Object.assign(this, { ort, cfg, filters, tokenizer, sessions });
  }

  async encode(feats) {
    const { ort, cfg, sessions } = this;
    const mels = feats.mels; const hid = cfg.encoder_hidden_size;
    const mask = new BigInt64Array(feats.frames); mask.fill(1n, 0, feats.valid);
    const plan = frontendPlan(feats.frames, cfg);
    const total = subsampled(feats.frames, cfg);
    const hidden = new Float32Array(total * hid);
    for (const c of plan) {
      const T = c.e - c.s;
      const y = (await sessions.frontend.run({
        input_features: new ort.Tensor('float32', feats.data.subarray(c.s * mels, c.e * mels), [1, T, mels]),
        attention_mask: new ort.Tensor('int64', mask.subarray(c.s, c.e), [1, T]),
      })).hidden_states;
      hidden.set(y.data.subarray(c.skip * hid, (c.skip + (c.b - c.a)) * hid), c.a * hid);
    }
    const valid = subsampled(feats.valid, cfg);
    const out = (await sessions.encoder.run({
      hidden_states: new ort.Tensor('float32', hidden, [1, total, hid]),
      length: new ort.Tensor('int64', BigInt64Array.from([BigInt(valid)]), [1]),
    })).encoder_out;
    return { enc: { data: out.data, frames: total }, valid };
  }

  async decodeStep(token, prev) {
    const { ort, cfg, sessions } = this;
    const L = cfg.decoder_layers; const H = cfg.decoder_hidden_size;
    const h = prev ? prev.h : new Float32Array(L * H); const c = prev ? prev.c : new Float32Array(L * H);
    const r = await sessions.decoder.run({
      token: new ort.Tensor('int64', BigInt64Array.from([BigInt(token)]), [1, 1]),
      h_in: new ort.Tensor('float32', h, [L, 1, H]), c_in: new ort.Tensor('float32', c, [L, 1, H]),
    });
    return { out: r.decoder_out, h: r.h_out.data, c: r.c_out.data };
  }

  async transcribePass(wav) {
    const t0 = performance.now();
    const feats = logMel(wav, this.cfg, this.filters);
    const t1 = performance.now();
    const { enc, valid } = await this.encode(feats);
    const t2 = performance.now();
    const { ort, sessions } = this;
    const tokens = await greedyTdt(enc, valid, this.cfg, {
      decode: (tok, prev) => this.decodeStep(tok, prev).then((d) => ({ out: d.out, h: d.h, c: d.c })),
      joint: async (frame, dec) => (await sessions.joint.run({
        encoder_frame: new ort.Tensor('float32', frame.slice(), [1, frame.length]),
        decoder_out: dec,
      })).logits.data,
    });
    const t3 = performance.now();
    return { text: this.tokenizer.decode(tokens), tokens, metrics: { melMs: t1 - t0, encoderMs: t2 - t1, decodeMs: t3 - t2 } };
  }

  /** @returns {Promise<{text:string, metrics:object}>} */
  async transcribe(audio, sampleRate = 16000) {
    const rate = this.cfg.sampling_rate;
    const wav = resampleTo(audio, sampleRate, rate);
    if (wav.length < this.cfg.hop_length * 2) return { text: '', metrics: {} };
    const pieces = wav.length <= this.cfg.max_single_pass_seconds * rate ? [wav] : splitLong(wav, this.cfg, this.cfg.split_target_seconds ?? 30.0, this.cfg.split_search_seconds ?? 10.0);
    const texts = []; const metrics = { melMs: 0, encoderMs: 0, decodeMs: 0 };
    for (const p of pieces) {
      const r = await this.transcribePass(p);
      for (const k of Object.keys(metrics)) metrics[k] += r.metrics[k];
      if (r.text.trim()) texts.push(r.text.trim());
    }
    return { text: texts.join(' '), metrics };
  }
}

/** Node (CPU) factory: model directory on disk, `ort` = onnxruntime-node. */
export async function createFluidMini({ ort, dir, threads = 0 }) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const rd = (f) => fs.readFileSync(path.join(dir, f));
  const cfg = JSON.parse(rd('config.json').toString('utf8'));
  const npy = parseNpy(rd('mel_filters.npy'));
  const tokenizer = new Tokenizer(JSON.parse(rd('tokenizer.json').toString('utf8')), cfg);
  const big = { executionProviders: ['cpu'], enableCpuMemArena: false, enableMemPattern: false, ...(threads ? { intraOpNumThreads: threads } : {}) };
  const small = { executionProviders: ['cpu'], enableCpuMemArena: false, enableMemPattern: false, intraOpNumThreads: 1 };
  const mk = (f, o) => ort.InferenceSession.create(path.join(dir, f), o);
  const [encoder, frontend, decoder, joint] = [await mk('encoder.onnx', big), await mk('frontend.onnx', big), await mk('decoder.onnx', small), await mk('joint.onnx', small)];
  return new FluidMiniModel({ ort, cfg, filters: npy.data, tokenizer, sessions: { frontend, encoder, decoder, joint } });
}
