/**
 * Why a model load failed, decided by the PHASE it failed in.
 *
 * Never by message text. A text rule once read a blocked fetch as "this GPU
 * cannot run fp16" and cost a user their 1.2GB encoder.
 *
 *   prepare, fetch   we could not get the bytes                    -> transport
 *   session-create   -> capability only if its inputs are proven, else unknown
 *   warmup           bytes parsed, runtime up, GPU failed to run it -> capability
 *   device, worker   says nothing about what the GPU can do        -> unknown
 *   cancelled        we stopped it                                 -> cancelled
 *
 * A timeout is transport in every phase.
 *
 * ORT fetches its wasm runtime (from a CDN) and, with the model store, the model
 * itself inside session creation, so an offline machine fails there too. It is
 * therefore unverified unless session-proof.ts shows, after the failure, that the
 * runtime, the files and the GPU were all there. Reaching warmup proves it alone.
 *
 * Pure: shared by the worker, the orchestrator and CaptureApp.
 */
import { DeadlineError } from '../deadlines';

export type FailurePhase =
  | 'prepare' | 'fetch' | 'session-create' | 'warmup' | 'device' | 'worker' | 'cancelled'
  /** A loader refused the model: never capability evidence about the GPU. */
  | 'loader';

export type FailureKind = 'transport' | 'capability' | 'cancelled' | 'unknown';

export class LoadError extends Error {
  readonly phase: FailurePhase;
  readonly bytesVerified: boolean;
  readonly timedOut: boolean;

  constructor(
    message: string,
    phase: FailurePhase,
    { bytesVerified = false, timedOut = false }: { bytesVerified?: boolean; timedOut?: boolean } = {},
  ) {
    super(message);
    this.name = 'LoadError';
    this.phase = phase;
    this.bytesVerified = bytesVerified;
    this.timedOut = timedOut;
  }
}

export function classifyFailure(
  { phase, bytesVerified, timedOut }: { phase: FailurePhase; bytesVerified: boolean; timedOut: boolean },
): FailureKind {
  if (phase === 'cancelled') return 'cancelled';
  if (timedOut || phase === 'prepare' || phase === 'fetch') return 'transport';
  if (bytesVerified && (phase === 'session-create' || phase === 'warmup')) return 'capability';
  return 'unknown';
}

export interface Failure {
  phase: FailurePhase | null;
  kind: FailureKind;
  message: string;
}

/** Anything thrown out of a load. An untagged error proves nothing: 'unknown'. */
export function describeFailure(error: unknown): Failure {
  const message = error instanceof Error ? error.message : String(error);
  // Our own deadlines only guard the steps before there is a session.
  if (error instanceof DeadlineError) return { phase: 'prepare', kind: 'transport', message };
  if (error instanceof LoadError) return { phase: error.phase, kind: classifyFailure(error), message };
  return { phase: null, kind: 'unknown', message };
}

/**
 * Text that is safe to log. The model store's URLs carry the session token, and
 * the log is pasted into issues.
 */
export function redactUrls(text: string): string {
  return text.replace(/\b(?:https?|blob):\S+/g, '<url>');
}

export function errorForLog(error: unknown): string {
  return redactUrls(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
}

/** How long a failure waits for a device loss that has not been reported yet. */
export const DEVICE_LOSS_SETTLE_MS = 250;

/** Remembers whether the watched GPU device was lost. 'destroyed' is our own teardown. */
export function createDeviceLossWatch(settleMs = DEVICE_LOSS_SETTLE_MS) {
  let lost = false;
  let watched: PromiseLike<unknown> | undefined;
  return {
    watch(device: { lost?: PromiseLike<any> } | null | undefined, onLost: (info: any) => void): void {
      watched = device?.lost?.then((info: any) => {
        if (info?.reason === 'destroyed') return;
        lost = true;
        onLost(info);
      });
    },
    /** The failure a loss causes can arrive before the loss itself, so wait briefly. */
    async wasLost(): Promise<boolean> {
      if (!lost && watched) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([watched, new Promise<void>((r) => { timer = setTimeout(r, settleMs); })]);
        clearTimeout(timer);
      }
      return lost;
    },
  };
}

/** The three steps of a load, each failure tagged with the one it came from. */
export async function loadInPhases<A, M>(steps: {
  /** Absent when session creation fetches for itself (the model store). */
  fetch?: () => Promise<A>;
  createSession: (assets: A | undefined) => Promise<M>;
  warmup: (model: M) => Promise<unknown>;
  /** A failure caused by the device going away says nothing about the GPU. */
  deviceLost?: () => Promise<boolean>;
  /** Asked after a failed session creation. Absent or false: unverified. */
  sessionInputsProven?: (assets: A | undefined) => Promise<boolean>;
}): Promise<M> {
  let phase: FailurePhase = 'fetch';
  let assets: A | undefined;
  try {
    assets = steps.fetch ? await steps.fetch() : undefined;
    phase = 'session-create';
    const model = await steps.createSession(assets);
    phase = 'warmup';
    await steps.warmup(model);
    return model;
  } catch (error) {
    const failedIn = phase as FailurePhase;
    const deviceLost = async () => failedIn !== 'fetch' && !!(await steps.deviceLost?.());
    let lost = await deviceLost();
    let bytesVerified = failedIn === 'warmup';
    if (!lost && failedIn === 'session-create') {
      bytesVerified = !!(await steps.sessionInputsProven?.(assets).catch(() => false));
      lost = await deviceLost(); // it may have gone while the proof ran
    }
    throw new LoadError(
      error instanceof Error ? error.message : String(error),
      lost ? 'device' : failedIn,
      { bytesVerified: bytesVerified && !lost },
    );
  }
}
