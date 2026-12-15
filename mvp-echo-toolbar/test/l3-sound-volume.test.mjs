/**
 * The cues, as the REAL cue modules build their audio graph. The volume/mute control
 * is gone: every cue plays, straight to the speakers, at its fixed level, whatever an
 * old config or an old push says.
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

/** The page as the preload leaves it, with an OLD saved mute at zero volume waiting to be read. */
const subscribed = [];
const asked = [];
globalThis.window = {
  AudioContext: FakeAudioContext,
  electronAPI: { onSoundSettings: (fn) => { subscribed.push(fn); return () => {}; } },
  electron: {
    ipcRenderer: {
      invoke: (channel) => { asked.push(channel); return Promise.resolve({ soundVolume: 0, soundMuted: true }); },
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

/** [level, time] of every gain step: the cues as they have always sounded. */
const ORIGINAL_LEVELS = {
  start: [[0.0001, 0], [0.07, 0.012], [0.02, 0.085], [0.07, 0.092], [0.0001, 0.2]],
  done: [[0.08, 0], [0.001, 0.5]],
  warn: [[30, 0], [0.12, 0], [0.12, 0.8], [0.001, 1.2]],
  refused: [[0.1, 0], [0.001, 0.15]],
  nothing: [[0.07, 0], [0.001, 0.16], [0.07, 0.18], [0.001, 0.36]],
};
const levels = (ctx) => ctx.events.filter(([n]) => n === 'gain').map(([, , v, t]) => [v, t]);

describe('cues: no volume or mute control', () => {
  test('every cue plays, wired straight to the speakers, at its original levels and times', async () => {
    await settle();
    for (const [name, fn] of Object.entries(CUES)) {
      const [ctx] = play(fn);
      assert.ok(ctx, `${name} plays`);
      const out = toSpeakers(ctx);
      assert.ok(out.length > 0, name);
      const fedByGain = ctx.nodes.some((n) => n.kind === 'gain' && n.to.some((t) => out.includes(t)));
      assert.strictEqual(fedByGain, false, `${name} has no master gain stage`);
      assert.deepStrictEqual(levels(ctx), ORIGINAL_LEVELS[name], `${name}: levels and times`);
    }
  });

  test('a previously saved volume of 0 and mute cannot silence or attenuate: nothing is read or subscribed', async () => {
    await settle();
    assert.deepStrictEqual(subscribed, [], 'no sound-settings subscription');
    assert.deepStrictEqual(asked, [], 'the cue modules never ask for a saved volume');
    assert.strictEqual(play(playCompletionSound).length, 1, 'the done sound still plays');
    assert.strictEqual(play(() => warning.playWarningSound()).length, 1, 'the countdown warning still plays');
  });

  test('the volume module and the old Settings control are gone', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    assert.strictEqual(existsSync(new URL('../app/renderer/app/audio/sound-volume.ts', import.meta.url)), false);
    const panel = readFileSync(new URL('../app/renderer/app/components/SettingsPanel.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(panel, /soundVolume|soundMuted|Sound volume|Mute done/);
  });
});
