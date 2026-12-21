/**
 * Recorded mode's one entry point: how a finished recording is decoded depends on
 * what the model's loader can do (registry capability data, never a model name):
 *
 *   streaming  the loader streams natively (cache-aware, new audio only). The whole recording is fed through
 *              the SAME path Live uses, in slices, faster than real time. One open stream, so no windows and
 *              no stitching.
 *   offline    everything else: single pass for short audio, else windows with read-only context joined
 *              with word times or by text (transcribeLong). `recorded.batch` windows per call only where the
 *              registry says a batched decode was shown identical. Live never batches.
 *
 * Pure: every decode is injected. Audio is sliced, never filtered.
 */
import { transcribeLong, type DecodeBatch, type DecodeWindow, type RecordedLimits } from './long-transcribe';

/** Feed new 16 kHz audio to an open stream: everything said since `start`. */
export type StreamFeed = (pcm: Float32Array, o: { start: boolean; end: boolean }) => Promise<{ text: string }>;

/** What the registry says about the model (main's `live:support` reply, `recorded` and `streaming`). */
export interface RecordedCapabilities {
  streaming: boolean;
  recorded: RecordedLimits | null;
}

export interface RecordedDecoders {
  decode: DecodeWindow;
  decodeBatch?: DecodeBatch;
  feed?: StreamFeed;
  /** True once the job's budget is spent or it was superseded: a streaming recording stops feeding and throws `cancelled`. */
  shouldStop?: () => boolean;
}

const RATE = 16000;
/** Audio per call to a streaming model: short enough that one call stays far inside the worker's deadline. */
export const STREAM_SLICE_S = 10;

export type RecordedRoute = 'stream' | 'windows';

/** The path a model takes in Recorded mode. */
export function recordedRoute(caps: Pick<RecordedCapabilities, 'streaming'> | null | undefined): RecordedRoute {
  return caps?.streaming === true ? 'stream' : 'windows';
}

/** The whole recording through one open stream, `sliceS` of audio at a time. */
export async function transcribeStreamed(
  pcm16k: Float32Array,
  feed: StreamFeed,
  sliceS: number = STREAM_SLICE_S,
  shouldStop: () => boolean = () => false,
): Promise<{ text: string }> {
  const step = Math.max(1, Math.round(sliceS * RATE));
  if (!pcm16k.length) return { text: '' };
  let text = '';
  for (let at = 0; at < pcm16k.length; at += step) {
    const end = at + step >= pcm16k.length;
    if (shouldStop()) throw new Error('cancelled: the recording\'s time ran out');
    // A copy every time: a worker transfers (detaches) what it is given.
    const reply = await feed(pcm16k.slice(at, at + step), { start: at === 0, end });
    text = String(reply?.text ?? '');
  }
  return { text: text.trim() };
}

export async function transcribeRecording(
  pcm16k: Float32Array,
  caps: RecordedCapabilities | null,
  d: RecordedDecoders,
): Promise<{ text: string }> {
  if (recordedRoute(caps) === 'stream') {
    if (!d.feed) throw new Error('This model streams, but no stream is available for it');
    return transcribeStreamed(pcm16k, d.feed, STREAM_SLICE_S, d.shouldStop);
  }
  return transcribeLong(pcm16k, caps?.recorded ?? null, d.decode, d.decodeBatch);
}
