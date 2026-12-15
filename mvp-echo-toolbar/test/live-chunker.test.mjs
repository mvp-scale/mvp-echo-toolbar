/** WP8a — rolling chunker: when a live chunk is due and where it is cut. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { liveConfigFor, LIVE_MAX_S, LIVE_WARN_S } from '../app/renderer/app/live/live-config.ts';
import {
  initialChunker, nextChunk, finalChunk, chunkSettled, quietestCutS,
} from '../app/renderer/app/live/rolling-chunker.ts';

const TS = liveConfigFor('webgpu'); // chunk 3, overlap 1, snap 0.8
const TX = liveConfigFor('local'); // chunk 8, no overlap, snap 1.5

/** Noise everywhere except `silent` ranges (seconds), sample-accurate at any rate. */
function synth(rate, durationS, silent = []) {
  const a = new Float32Array(Math.round(rate * durationS));
  for (let i = 0; i < a.length; i++) {
    const t = i / rate;
    a[i] = silent.some(([s, e]) => t >= s && t < e) ? 0 : 0.2 * Math.sin(i * 0.37 + 1);
  }
  return a;
}
const readerFor = (pcm, rate) => (from, to) => ({ pcm: pcm.subarray(Math.round(from * rate), Math.round(to * rate)), rate });
const flat = (rate) => (from, to) => ({ pcm: new Float32Array(Math.round((to - from) * rate)).fill(0.1), rate });

describe('live config', () => {
  test('engines map to their documented modes and constants', () => {
    assert.strictEqual(TS.mode, 'timestamps');
    assert.strictEqual(TS.chunkS, 3);
    assert.strictEqual(TS.overlapS, 1);
    assert.strictEqual(TX.mode, 'text');
    assert.strictEqual(TX.chunkS, 8);
    assert.strictEqual(liveConfigFor('remote').chunkS, 6);
    assert.strictEqual(liveConfigFor('remote').overlapS, 0);
    assert.ok(LIVE_WARN_S < LIVE_MAX_S && LIVE_MAX_S === 590 && LIVE_WARN_S === 540);
  });
  test('a loader that declares none gets no rolling chunks, one that declares timestamps overrides the engine', () => {
    assert.strictEqual(liveConfigFor('local', 'none').mode, 'none');
    assert.strictEqual(liveConfigFor('local', 'timestamps').overlapS, 1);
    assert.strictEqual(liveConfigFor('webgpu', 'text').mode, 'text');
  });
});

describe('rolling chunker', () => {
  test('no chunk before chunkS of new audio exists', () => {
    const r = nextChunk(initialChunker(), 2.9, TS, flat(16000));
    assert.strictEqual(r.chunk, null);
    assert.deepStrictEqual(r.state, initialChunker());
  });

  test('a chunk is due at exactly chunkS', () => {
    const r = nextChunk(initialChunker(), 3, TS, flat(16000));
    assert.ok(r.chunk);
    assert.strictEqual(r.chunk.seq, 0);
    assert.strictEqual(r.chunk.final, false);
    assert.strictEqual(r.state.inFlight, true);
  });

  test('cut snaps to a silent gap at 7.4 s (synthetic PCM)', () => {
    const rate = 16000;
    const pcm = synth(rate, 8, [[7.3, 7.5]]);
    const r = nextChunk(initialChunker(), 8, TX, readerFor(pcm, rate));
    assert.ok(r.chunk.toS >= 7.3 && r.chunk.toS <= 7.5, `cut ${r.chunk.toS}`);
    assert.strictEqual(r.state.boundaryS, r.chunk.toS);
  });

  test('flat energy cuts at the target, the latest frame', () => {
    const r = nextChunk(initialChunker(), 8, TX, flat(16000));
    assert.strictEqual(r.chunk.toS, 8);
    assert.strictEqual(quietestCutS(new Float32Array(1600).fill(0.3), 16000, 100), 0.1 * 1);
  });

  test('fromS is boundary minus overlap in timestamps mode, clamped at 0', () => {
    const a = nextChunk(initialChunker(), 3, TS, flat(16000));
    assert.strictEqual(a.chunk.fromS, 0, 'first chunk clamps at 0');
    const s1 = chunkSettled(a.state);
    const b = nextChunk(s1, 6, TS, flat(16000));
    assert.strictEqual(b.chunk.fromS, a.chunk.toS - 1);
    assert.strictEqual(b.chunk.commitFromS, a.chunk.toS);
  });

  test('fromS equals the boundary in text mode', () => {
    const a = nextChunk(initialChunker(), 8, TX, flat(16000));
    const b = nextChunk(chunkSettled(a.state), 16, TX, flat(16000));
    assert.strictEqual(b.chunk.fromS, a.chunk.toS);
  });

  test('while a chunk is in flight nothing is cut, then one coalesced chunk takes all pending audio', () => {
    const a = nextChunk(initialChunker(), 3, TS, flat(16000));
    const during = nextChunk(a.state, 9, TS, flat(16000));
    assert.strictEqual(during.chunk, null);
    const after = nextChunk(chunkSettled(during.state), 9, TS, flat(16000));
    assert.strictEqual(after.chunk.toS, 9);
    assert.strictEqual(after.chunk.seq, 1);
  });

  test('the cut is forced at maxChunkS when more is pending', () => {
    const r = nextChunk(initialChunker(), 45, TS, flat(16000));
    assert.strictEqual(r.chunk.toS, TS.maxChunkS);
  });

  test('final chunk is produced even if short, final flag set', () => {
    const a = nextChunk(initialChunker(), 3, TS, flat(16000));
    const f = finalChunk(chunkSettled(a.state), 3.4, TS);
    assert.ok(f.chunk.final);
    assert.strictEqual(f.chunk.toS, 3.4);
    assert.strictEqual(f.chunk.fromS, a.chunk.toS - 1);
  });

  test('no final chunk below minFinalS, or with nothing pending', () => {
    assert.strictEqual(finalChunk(initialChunker(), 0.1, TS).chunk, null);
    const a = nextChunk(initialChunker(), 3, TS, flat(16000));
    assert.strictEqual(finalChunk(chunkSettled(a.state), 3, TS).chunk, null);
  });

  test('a tail above maxChunkS at stop comes out as several chunks, final only on the last', () => {
    const f1 = finalChunk(initialChunker(), 25, TS);
    assert.strictEqual(f1.chunk.final, false);
    assert.strictEqual(f1.chunk.toS, 20);
    const f2 = finalChunk(chunkSettled(f1.state), 25, TS);
    assert.strictEqual(f2.chunk.final, true);
  });

  test('none mode never cuts rolling chunks and takes the whole recording at stop', () => {
    const none = liveConfigFor('local', 'none');
    assert.strictEqual(nextChunk(initialChunker(), 500, none, flat(16000)).chunk, null);
    const f = finalChunk(initialChunker(), 500, none);
    assert.deepStrictEqual([f.chunk.fromS, f.chunk.toS, f.chunk.final], [0, 500, true]);
  });

  test('the same cut seconds come out at 16 kHz and 48 kHz', () => {
    const cuts = [16000, 48000].map((rate) => {
      const pcm = synth(rate, 8, [[7.3, 7.5]]);
      return nextChunk(initialChunker(), 8, TX, readerFor(pcm, rate)).chunk.toS;
    });
    assert.strictEqual(cuts[0], cuts[1]);
  });

  test('the input is byte-identical after quietestCutS (analysis only, no filtering)', () => {
    const pcm = synth(16000, 1.5, [[0.7, 0.9]]);
    const before = Buffer.from(pcm.buffer.slice(0));
    quietestCutS(pcm, 16000, 100);
    assert.ok(Buffer.from(pcm.buffer).equals(before));
  });

  test('a reader that throws falls back to the target instead of failing', () => {
    const r = nextChunk(initialChunker(), 8, TX, () => { throw new Error('boom'); });
    assert.strictEqual(r.chunk.toS, 8);
  });
});
