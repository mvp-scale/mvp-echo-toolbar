/**
 * One live transcribe session: audio in, append-only text out. All effects are
 * injected, so it is pure and testable. It never throws, never batches (one
 * decode at a time) and never logs dictated text (only counts and codes).
 *
 * buffered  one open utterance buffer, decoded again every `stepS`; words are
 *           released by the emitter; the utterance is committed after `silenceS`
 *           of quiet (judged on the decoded audio), at a quiet gap past the soft
 *           cap, or at the hard cap. A buffer without speech is never decoded.
 * stream    the model is fed only new audio and answers with everything it has
 *           said since the start; the VAD ends the sentences.
 */
import type { LiveConfig } from './live-config';
import { createLiveEmitter } from './local-agreement';
import { VAD_FRAME, VAD_RATE, type Vad } from './vad';
import { removeFillers } from '../../../stt/filler-words.mjs';

export type ChunkResult =
  | { ok: true; text: string }
  | { ok: false; code: string; error: string; terminal: boolean };

export interface LiveSessionDeps {
  cfg: LiveConfig;
  readRaw(fromS: number, toS: number): { pcm: Float32Array; rate: number };
  to16k(pcm: Float32Array, rate: number): Promise<Float32Array>;
  vad: Vad;
  /** buffered: the whole open buffer. stream: the new audio only (`seq` 0 opens the stream, `final` closes it). */
  transcribe(pcm16k: Float32Array, c: { seq: number; final: boolean }): Promise<ChunkResult>;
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

type Read16k = (fromS: number, toS: number) => Promise<Float32Array>;

const EPS = 1e-6;
/** A quiet run at least this long is a place to cut; only the last `GAP_WINDOW_S` are searched. */
const GAP_S = 0.25;
const GAP_WINDOW_S = 8;
/** Silence added on each side when speech decodes to nothing. */
const RETRY_PAD_S = 0.5;

const at = (seconds: number) => Math.round(seconds * VAD_RATE);
const split = (text: string): string[] => String(text ?? '').split(/\s+/).filter(Boolean);
/** `pcm` cut or zero-padded to exactly `n` samples, so frame times never drift with resampler rounding. */
function exactly(pcm: Float32Array, n: number): Float32Array {
  if (pcm.length === n) return pcm;
  const out = new Float32Array(n);
  out.set(pcm.subarray(0, Math.min(n, pcm.length)));
  return out;
}

export function createLiveSession(d: LiveSessionDeps): LiveSession {
  const cfg = d.cfg;
  const emitter = createLiveEmitter(cfg.emit);
  /** The released words without "uh" and "um". The emitter itself keeps them: it counts the model's words. */
  const spoken = () => removeFillers(emitter.text(), { appendOnly: true });
  const speech: boolean[] = []; // one entry per VAD frame, from the start of the session
  let vadFed = 0; // samples handed to the VAD (including the partial frame held back)
  let held = new Float32Array(0);
  let talking = false; // the last frame's verdict, for the two thresholds

  let capturedS = 0;
  let startS = 0; // the open buffer (buffered) / the open sentence (stream)
  let decodedToS = 0;
  let triedToS = 0; // stream: the end of the last feed, so a failed one is not retried on every frame
  let lastWords: string[] = []; // the latest decode of the open utterance
  let doneWords = 0; // stream: words of the model's text already committed
  let seq = 0;
  let chunks = 0;
  let failed = 0;
  let active = true;
  let aborted = false;
  let stopping = false;
  let terminal = false;
  let busy: Promise<void> | null = null;
  let again = false;
  let stopPromise: Promise<{ text: string; chunks: number; failedChunks: number }> | null = null;

  const safeLog = (line: string) => { try { d.log(line); } catch { /* logging must not break the session */ } };

  function publish(isActive: boolean) {
    const tentative = isActive ? removeFillers(lastWords.slice(emitter.released()).join(' ')) : '';
    try { d.publish({ active: isActive, committed: spoken(), tentative, seq }); } catch { /* the view is best-effort */ }
  }

  const readLive: Read16k = async (fromS, toS) => {
    const raw = d.readRaw(fromS, toS);
    return exactly(await d.to16k(raw.pcm, raw.rate), at(toS) - at(fromS));
  };

  // ── speech detection ──

  async function listen(toS: number, read: Read16k): Promise<void> {
    const want = at(toS) - vadFed;
    if (want < VAD_FRAME - held.length) return;
    const piece = exactly(await read(vadFed / VAD_RATE, toS), want);
    vadFed += want;
    const all = new Float32Array(held.length + piece.length);
    all.set(held);
    all.set(piece, held.length);
    let i = 0;
    for (; i + VAD_FRAME <= all.length; i += VAD_FRAME) {
      let p = 1; // a VAD that fails must not silence the session
      try { p = await d.vad.probability(all.slice(i, i + VAD_FRAME)); } catch { /* treat as speech */ }
      talking = p >= (talking ? cfg.speechExitProb : cfg.speechProb);
      speech.push(talking);
    }
    held = all.slice(i);
  }

  const frameOf = (s: number) => Math.floor(at(s) / VAD_FRAME);

  function hasSpeech(fromS: number, toS: number): boolean {
    for (let i = frameOf(fromS); i < Math.min(speech.length, Math.ceil(at(toS) / VAD_FRAME)); i++) if (speech[i]) return true;
    return false;
  }

  /** The last `silenceS` before `toS` hold no speech. */
  function quietTail(toS: number): boolean {
    if (toS - startS < cfg.silenceS) return false;
    return !hasSpeech(toS - cfg.silenceS, (frameOf(toS) * VAD_FRAME) / VAD_RATE);
  }

  /** Middle of the latest quiet run inside the last seconds before `toS`, or -1. */
  function lastGap(toS: number): number {
    const need = Math.ceil((GAP_S * VAD_RATE) / VAD_FRAME);
    const low = frameOf(Math.max(startS, toS - GAP_WINDOW_S));
    let run = 0;
    for (let i = Math.min(speech.length, frameOf(toS)) - 1; i >= low; i--) {
      run = speech[i] ? 0 : run + 1;
      if (run >= need) return ((i + run / 2) * VAD_FRAME) / VAD_RATE;
    }
    return -1;
  }

  // ── decoding ──

  async function call(pcm: Float32Array, final: boolean): Promise<ChunkResult> {
    let res: ChunkResult;
    chunks++;
    try {
      res = await d.transcribe(pcm, { seq: seq++, final });
    } catch {
      res = { ok: false, code: 'chunk-threw', error: 'Chunk failed', terminal: false };
    }
    res ??= { ok: false, code: 'no-result', error: 'Chunk failed', terminal: false };
    if (res.ok) safeLog(`live decode ${seq - 1} ok chars=${String(res.text ?? '').length}`);
    else {
      safeLog(`live decode ${seq - 1} failed code=${String(res.code)} terminal=${res.terminal ? 1 : 0}`);
      if (res.terminal && !terminal && !aborted) {
        terminal = true;
        try { d.onTerminal(String(res.error)); } catch { /* the caller's problem */ }
      }
    }
    return res;
  }

  function commit(words: string[], toS: number, more = false) {
    emitter.commit(words, more);
    lastWords = [];
    startS = toS;
    decodedToS = toS;
  }

  /** Decode the open buffer up to `endS`. `forced`: it is committed whatever the decode says. */
  async function decodeBuffer(endS: number, read: Read16k, forced: boolean, final: boolean): Promise<void> {
    let toS = endS;
    let cut = false;
    if (!final && endS - startS >= cfg.softCapS) {
      const gap = lastGap(endS);
      if (gap - startS >= Math.max(cfg.minDecodeS, cfg.softCapS / 2)) { toS = gap; cut = true; }
    }
    const full = toS - startS >= cfg.hardCapS - EPS;
    if (!hasSpeech(startS, toS)) {
      if (forced || full) commit(lastWords, toS);
      return;
    }
    const pcm = await read(startS, toS);
    if (aborted) return;
    let res = await call(pcm.slice(), final);
    if (res.ok && !res.text?.trim() && !aborted) {
      // Tight fragments can decode to nothing: once more with silence around them.
      const pad = at(RETRY_PAD_S);
      const padded = new Float32Array(pcm.length + 2 * pad);
      padded.set(pcm, pad);
      res = await call(padded, final);
    }
    if (aborted) return;
    if (!res.ok) {
      // Kept and decoded again next time, unless this was the audio's last chance.
      if (forced || full || terminal) { failed++; commit(lastWords, toS); publish(true); }
      else decodedToS = endS;
      return;
    }
    const words = split(res.text);
    const ends = forced || cut || full || quietTail(toS);
    // Speech that still decodes to nothing keeps its audio while there is room.
    if (ends && !words.length && !forced && !full) { decodedToS = endS; return; }
    if (ends) commit(words.length ? words : lastWords, toS, cut || (forced && !final));
    else {
      emitter.partial(words);
      lastWords = words;
      decodedToS = endS;
    }
    publish(true);
  }

  /** Feed the stream the audio since the last call. */
  async function decodeStream(endS: number, read: Read16k, final: boolean): Promise<void> {
    const pcm = await read(decodedToS, endS);
    if (aborted) return;
    triedToS = endS;
    const res = await call(pcm.slice(), final);
    if (aborted) return;
    if (!res.ok) {
      // Fed again with the next piece. Counted only when there is no next time, or the piece got too long.
      if (final || terminal || endS - decodedToS >= cfg.hardCapS) { failed++; decodedToS = endS; }
      if (final) commit(lastWords, endS);
      return;
    }
    decodedToS = endS;
    const words = split(res.text).slice(doneWords);
    lastWords = words;
    if (final || (words.length && quietTail(endS) && hasSpeech(startS, endS))) {
      doneWords += words.length;
      commit(words, endS);
    } else {
      // The last word may still grow ("hel" -> "hello"): it waits, unless it ends a sentence.
      emitter.partial(/[.?!]$/.test(words[words.length - 1] ?? '') ? words : words.slice(0, -1));
    }
    publish(true);
  }

  async function step(): Promise<void> {
    const now = capturedS;
    if (cfg.mode === 'none') return;
    await listen(now, readLive);
    if (aborted || stopping) return;
    if (cfg.mode === 'stream') {
      if (now - Math.max(decodedToS, triedToS) >= cfg.stepS - EPS) await decodeStream(now, readLive, false);
      return;
    }
    if (!hasSpeech(startS, now)) {
      // Nothing said yet: keep only a short lead-in.
      if (now - startS > cfg.preRollS) { startS = now - cfg.preRollS; decodedToS = Math.max(decodedToS, startS); lastWords = []; }
      return;
    }
    if (now - decodedToS >= cfg.stepS - EPS && now - startS >= cfg.minDecodeS - EPS) await decodeBuffer(now, readLive, false, false);
  }

  function pump() {
    if (!active || aborted || stopping || terminal) return;
    if (busy) { again = true; return; }
    again = false;
    busy = step()
      .catch((e) => safeLog(`live step failed: ${String((e as Error)?.name ?? 'error')}`))
      .then(() => {
        busy = null;
        if (again) pump(); // audio that arrived meanwhile
      });
  }

  async function doStop(f: { pcm16k: Float32Array }) {
    stopping = true;
    if (busy) await busy;
    const pcm = f?.pcm16k ?? new Float32Array(0);
    const endS = pcm.length / VAD_RATE;
    const read: Read16k = async (fromS, toS) => pcm.slice(at(fromS), at(toS));
    if (!aborted && !terminal) {
      if (cfg.mode === 'none') {
        if (endS >= cfg.minFinalS) {
          const res = await call(pcm.slice(), true);
          if (res.ok) emitter.commit(split(res.text));
          else failed++;
        }
      } else {
        await listen(endS, read);
        if (cfg.mode === 'stream') {
          if (endS > decodedToS || chunks > 0) await decodeStream(endS, read, true);
        } else {
          // Slow decodes can leave more than one buffer's worth.
          while (!terminal && !aborted && endS - startS > cfg.hardCapS) {
            await decodeBuffer(startS + cfg.hardCapS, read, true, false);
          }
          if (!terminal && !aborted && endS - startS >= cfg.minFinalS) await decodeBuffer(endS, read, true, true);
        }
      }
    }
    if (!aborted && lastWords.length) { emitter.commit(lastWords); lastWords = []; }
    active = false;
    const text = aborted ? '' : spoken();
    if (!aborted) publish(false);
    return { text, chunks, failedChunks: failed };
  }

  return {
    onAudio(s: number) {
      if (!active || aborted || stopping) return;
      if (typeof s === 'number' && s > capturedS) capturedS = s;
      pump();
    },
    stop(f) {
      stopPromise ??= doStop(f).catch(() => {
        active = false;
        return { text: aborted ? '' : spoken(), chunks, failedChunks: failed + 1 };
      });
      return stopPromise;
    },
    abort() {
      if (aborted) return;
      aborted = true;
      const wasActive = active;
      active = false;
      if (wasActive) { try { d.publish({ active: false, committed: '', tentative: '', seq }); } catch { /* best effort */ } }
    },
    isActive: () => active,
  };
}
