/**
 * Which backend and encoder this machine runs, asked of the hardware.
 *
 * A requestAdapter() that never answers REJECTS. It must not fall through to
 * wasm or fp32: that would be a capability verdict made from silence, and
 * switching variant evicts the cached model the machine already has.
 */
import { withDeadline, DeadlineError, GPU_ADAPTER_DEADLINE_MS } from '../deadlines';

export interface BackendChoice {
  backend: 'webgpu-hybrid' | 'wasm';
  encoderQuant: 'fp32' | 'fp16';
}

export async function probeBackend(
  gpu: { requestAdapter(): Promise<any> } | undefined,
  { fp16Broken = false, deadlineMs = GPU_ADAPTER_DEADLINE_MS }: { fp16Broken?: boolean; deadlineMs?: number } = {},
): Promise<BackendChoice> {
  const choice: BackendChoice = { backend: 'wasm', encoderQuant: 'fp32' };
  if (!gpu) return choice;
  try {
    const adapter = await withDeadline<any>(gpu.requestAdapter(), deadlineMs, 'requestAdapter');
    if (adapter) {
      choice.backend = 'webgpu-hybrid';
      // One bad experience is enough: if fp16 was requested here before and
      // the session failed to compile, this machine stays on fp32 rather
      // than re-testing the same failure on every launch.
      if (adapter.features?.has?.('shader-f16') && !fp16Broken) choice.encoderQuant = 'fp16';
      else if (fp16Broken) console.warn('CaptureApp: fp16 previously failed on this machine — using fp32');
    }
  } catch (error) {
    if (error instanceof DeadlineError) throw error;
    /* wasm fallback */
  }
  return choice;
}
