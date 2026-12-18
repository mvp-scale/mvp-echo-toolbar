/**
 * The one place a cue sound is made.
 *
 * - ONE AudioContext for the page's whole life, made on the first cue and never
 *   closed per cue (a fresh context per cue opened and closed an OS audio stream
 *   each time). Only a context the system closed is replaced.
 * - Before every cue the context is resumed if it is not running, and the cue is
 *   scheduled after that. A cue is never dropped: if the resume fails the cue is
 *   still scheduled and the failure is logged.
 * - Every sound starts LEAD_S after the context clock, so an output device that
 *   is still waking up clips silence rather than the front of the sound.
 * - One log line per cue (see `cue <name> ...` below) and one per context state
 *   change, in the main-process log. Never any dictated text.
 *
 * The meter (an AnalyserNode in the output path, unity gain) proves the audio
 * graph rendered a non-silent signal. It does NOT prove the headset played it.
 */
import { ilog } from '../diag';

/** Silent run-in before every cue. Tune from the logged baseLatency/outputLatency. */
export const LEAD_S = 0.12;

/** The longest a pending resume() may hold a cue back before it is scheduled anyway. */
const RESUME_WAIT_MS = 250;
/** How often the meter is read while a cue plays. */
const SAMPLE_MS = 25;
/** The meter keeps reading this long after the cue's last sample. */
const TAIL_MS = 60;

/** Schedules the cue's sound at `t` onto `out` and returns its length in seconds. */
export type CueBuilder = (ctx: AudioContext, t: number, out: AudioNode) => number;

export interface CueEngineDeps {
  Ctor?: typeof AudioContext | null;
  log?: (line: string) => void;
  after?: (ms: number, fn: () => void) => void;
}

const describeError = (e: unknown): string => {
  const err = e as { name?: string; message?: string } | null;
  return `${err?.name ?? 'Error'}: ${String(err?.message ?? e).slice(0, 120)}`;
};

const ms = (seconds: unknown): string =>
  typeof seconds === 'number' && Number.isFinite(seconds) ? `${(seconds * 1000).toFixed(1)}ms` : 'n/a';

const sinkName = (id: unknown): string => {
  if (typeof id === 'string') return id || 'default';
  const type = (id as { type?: string } | null)?.type;
  return type || 'default';
};

export function createCueEngine(deps: CueEngineDeps = {}) {
  const log = deps.log ?? ((line: string) => ilog(line));
  const after = deps.after ?? ((delay: number, fn: () => void) => { setTimeout(fn, delay); });
  const getCtor = (): typeof AudioContext | null =>
    deps.Ctor !== undefined ? deps.Ctor
      : ((globalThis as any).window?.AudioContext ?? (globalThis as any).window?.webkitAudioContext ?? null);

  let ctx: AudioContext | null = null;
  let meter: AnalyserNode | null = null;

  function context(): { ctx: AudioContext; meter: AnalyserNode } {
    if (ctx && ctx.state !== 'closed' && meter) return { ctx, meter };
    const Ctor = getCtor();
    if (!Ctor) throw new Error('no AudioContext in this window');
    if (ctx) log('audio context was closed by the system: making a new one');
    const made = new Ctor();
    const node = made.createAnalyser();
    node.fftSize = 2048;
    node.connect(made.destination);
    made.addEventListener('statechange', () => log(`audio context statechange ${made.state}`));
    ctx = made;
    meter = node;
    return { ctx: made, meter: node };
  }

  /** Reads the meter while the cue plays, then logs the cue's one line. */
  function watch(name: string, c: AudioContext, m: AnalyserNode, before: string, seconds: number): void {
    const buf = new Float32Array(m.fftSize || 2048);
    let peak = 0;
    let left = Math.ceil(((LEAD_S + seconds) * 1000 + TAIL_MS) / SAMPLE_MS);
    const sample = () => {
      try {
        m.getFloatTimeDomainData(buf);
        for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
      } catch { /* the meter is a diagnostic only */ }
      if (--left > 0) { after(SAMPLE_MS, sample); return; }
      log(
        `cue ${name} state=${before}->${c.state} lead=${LEAD_S} baseLatency=${ms(c.baseLatency)}` +
        ` outputLatency=${ms((c as any).outputLatency)} sink=${sinkName((c as any).sinkId)} peak=${peak.toFixed(2)}`,
      );
    };
    after(SAMPLE_MS, sample);
  }

  /**
   * Play one cue. Synchronous for the caller: it returns at once and never
   * throws; the sound is scheduled once the context is running.
   */
  function play(name: string, build: CueBuilder): void {
    let live: { ctx: AudioContext; meter: AnalyserNode };
    try {
      live = context();
    } catch (e) {
      log(`cue ${name} FAILED ${describeError(e)}`);
      return;
    }
    const { ctx: c, meter: m } = live;
    const before = c.state;

    const schedule = () => {
      try {
        const seconds = build(c, c.currentTime + LEAD_S, m);
        watch(name, c, m, before, seconds);
      } catch (e) {
        log(`cue ${name} FAILED ${describeError(e)}`);
      }
    };

    if (c.state === 'running') { schedule(); return; }

    let done = false;
    const go = () => { if (!done) { done = true; schedule(); } };
    try {
      c.resume().then(go, (e) => { log(`cue ${name} FAILED resume: ${describeError(e)}`); go(); });
      // A resume that never settles must not swallow the cue.
      after(RESUME_WAIT_MS, go);
    } catch (e) {
      log(`cue ${name} FAILED resume: ${describeError(e)}`);
      go();
    }
  }

  return { play };
}

/** The page's engine. */
export const cueEngine = createCueEngine();
