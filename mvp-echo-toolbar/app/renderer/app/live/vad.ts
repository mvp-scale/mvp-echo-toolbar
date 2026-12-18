/**
 * Speech detection for live mode: one port, two adapters.
 *   - Silero VAD (silero/silero_vad.onnx, MIT, silero/LICENSE) on onnxruntime-web's wasm provider in the capture window;
 *   - an RMS energy gate, used if Silero cannot be loaded or a run of it fails (said in the log).
 * The wrapper state follows the reference OnnxWrapper: 512 new samples at 16 kHz, preceded by the last 64 of the
 * previous input, and the recurrent state fed back. Audio is only read, never changed. No transcript passes here.
 */
import { ORT_ASSET_DIR, applyOrtWasmPaths, isLocalOrtUrl } from '../webgpu/ort-wasm';
import { withDeadline } from '../deadlines';

export const VAD_RATE = 16000;
export const VAD_FRAME = 512;
const CONTEXT = 64;
const LOAD_DEADLINE_MS = 5_000;

export interface Vad {
  /** Speech probability (0..1) of the NEXT `VAD_FRAME` samples of this stream. */
  probability(frame: Float32Array): Promise<number>;
}

export function energyVad(threshold = 0.012): Vad {
  return {
    async probability(frame) {
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      return Math.sqrt(sum / Math.max(1, frame.length)) > threshold ? 1 : 0;
    },
  };
}

export interface SileroRuntime {
  ort: { Tensor: new (type: any, data: any, dims: number[]) => any };
  session: { run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number> }>> };
}

/** One stream over a loaded Silero session. */
export function sileroVad({ ort, session }: SileroRuntime): Vad {
  let state = new Float32Array(2 * 128);
  let context = new Float32Array(CONTEXT);
  return {
    async probability(frame) {
      const input = new Float32Array(CONTEXT + VAD_FRAME);
      input.set(context);
      input.set(frame.subarray(0, VAD_FRAME), CONTEXT);
      const out = await session.run({
        input: new ort.Tensor('float32', input, [1, input.length]),
        state: new ort.Tensor('float32', state, [2, 1, 128]),
        sr: new ort.Tensor('int64', BigInt64Array.from([BigInt(VAD_RATE)]), []),
      });
      state = Float32Array.from(out.stateN.data);
      context = input.slice(input.length - CONTEXT);
      return Number(out.output.data[0]);
    },
  };
}

let shared: Promise<SileroRuntime> | null = null;

/** The runtime files and the model both come from the app's own build; nothing is fetched from a network. */
async function loadSileroRuntime(): Promise<SileroRuntime> {
  const href = (globalThis as any).location?.href;
  if (!href) throw new Error('no page location');
  const paths = new URL(`./${ORT_ASSET_DIR}/`, href).href;
  if (!isLocalOrtUrl(paths)) throw new Error('the ORT wasm folder is not local');
  const mod: any = await import('onnxruntime-web');
  const ort = mod.default ?? mod;
  applyOrtWasmPaths(ort, paths);
  ort.env.wasm.numThreads = 1;
  const res = await fetch(new URL('./silero/silero_vad.onnx', import.meta.url));
  if (!res.ok) throw new Error(`silero model: HTTP ${res.status}`);
  const session = await ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ['wasm'] });
  return { ort, session };
}

/** A VAD for one live session: Silero (loaded once per window, on first use), else the energy gate. */
export function createVad(
  load: () => Promise<SileroRuntime> = () => (shared ??= loadSileroRuntime().catch((e) => { shared = null; throw e; })),
  log: (line: string) => void = () => {},
): Vad {
  let chosen: Promise<Vad> | null = null;
  const choose = () => (chosen ??= withDeadline(load(), LOAD_DEADLINE_MS, 'silero')
    .then(sileroVad)
    .catch((e: any) => {
      log(`live: Silero VAD unavailable (${String(e?.message ?? e).slice(0, 120)}); using the energy gate`);
      return energyVad();
    }));
  let broken: Vad | null = null; // set by a failed run, for the rest of this session
  return {
    async probability(frame) {
      if (broken) return broken.probability(frame);
      try {
        return await (await choose()).probability(frame);
      } catch (e: any) {
        log(`live: Silero VAD failed (${String(e?.message ?? e).slice(0, 120)}); using the energy gate`);
        broken = energyVad();
        return broken.probability(frame);
      }
    },
  };
}
