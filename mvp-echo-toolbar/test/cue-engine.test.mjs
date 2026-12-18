/**
 * The cue engine: ONE long-lived AudioContext, resumed before every cue, every
 * sound scheduled LEAD_S after "now", one log line per cue. A fake AudioContext
 * and a manual timer queue stand in for the browser; nothing here proves what a
 * Windows headset plays.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

globalThis.__sig = await import('../app/renderer/app/state-signal.ts');
const { createCueEngine, LEAD_S } = await import('../app/renderer/app/audio/cue-engine.ts');

function makeRig({ startState = 'suspended', resume = 'ok', peakSample = 0.07, throwOnNew = false } = {}) {
  const made = [];
  class FakeAudioContext {
    constructor() {
      if (throwOnNew) throw new Error('NotSupportedError: too many contexts');
      this.state = startState;
      this.currentTime = 1.5;
      this.baseLatency = 0.01;
      this.outputLatency = 0.032;
      this.sinkId = '';
      this.destination = { kind: 'destination' };
      this.resumeCalls = 0;
      this.listeners = [];
      this.nodes = [];
      made.push(this);
    }
    addEventListener(type, fn) { if (type === 'statechange') this.listeners.push(fn); }
    setState(s) { this.state = s; this.listeners.forEach((fn) => fn()); }
    resume() {
      this.resumeCalls++;
      if (resume === 'reject') return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
      return Promise.resolve().then(() => { this.setState('running'); });
    }
    createAnalyser() {
      const a = { kind: 'analyser', fftSize: 0, to: [], connect: (t) => a.to.push(t),
        getFloatTimeDomainData: (buf) => { buf[0] = -peakSample; buf[1] = peakSample / 2; } };
      this.nodes.push(a);
      return a;
    }
    createOscillator() {
      const o = { kind: 'osc', starts: [], stops: [], to: [], connect: (t) => o.to.push(t),
        disconnect() {}, start: (t) => o.starts.push(t), stop: (t) => o.stops.push(t) };
      this.nodes.push(o);
      return o;
    }
    createGain() {
      const p = () => ({ setValueAtTime() {}, exponentialRampToValueAtTime() {} });
      const g = { kind: 'gain', gain: p(), to: [], connect: (t) => g.to.push(t), disconnect() {} };
      this.nodes.push(g);
      return g;
    }
  }
  const lines = [];
  const timers = [];
  const engine = createCueEngine({
    Ctor: FakeAudioContext,
    log: (l) => lines.push(l),
    after: (ms, fn) => { timers.push({ ms, fn }); },
  });
  const flushTimers = () => { while (timers.length) timers.shift().fn(); };
  const tick = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  return { engine, made, lines, flushTimers, tick };
}

/** One tone, 0.2 s, like a tiny cue. */
const tone = (ctx, t, out) => {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(out);
  osc.start(t);
  osc.stop(t + 0.2);
  return 0.2;
};

describe('cue engine', () => {
  test('one AudioContext is created once and reused for every cue', async () => {
    const { engine, made, tick } = makeRig({ startState: 'running' });
    engine.play('a', tone); engine.play('b', tone); engine.play('c', tone);
    await tick();
    assert.strictEqual(made.length, 1);
  });

  test('a suspended context is resumed, and the cue still plays after resume resolves', async () => {
    const { engine, made, tick } = makeRig({ startState: 'suspended' });
    engine.play('start', tone);
    const [ctx] = made;
    assert.strictEqual(ctx.resumeCalls, 1, 'resume called');
    assert.strictEqual(ctx.nodes.filter((n) => n.kind === 'osc').length, 0, 'not scheduled before resume resolves');
    await tick();
    const osc = ctx.nodes.find((n) => n.kind === 'osc');
    assert.ok(osc, 'the cue was scheduled after resume');
    assert.strictEqual(osc.starts.length, 1);
  });

  test('a running context is not resumed again', async () => {
    const { engine, made, tick } = makeRig({ startState: 'running' });
    engine.play('a', tone);
    await tick();
    assert.strictEqual(made[0].resumeCalls, 0);
  });

  test('every cue is scheduled exactly LEAD_S after the context clock', async () => {
    assert.strictEqual(LEAD_S, 0.12);
    const { engine, made, tick } = makeRig({ startState: 'running' });
    engine.play('a', tone);
    await tick();
    const osc = made[0].nodes.find((n) => n.kind === 'osc');
    assert.strictEqual(osc.starts[0], made[0].currentTime + LEAD_S);
  });

  test('a rejected resume logs FAILED, still schedules the cue, and does not throw', async () => {
    const { engine, made, lines, tick } = makeRig({ startState: 'suspended', resume: 'reject' });
    assert.doesNotThrow(() => engine.play('done', tone));
    await tick();
    assert.ok(lines.some((l) => /^cue done FAILED resume: NotAllowedError/.test(l)), lines.join('\n'));
    assert.ok(made[0].nodes.some((n) => n.kind === 'osc'), 'the cue is not dropped');
  });

  test('a context that cannot be created logs FAILED and does not throw', async () => {
    const { engine, lines } = makeRig({ throwOnNew: true });
    assert.doesNotThrow(() => engine.play('done', tone));
    assert.ok(lines.some((l) => /^cue done FAILED /.test(l)), lines.join('\n'));
  });

  test('a builder that throws logs FAILED and does not throw', async () => {
    const { engine, lines, tick } = makeRig({ startState: 'running' });
    assert.doesNotThrow(() => engine.play('done', () => { throw new Error('bad ramp'); }));
    await tick();
    assert.ok(lines.some((l) => /^cue done FAILED Error: bad ramp/.test(l)), lines.join('\n'));
  });

  test('state changes are logged', async () => {
    const { engine, made, lines, tick } = makeRig({ startState: 'suspended' });
    engine.play('a', tone);
    await tick();
    assert.ok(lines.includes('audio context statechange running'), lines.join('\n'));
    made[0].setState('interrupted');
    assert.ok(lines.includes('audio context statechange interrupted'));
  });

  test('a closed context is replaced by a new one', async () => {
    const { engine, made, tick } = makeRig({ startState: 'running' });
    engine.play('a', tone);
    await tick();
    made[0].state = 'closed';
    engine.play('b', tone);
    await tick();
    assert.strictEqual(made.length, 2);
  });

  test('one log line per cue, with the fields and the peak the meter saw', async () => {
    const { engine, lines, flushTimers, tick } = makeRig({ startState: 'suspended', peakSample: 0.07 });
    engine.play('live', tone);
    await tick();
    flushTimers();
    const cueLines = lines.filter((l) => l.startsWith('cue '));
    assert.strictEqual(cueLines.length, 1, lines.join('\n'));
    assert.match(cueLines[0],
      /^cue live state=suspended->running lead=0\.12 baseLatency=10(\.0)?ms outputLatency=32(\.0)?ms sink=default peak=0\.07$/);
  });

  test('a silent graph reports peak=0.00 (the clock did not render)', async () => {
    const { engine, lines, flushTimers, tick } = makeRig({ startState: 'running', peakSample: 0 });
    engine.play('live', tone);
    await tick();
    flushTimers();
    assert.match(lines.find((l) => l.startsWith('cue ')), /peak=0\.00$/);
  });

  test('the cues go through the level meter to the speakers, with no gain stage between', async () => {
    const { engine, made, tick } = makeRig({ startState: 'running' });
    engine.play('a', tone);
    await tick();
    const ctx = made[0];
    const meter = ctx.nodes.find((n) => n.kind === 'analyser');
    assert.deepStrictEqual(meter.to, [ctx.destination]);
    const gain = ctx.nodes.find((n) => n.kind === 'gain');
    assert.deepStrictEqual(gain.to, [meter]);
  });
});

describe('two-sound rule', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

  test('the cue table has no liveStop cue and no live-stop sound', () => {
    const sig = read('../app/renderer/app/state-signal.ts');
    const cap = read('../app/renderer/app/CaptureApp.tsx');
    const notice = read('../app/renderer/app/audio/notice-sounds.ts');
    assert.doesNotMatch(sig + cap + notice, /\bliveStop\b|playLiveStopSound/);
  });

  test('the cue table maps the chirp to live and the ding to done, once each', () => {
    const cap = read('../app/renderer/app/CaptureApp.tsx');
    assert.match(cap, /live: \{ ms: \d+, play: playStartSound \}/);
    assert.match(cap, /done: \{ ms: \d+, play: playCompletionSound \}/);
    assert.strictEqual((cap.match(/play: playCompletionSound/g) || []).length, 1);
    assert.strictEqual((cap.match(/play: playStartSound/g) || []).length, 1);
  });

  test('live stop plays the done ding through the same cue table; recorded delivery still uses the done cue', () => {
    const cap = read('../app/renderer/app/CaptureApp.tsx');
    assert.match(cap, /stopCue: \(\) => playCue\('done'\)/);
    const { EVENT_SIGNALS } = globalThis.__sig;
    assert.strictEqual(EVENT_SIGNALS.delivered.cue, 'done');
    const live = read('../app/renderer/app/live/use-live-transcribe.ts');
    assert.match(live, /\{ \.\.\.EVENT_SIGNALS\.delivered, cue: null \}/);
  });

  test('every cue module goes through the engine, none builds its own context', () => {
    for (const f of ['start-sound', 'completion-sound', 'notice-sounds', 'warning-sound']) {
      const src = read(`../app/renderer/app/audio/${f}.ts`);
      assert.doesNotMatch(src, /new \(?window\.AudioContext|new AudioContext/, f);
      assert.doesNotMatch(src, /\.close\(\)/, f);
      assert.match(src, /cue-engine/, f);
    }
  });
});
