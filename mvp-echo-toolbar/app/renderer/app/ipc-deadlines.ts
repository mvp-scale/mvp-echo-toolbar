/**
 * Bounds on the renderer's IPC waits.
 *
 * An invoke whose handler never answers would otherwise pend forever. An expiry
 * means "unknown": the request is not cancelled and main may still carry it out,
 * so nothing is resent, and it says nothing about the GPU, a model or a server.
 */
import { DeadlineError, withDeadline } from './deadlines';

/** A handler that only touches local state or a small file. */
export const IPC_REPLY_DEADLINE_MS = 30_000;

/** Handlers that wait for main to finish starting (GPU probe included). */
export const IPC_MAIN_READY_DEADLINE_MS = 120_000;

/** Handlers that query a server or probe the GPU, each already bounded in main. */
export const IPC_QUERY_DEADLINE_MS = 60_000;

/** engine:switch-model. Main allows a remote server 60s to switch. */
export const IPC_SWITCH_MODEL_DEADLINE_MS = 180_000;

/** A clipboard write, which main verifies and retries. */
export const CLIPBOARD_DEADLINE_MS = 10_000;

const BY_CHANNEL: Record<string, number> = {
  'engine:get-state': IPC_MAIN_READY_DEADLINE_MS,
  'cloud:get-config': IPC_MAIN_READY_DEADLINE_MS,
  'engine:switch-model': IPC_SWITCH_MODEL_DEADLINE_MS,
  'engine:list-models': IPC_QUERY_DEADLINE_MS,
  'cloud:test-connection': IPC_QUERY_DEADLINE_MS,
  'webgpu:check-availability': IPC_QUERY_DEADLINE_MS,
};

export const NO_REPLY_MESSAGE = 'No reply from the app: try again';

export function ipcDeadlineMs(channel: string): number {
  return BY_CHANNEL[channel] ?? IPC_REPLY_DEADLINE_MS;
}

/** The invoke half of the preload bridge, with every call bounded. */
export function boundedIpc(ipc: { invoke: (channel: string, ...args: any[]) => PromiseLike<any> }) {
  return {
    invoke: (channel: string, ...args: unknown[]): Promise<any> =>
      withDeadline<any>(ipc.invoke(channel, ...args), ipcDeadlineMs(channel), channel),
  };
}

/**
 * Apply an answer whenever it comes, but hold the caller up for at most `ms`.
 * For startup reads, where a late answer is still the right one.
 */
export async function settleOrLate<T>(
  work: PromiseLike<T>, ms: number, label: string, apply: (value: T) => void,
): Promise<void> {
  const applied = Promise.resolve(work).then(apply);
  try {
    await withDeadline(applied, ms, label);
  } catch (error) {
    if (!(error instanceof DeadlineError)) throw error;
    console.warn(`${label}: no answer yet; carrying on`);
    applied.catch((e) => console.warn(`${label} failed:`, e));
  }
}

/** The GPU check's card after a failure. null: not known, so nothing is claimed. */
export function gpuInfoAfterCheckError(error: unknown): { available: false; error: string } | null {
  return error instanceof DeadlineError ? null : { available: false, error: 'Detection failed' };
}
