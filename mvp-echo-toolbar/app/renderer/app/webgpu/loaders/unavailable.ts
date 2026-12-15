/**
 * Stub factory for WebGPU loaders whose runtime is not in this build.
 *
 * Second line of defence behind the catalog and init-wiring: a saved id whose
 * row was demoted later stays selected and must fail honestly. A stub touches
 * nothing (no fetch, no ORT, no GPU) and never throws.
 */
import type { LoadResult, WebGpuLoader } from './types';

export function makeUnavailableLoader(name: string, reason: string): WebGpuLoader {
  return {
    name,
    runtime: false,
    async load(): Promise<LoadResult> {
      return { ok: false, code: 'loader-unavailable', error: `unavailable: ${reason}` };
    },
  };
}
