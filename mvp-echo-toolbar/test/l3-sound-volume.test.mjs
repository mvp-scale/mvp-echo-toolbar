/**
 * UX-12 — sound volume and mute, as the REAL cue modules build their audio graph.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';

/** Every AudioContext made, with every connection and gain automation. */
const contexts = [];
class FakeParam {
  constructor(log, name) { this.log = log; this.name = name; this.value = 1; }
  setValueAtTime(v, t) { this.log.push([this.name, 'set', v, t]); }
  exponentialRampToValueAtTime(v, t) {
    // The real one throws on a target of zero.
    if (!(v > 0)) throw new RangeError('exponential ramp to a non-positive value');
    this.log.push([this.name, 'ramp', v, t]);
  }
}
class FakeAudioContext {
  constructor() {
    this.currentTime = 0;
    this.events = [];
    this.nodes = [];
    this.destination = { kind: 'destination' };
    contexts.push(this);
  }
  node(kind) {
    const node = { kind, to: [], start: (t) => this.events.push([kind, 'start', t]), stop: (t) => this.events.push([kind, 'stop', t]) };
    node.connect = (target) => node.to.push(target);
    node.gain = new FakeParam(this.events, 'gain');
    node.frequency = new FakeParam(this.events, 'freq');
    this.nodes.push(node);
    return node;
  }
  createOscillator() { return this.node('osc'); }
  createGain() { return this.node('gain'); }
  close() {}
}

/** The page as the preload leaves it: set BEFORE the modules load. */
let push = null;
let answerConfig;
const asked = [];
globalThis.window = {
  AudioContext: FakeAudioContext,
  electronAPI: { onSoundSettings: (fn) => { push = fn; return () => {}; } },
  electron: {
    ipcRenderer: {
      invoke: (channel) => { asked.push(channel); return new Promise((r) => { answerConfig = r; }); },
    },
  },
};

const { playCompletionSound } = await import('../app/renderer/app/audio/completion-sound.ts');
const { playStartSound } = await import('../app/renderer/app/audio/start-sound.ts');
const { playRefusedSound, playNothingHeardSound } = await import('../app/renderer/app/audio/notice-sounds.ts');
const warning = await import('../app/renderer/app/audio/warning-sound.ts');

const CUES = {
  start: playStartSound,
  done: playCompletionSound,
  warn: warning.playWarningSound,
  refused: playRefusedSound,
  nothing: playNothingHeardSound,
};

function play(fn) {
  const before = contexts.length;
  const warnings = [];
  const original = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  try { fn(); } finally { console.warn = original; }
  assert.deepStrictEqual(warnings, [], 'the cue did not fail');
  return contexts.slice(before);
}

/** Nodes wired straight to the speakers. */
const toSpeakers = (ctx) => ctx.nodes.filter((n) => n.to.includes(ctx.destination));
const settle = () => new Promise((r) => setImmediate(r));

/** Timing and shape of a cue: everything except how loud the master is. */
const shape = (ctx) => JSON.stringify(ctx.events);

let todays = {};

/** [level, time] of every gain step, as the app sounded before volume existed. */
const ORIGINAL_LEVELS = {
  start: [[0.0001, 0], [0.07, 0.012], [0.02, 0.085], [0.07, 0.092], [0.0001, 0.2]],
  done: [[0.08, 0], [0.001, 0.5]],
  warn: [[30, 0], [0.12, 0], [0.12, 0.8], [0.001, 1.2]],
  refused: [[0.1, 0], [0.001, 0.15]],
  nothing: [[0.07, 0], [0.001, 0.16], [0.07, 0.18], [0.001, 0.36]],
};
const levels = (ctx) => ctx.events.filter(([n]) => n === 'gain').map(([, , v, t]) => [v, t]);

describe('UX-12 — sound volume and mute', () => {
  test('before anything is known, every cue is wired as it always was', () => {
    for (const [name, fn] of Object.entries(CUES)) {
      const [ctx] = play(fn);
      assert.ok(ctx, `${name} plays`);
      const out = toSpeakers(ctx);
      assert.ok(out.length > 0, name);
      // No master node: nothing that reaches the speakers is fed by another gain.
      const fedByGain = ctx.nodes.some((n) => n.kind === 'gain' && n.to.some((t) => out.includes(t)));
      assert.strictEqual(fedByGain, false, `${name} has no extra gain stage by default`);
      assert.deepStrictEqual(levels(ctx), ORIGINAL_LEVELS[name], `${name}: today's levels and times`);
      todays[name] = { shape: shape(ctx), nodes: ctx.nodes.length };
    }
  });

  test('the saved setting is asked for once, as the page loads', () => {
    assert.deepStrictEqual(asked, ['app-config:get']);
  });

  test('half volume adds one master gain of 0.5 and leaves timing and envelopes alone', () => {
    push({ soundVolume: 50, soundMuted: false });
    for (const [name, fn] of Object.entries(CUES)) {
      const [ctx] = play(fn);
      const out = toSpeakers(ctx);
      assert.ok(out.length > 0, name);
      for (const master of out) {
        assert.strictEqual(master.kind, 'gain', name);
        assert.strictEqual(master.gain.value, 0.5, name);
      }
      assert.strictEqual(shape(ctx), todays[name].shape, `${name}: same notes, times and levels before the master`);
    }
  });

  /** The master level, or 1 when the cue is wired straight to the speakers. */
  const loudness = (ctx) => {
    const out = toSpeakers(ctx);
    return out[0].kind === 'gain' && ctx.nodes.some((n) => n.to.includes(out[0])) && out.length === 1
      && out[0].gain.value !== 1 ? out[0].gain.value : 1;
  };
  /** Cues that are the only sign of something. */
  const ESSENTIAL = ['start', 'warn', 'refused', 'nothing'];
  const OPTIONAL = { done: playCompletionSound, countdown: () => warning.playWarningSound(true) };

  test('mute silences only the done sound and the countdown warning', () => {
    push({ soundVolume: 50, soundMuted: true });
    for (const [name, fn] of Object.entries(OPTIONAL)) assert.strictEqual(play(fn).length, 0, name);
    for (const name of ESSENTIAL) {
      const [ctx] = play(CUES[name]);
      assert.ok(ctx, `${name} still plays while muted`);
      assert.strictEqual(loudness(ctx), 0.5, `${name} at the kept volume`);
      assert.strictEqual(shape(ctx), todays[name].shape, name);
    }
  });

  test('muted at full volume, the start chirp is exactly today\'s', () => {
    push({ soundVolume: 100, soundMuted: true });
    const [ctx] = play(playStartSound);
    assert.strictEqual(ctx.nodes.length, todays.start.nodes);
    assert.strictEqual(shape(ctx), todays.start.shape);
  });

  test('volume never takes an essential cue below the minimum; the extras follow it down', () => {
    for (const [saved, expected] of [[0, 0.25], [10, 0.25], [25, 0.25], [75, 0.75]]) {
      push({ soundVolume: saved, soundMuted: false });
      for (const name of ESSENTIAL) {
        const [ctx] = play(CUES[name]);
        assert.ok(ctx, `${name} at ${saved}`);
        assert.strictEqual(loudness(ctx), expected, `${name} at ${saved}`);
      }
      for (const [name, fn] of Object.entries(OPTIONAL)) {
        const made = play(fn);
        if (saved === 0) assert.strictEqual(made.length, 0, `${name} at 0`);
        else assert.strictEqual(loudness(made[0]), saved / 100, `${name} at ${saved}`);
      }
    }
  });

  test('full volume is exactly the original graph again', () => {
    push({ soundVolume: 100, soundMuted: false });
    for (const [name, fn] of Object.entries(CUES)) {
      const [ctx] = play(fn);
      assert.strictEqual(ctx.nodes.length, todays[name].nodes, name);
      assert.strictEqual(shape(ctx), todays[name].shape, name);
    }
  });

  test('a slow first answer does not undo a newer change', async () => {
    push({ soundVolume: 100, soundMuted: true });
    answerConfig({ soundVolume: 100, soundMuted: false });
    await settle();
    assert.strictEqual(play(playCompletionSound).length, 0, 'still muted');
  });

  test('unusable values are ignored', () => {
    push({ soundVolume: 50, soundMuted: false });
    for (const bad of [null, undefined, {}, { soundVolume: 'loud' }, { soundVolume: 900 }, { soundVolume: -1 }, { soundMuted: 'yes' }]) {
      push(bad);
      const [ctx] = play(playStartSound);
      assert.strictEqual(toSpeakers(ctx)[0].gain.value, 0.5, JSON.stringify(bad));
    }
  });

  test('the first answer applies when nothing newer arrived (a fresh page)', async () => {
    const fresh = await import('../app/renderer/app/audio/sound-volume.ts');
    let answer;
    fresh.subscribeSoundSettings({
      electron: { ipcRenderer: { invoke: () => new Promise((r) => { answer = r; }) } },
    });
    answer({ soundVolume: 100, soundMuted: true });
    await settle();
    assert.strictEqual(play(playCompletionSound).length, 0);
  });
});
