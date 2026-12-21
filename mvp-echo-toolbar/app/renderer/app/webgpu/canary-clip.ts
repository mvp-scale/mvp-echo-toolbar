/**
 * The shipped canary clip: 6.6 s of read English (LibriSpeech-style, see canary/ATTRIBUTION.txt), 16 kHz mono PCM16,
 * and its reference text. Bundled with the renderer by Vite (new URL(..., import.meta.url)). Used by the GPU load proof.
 */
import { LoadError } from './failure-kind';

export interface CanaryClip { pcm: Float32Array; rate: number; reference: string }

export function parseWavPcm16(buf: ArrayBuffer): { pcm: Float32Array; rate: number } {
  const dv = new DataView(buf);
  let off = 12, rate = 16000, ch = 1, data: Float32Array | null = null;
  while (off + 8 <= buf.byteLength) {
    const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
    const sz = dv.getUint32(off + 4, true);
    if (id === 'fmt ') { ch = dv.getUint16(off + 10, true); rate = dv.getUint32(off + 12, true); if (dv.getUint16(off + 22, true) !== 16 || dv.getUint16(off + 8, true) !== 1) throw new Error('canary clip is not PCM16'); }
    if (id === 'data') {
      const n = Math.floor(Math.min(sz, buf.byteLength - off - 8) / 2 / ch);
      data = new Float32Array(n);
      for (let i = 0; i < n; i++) data[i] = dv.getInt16(off + 8 + i * 2 * ch, true) / 32768;
      break;
    }
    off += 8 + sz + (sz & 1);
  }
  if (!data) throw new Error('canary clip has no data chunk');
  return { pcm: data, rate };
}

/**
 * Any failure to get the clip (file missing from the build, fetch refused, bad WAV) is a `prepare` failure: we never
 * reached the GPU, so it says nothing about what the GPU can do and must never be recorded as a GPU verdict.
 */
export async function loadCanaryClip(): Promise<CanaryClip> {
  try {
    const wav = await fetch(new URL('./canary/canary.wav', import.meta.url));
    if (!wav.ok) throw new Error(`the canary clip could not be loaded (HTTP ${wav.status})`);
    const txt = await fetch(new URL('./canary/canary.txt', import.meta.url));
    if (!txt.ok) throw new Error(`the canary reference text could not be loaded (HTTP ${txt.status})`);
    const { pcm, rate } = parseWavPcm16(await wav.arrayBuffer());
    return { pcm, rate, reference: (await txt.text()).trim() };
  } catch (e: any) {
    throw new LoadError(e instanceof Error ? e.message : String(e), 'prepare');
  }
}
