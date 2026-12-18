/**
 * Log-mel features for the cache-aware streaming FastConformer (128 slaney mels,
 * 25 ms periodic Hann, 10 ms hop, pre-emphasis 0.97, NO normalisation), and the
 * framing of a growing audio stream into the encoder's fixed steps. Follows the
 * lab's worker (sherpa-onnx's framing: snip_edges=false, reflect at the start,
 * zeros after the end). Pure.
 */
export const MEL = 128;
/** Feature frames per encoder call, and how far each call advances (560 ms). */
export const CHUNK_FRAMES = 65;
export const SHIFT_FRAMES = 56;

const NFFT = 512;
const WIN = 400;
const HOP = 160;
const PRE = 0.97;
const OFFSET = 120; // frame f covers samples [HOP*f - 120, +400)
const FLOOR = 1.1920929e-7;

const hz2mel = (f: number) => (f < 1000 ? (f * 3) / 200 : 15 + Math.log(f / 1000) / (Math.log(6.4) / 27));
const mel2hz = (m: number) => (m < 15 ? (m * 200) / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (m - 15)));

const window400 = Float32Array.from({ length: WIN }, (_v, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WIN));

const filters: Array<{ start: number; w: Float32Array }> = (() => {
  const points = Array.from({ length: MEL + 2 }, (_v, i) => mel2hz((hz2mel(8000) * i) / (MEL + 1)));
  return Array.from({ length: MEL }, (_v, m) => {
    const [lo, c, hi] = [points[m], points[m + 1], points[m + 2]];
    const w: number[] = [];
    let start = -1;
    for (let k = 0; k <= NFFT / 2; k++) {
      const f = (k * 16000) / NFFT;
      const v = Math.max(0, Math.min((f - lo) / (c - lo), (hi - f) / (hi - c))) * (2 / (hi - lo));
      if (v > 0) { if (start < 0) start = k; w.push(v); } else if (start >= 0) break;
    }
    return { start: Math.max(start, 0), w: Float32Array.from(w) };
  });
})();

const cos = Float32Array.from({ length: NFFT / 2 }, (_v, i) => Math.cos((2 * Math.PI * i) / NFFT));
const sin = Float32Array.from({ length: NFFT / 2 }, (_v, i) => -Math.sin((2 * Math.PI * i) / NFFT));
const reversed = Uint16Array.from({ length: NFFT }, (_v, i) => {
  let r = 0;
  for (let b = 0; 1 << b < NFFT; b++) if (i & (1 << b)) r |= (NFFT >> 1) >> b;
  return r;
});

function fft(re: Float32Array, im: Float32Array): void {
  for (let i = 0; i < NFFT; i++) {
    const j = reversed[i];
    if (j > i) { const a = re[i]; re[i] = re[j]; re[j] = a; const b = im[i]; im[i] = im[j]; im[j] = b; }
  }
  for (let len = 2; len <= NFFT; len <<= 1) {
    const half = len >> 1;
    const step = NFFT / len;
    for (let i = 0; i < NFFT; i += len) {
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const tr = re[b] * cos[k * step] - im[b] * sin[k * step];
        const ti = re[b] * sin[k * step] + im[b] * cos[k * step];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}

/** Samples that must exist before step `k` can run without padding. */
export const samplesFor = (k: number): number => HOP * (SHIFT_FRAMES * k + CHUNK_FRAMES - 1) - OFFSET + WIN;

/** A growing stream: `take` hands out one `[MEL, CHUNK_FRAMES]` block per step, in order. */
export function createFrameStream() {
  let buf = new Float32Array(16000);
  let base = 0; // stream index of buf[0]
  let total = 0;
  let k = 0;

  function push(audio: Float32Array): void {
    const need = total - base + audio.length;
    if (need > buf.length) {
      const next = new Float32Array(Math.max(buf.length * 2, need));
      next.set(buf.subarray(0, total - base));
      buf = next;
    }
    buf.set(audio, total - base);
    total += audio.length;
  }

  const x = (i: number) => buf[i - base];
  const emphasised = (i: number) => (i === 0 ? x(0) * (1 - PRE) : x(i) - PRE * x(i - 1));
  const sample = (i: number) => (i >= total ? 0 : i < 0 ? emphasised(Math.min(-i - 1, total - 1)) : emphasised(i));

  function block(): Float32Array {
    const out = new Float32Array(MEL * CHUNK_FRAMES);
    const re = new Float32Array(NFFT);
    const im = new Float32Array(NFFT);
    const power = new Float32Array(NFFT / 2 + 1);
    for (let t = 0; t < CHUNK_FRAMES; t++) {
      const s = HOP * (SHIFT_FRAMES * k + t) - OFFSET;
      re.fill(0); im.fill(0);
      for (let j = 0; j < WIN; j++) re[j] = sample(s + j) * window400[j];
      fft(re, im);
      for (let b = 0; b <= NFFT / 2; b++) power[b] = re[b] * re[b] + im[b] * im[b];
      for (let m = 0; m < MEL; m++) {
        const f = filters[m];
        let acc = 0;
        for (let q = 0; q < f.w.length; q++) acc += f.w[q] * power[f.start + q];
        out[m * CHUNK_FRAMES + t] = Math.log(Math.max(acc, FLOOR));
      }
    }
    return out;
  }

  /** Drop what no later step reads. */
  function trim(): void {
    const keepFrom = Math.max(0, HOP * SHIFT_FRAMES * k - OFFSET - 1);
    if (keepFrom <= base) return;
    buf.copyWithin(0, keepFrom - base, total - base);
    base = keepFrom;
  }

  return {
    push,
    /** The next step's features, or null until enough audio has arrived. `flush`: pad and run to the end. */
    take(flush = false): Float32Array | null {
      const ready = flush ? SHIFT_FRAMES * k < Math.floor((total + HOP / 2) / HOP) : total >= samplesFor(k);
      if (!ready || total === 0) return null;
      const out = block();
      k++;
      trim();
      return out;
    },
  };
}
