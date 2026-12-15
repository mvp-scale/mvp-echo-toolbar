/**
 * One live transcribe session (plan §3c): a state machine over the chunker and
 * the stitcher. All effects are injected, so it is pure and testable. It never
 * throws and never logs dictated text (only sequence numbers, counts, codes).
 */
import type { TimedWord } from '../webgpu/chunk-plan';
import type { LiveConfig } from './live-config';
import {
  chunkSettled, finalChunk, initialChunker, nextChunk,
  type ChunkSpec, type ChunkerState,
} from './rolling-chunker';
import {
  finalText, initialStitch, markFailed, mergeText, mergeTimed, view,
  type StitchState,
} from './stitch';

export type ChunkResult =
  | { ok: true; text: string; words?: TimedWord[] }
  | { ok: false; code: string; error: string; terminal: boolean };

export interface LiveSessionDeps {
  cfg: LiveConfig;
  readRaw(fromS: number, toS: number): { pcm: Float32Array; rate: number };
  to16k(pcm: Float32Array, rate: number): Promise<Float32Array>;
  transcribe(pcm16k: Float32Array, c: ChunkSpec): Promise<ChunkResult>;
  publish(v: { active: boolean; committed: string; tentative: string; seq: number }): void;
  onTerminal(reason: string): void;
  /** Never receives dictated text. */
  log(line: string): void;
}

export interface LiveSession {
  onAudio(capturedS: number): void;
  stop(f: { pcm16k: Float32Array }): Promise<{ text: string; chunks: number; failedChunks: number }>;
  abort(): void;
  isActive(): boolean;
}

const RATE_16K = 16000;

export function createLiveSession(d: LiveSessionDeps): LiveSession {
  let chunker: ChunkerState = initialChunker();
  let stitch: StitchState = initialStitch();
  let active = true;
  let aborted = false;
  let stopping = false;
  let terminal = false;
  let capturedS = 0;
  let chunks = 0;
  let lastSeq = 0;
  let inFlight: Promise<void> | null = null;
  let stopPromise: Promise<{ text: string; chunks: number; failedChunks: number }> | null = null;

  const safeLog = (line: string) => { try { d.log(line); } catch { /* logging must not break the session */ } };
  const safe = <T>(fn: () => T): T | undefined => { try { return fn(); } catch { return undefined; } };

  function publishNow(isActive: boolean, text?: string) {
    const v = view(stitch, d.cfg.mode);
    safe(() => d.publish({
      active: isActive,
      committed: text ?? v.committed,
      tentative: text !== undefined ? '' : v.tentative,
      seq: lastSeq,
    }));
  }

  /** Runs one chunk to the end; the caller owns the in-flight flag. Never throws. */
  async function runChunk(chunk: ChunkSpec, getPcm: () => Promise<Float32Array>): Promise<void> {
    chunks++;
    lastSeq = chunk.seq;
    let res: ChunkResult;
    try {
      const pcm = await getPcm();
      res = await d.transcribe(pcm, chunk);
    } catch {
      res = { ok: false, code: 'chunk-threw', error: 'Chunk failed', terminal: false };
    }
    if (aborted) return; // late result: dropped
    if (!res || !res.ok) {
      const r = (res || { code: 'no-result', error: 'Chunk failed', terminal: false }) as Extract<ChunkResult, { ok: false }>;
      stitch = markFailed(stitch, chunk);
      safeLog(`live chunk ${chunk.seq} failed code=${String(r.code)} terminal=${r.terminal ? 1 : 0}`);
      if (r.terminal && !terminal) {
        terminal = true;
        safe(() => d.onTerminal(String(r.error)));
      }
      return;
    }
    const words = Array.isArray(res.words) ? res.words : [];
    if (d.cfg.mode === 'timestamps' && words.length > 0) stitch = mergeTimed(stitch, chunk, words, d.cfg);
    else if (typeof res.text === 'string' && res.text.trim()) stitch = mergeText(stitch, res.text);
    safeLog(`live chunk ${chunk.seq} ok words=${words.length} chars=${typeof res.text === 'string' ? res.text.length : 0}`);
    publishNow(true);
  }

  function pump() {
    if (!active || aborted || stopping || terminal || inFlight) return;
    let step: { chunk: ChunkSpec | null; state: ChunkerState };
    try {
      step = nextChunk(chunker, capturedS, d.cfg, d.readRaw);
    } catch {
      return;
    }
    if (!step.chunk) return;
    chunker = step.state;
    const chunk = step.chunk;
    inFlight = (async () => {
      await runChunk(chunk, async () => {
        const raw = d.readRaw(chunk.fromS, chunk.toS);
        return d.to16k(raw.pcm, raw.rate);
      });
      chunker = chunkSettled(chunker);
      inFlight = null;
      pump(); // anything that arrived meanwhile goes out as one coalesced chunk
    })();
  }

  async function doStop(f: { pcm16k: Float32Array }) {
    stopping = true;
    if (inFlight) await inFlight;
    if (!aborted) {
      const pcm16k = f && f.pcm16k ? f.pcm16k : new Float32Array(0);
      capturedS = pcm16k.length / RATE_16K;
      // A tail longer than the max chunk comes out as several chunks; none run after a terminal error.
      while (!terminal && !aborted) {
        const step = finalChunk(chunker, capturedS, d.cfg);
        if (!step.chunk) break;
        chunker = step.state;
        const chunk = step.chunk;
        await runChunk(chunk, async () =>
          pcm16k.slice(Math.round(chunk.fromS * RATE_16K), Math.round(chunk.toS * RATE_16K)));
        chunker = chunkSettled(chunker);
        if (chunk.final) break;
      }
    }
    active = false;
    const text = aborted ? '' : finalText(stitch, d.cfg.mode);
    if (!aborted) publishNow(false, text);
    return { text, chunks, failedChunks: stitch.failedChunks };
  }

  return {
    onAudio(s: number) {
      if (!active || aborted || stopping) return;
      if (typeof s === 'number' && s > capturedS) capturedS = s;
      pump();
    },
    stop(f) {
      if (!stopPromise) {
        stopPromise = doStop(f).catch(() => {
          active = false;
          return { text: aborted ? '' : finalText(stitch, d.cfg.mode), chunks, failedChunks: stitch.failedChunks };
        });
      }
      return stopPromise;
    },
    abort() {
      if (aborted) return;
      aborted = true;
      const wasActive = active;
      active = false;
      if (wasActive) safe(() => d.publish({ active: false, committed: '', tentative: '', seq: lastSeq }));
    },
    isActive: () => active,
  };
}
