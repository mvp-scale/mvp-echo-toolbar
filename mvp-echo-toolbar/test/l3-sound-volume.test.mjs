/**
 * The cues, as the REAL cue modules build their audio graph (through the one cue engine).
 * The volume/mute control is gone: every cue plays, to the speakers through a pass-through
 * level meter and no gain stage, at its fixed level, whatever an old config or an old push says.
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
    this.state = 'running';
    this.baseLatency = 0.01;
    this.outputLatency = 0.03;
    this.sinkId = '';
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
  createAnalyser() {
    const a = this.node('analyser');
    a.getFloatTimeDomainData = (buf) => { buf[0] = 0.05; };
    return a;
  }
  addEventListener() {}
  resume() { return Promise.resolve(); }
  close() { throw new Error('the cue engine must never close its context'); }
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

const { LEAD_S } = await import('../app/renderer/app/audio/cue-engine.ts');

const CUES = {
  start: playStartSound,
  done: playCompletionSound,
  warn: warning.playWarningSound,
  refused: playRefusedSound,
  nothing: playNothingHeardSound,
};

/** Plays one cue on the shared context; returns [ctx] with only this cue's events and nodes. */
function play(fn) {
  const warnings = [];
  const original = { warn: console.warn, info: console.info, error: console.error };
  console.warn = (...a) => warnings.push(a.join(' '));
  console.error = (...a) => warnings.push(a.join(' '));
  console.info = (...a) => { if (/FAILED/.test(a.join(' '))) warnings.push(a.join(' ')); };
  const ctx = contexts[0];
  if (ctx) { ctx.events.length = 0; }
  const nodesBefore = ctx ? ctx.nodes.length : 0;
  try { fn(); } finally { Object.assign(console, original); }
  assert.deepStrictEqual(warnings, [], 'the cue did not fail');
  const made = contexts[0];
  made.cueNodes = made.nodes.slice(nodesBefore || made.nodes.findIndex((n) => n.kind !== 'analyser'));
  return [made];
}

/** The level meter is the only node wired to the speakers; the cue's own gains feed the meter. */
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
      assert.deepStrictEqual(out.map((n) => n.kind), ['analyser'], `${name}: only the pass-through meter feeds the speakers`);
      const gainsAfterMeter = out.some((n) => n.kind === 'analyser' && n.to.some((t) => t.kind === 'gain'));
      assert.strictEqual(gainsAfterMeter, false, `${name} has no master gain stage`);
      const shifted = levels(ctx).map(([v, t]) => [v, Math.round((t - LEAD_S) * 1e6) / 1e6]);
      assert.deepStrictEqual(shifted, ORIGINAL_LEVELS[name], `${name}: levels and times (after the ${LEAD_S}s lead)`);
    }
  });

  test('a previously saved volume of 0 and mute cannot silence or attenuate: nothing is read or subscribed', async () => {
    await settle();
    assert.deepStrictEqual(subscribed, [], 'no sound-settings subscription');
    assert.deepStrictEqual(asked, [], 'the cue modules never ask for a saved volume');
    assert.ok(play(playCompletionSound)[0].events.length > 0, 'the done sound still plays');
    assert.ok(play(() => warning.playWarningSound())[0].events.length > 0, 'the countdown warning still plays');
  });

  test('the volume module and the old Settings control are gone', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    assert.strictEqual(existsSync(new URL('../app/renderer/app/audio/sound-volume.ts', import.meta.url)), false);
    const panel = readFileSync(new URL('../app/renderer/app/components/SettingsPanel.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(panel, /soundVolume|soundMuted|Sound volume|Mute done/);
  });
});
