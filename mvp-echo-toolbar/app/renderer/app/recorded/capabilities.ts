/**
 * The one lookup of how a model decodes a recording (registry data, over `recorded:capabilities`). Never quiet:
 * no channel, a refusal, no answer or a hang throws, so the recording is kept and the user is told. A silent
 * fallback to another decode path would run a streaming model as windows (or the reverse) without anyone knowing.
 */
import { withDeadline } from '../deadlines';
import type { RecordedCapabilities } from './transcribe-recording';

export const RECORDED_CAPABILITIES_DEADLINE_MS = 5_000;

export interface RecordedCapabilitiesApi {
  recordedCapabilities?: (modelId: string) => PromiseLike<unknown>;
}

export interface FullCapabilities extends RecordedCapabilities {
  /** Slowest measured audio seconds per second for Recorded, from the registry; null: not measured. */
  xRealtime: number | null;
}

export async function getRecordedCapabilities(
  api: RecordedCapabilitiesApi | null | undefined,
  modelId: string,
  deadlineMs: number = RECORDED_CAPABILITIES_DEADLINE_MS,
): Promise<FullCapabilities> {
  const ask = api?.recordedCapabilities;
  if (typeof ask !== 'function') throw new Error('The model\'s decode settings are not available in this build');
  const reply = await withDeadline(Promise.resolve(ask.call(api, modelId)), deadlineMs, 'recorded:capabilities') as any;
  if (!reply || typeof reply !== 'object') throw new Error('The app gave no answer about the model\'s decode settings');
  if (reply.success === false) throw new Error(String(reply.error || 'The model\'s decode settings were refused'));
  const x = reply.xRealtime;
  return {
    streaming: reply.streaming === true,
    recorded: reply.recorded && typeof reply.recorded === 'object' ? reply.recorded : null,
    xRealtime: typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : null,
  };
}
