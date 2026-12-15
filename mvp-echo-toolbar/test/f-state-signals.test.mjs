/**
 * Area F — every state has a signal. One row per user-visible state from
 * _review/full-scan/raw/S3-ux-polish.md section 1. Each row is computed from the
 * real mapping, tray and popup-label code; an empty cell fails.
 *
 * Not rows: the exe unpacking before any process exists (area G), second
 * instance and quitting (unchanged), "Switching..." (a Settings card).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TrayManager = require('../app/main/tray-manager');
const { STATES, DETAILS } = require('../app/main/tray-manager');

const {
  baselineSignal, refusalSignal, EVENT_SIGNALS, micErrorSignal, formatCountdown, hotkeyBanner,
} = await import('../app/renderer/app/state-signal.ts');
const { statusLabel, endpointStatusLabel } = await import('../app/renderer/app/engine-status-label.ts');
const { createCuePlayer } = await import('../app/renderer/app/audio/cue-player.ts');
const { createTrayFlasher } = await import('../app/renderer/app/tray-flash.ts');
const { runRecordingJob, createKeptRecording } = await import('../app/renderer/app/recording-job.ts');

function fakeTray() {
  const mgr = new TrayManager();
  const calls = { image: [], tooltip: [] };
  mgr.tray = { setImage: (i) => calls.image.push(i), setToolTip: (t) => calls.tooltip.push(t), setContextMenu() {} };
  for (const name of Object.keys(STATES)) mgr.iconCache[name] = `icon:${name}`;
  return { mgr, calls, tooltip: () => calls.tooltip.at(-1), image: () => calls.image.at(-1) };
}

const rec = (status, extra = {}) => ({
  rev: 1, engine: 'webgpu', modelId: 'webgpu-parakeet-0.6b', status, reason: null,
  gpu: status === 'unusable' ? 'unusable' : 'usable', ...extra,
});
const downloading = rec('downloading', { progress: { pct: 47, loaded: 47, total: 100 } });
const failedNet = rec('failed', { failure: { kind: 'transport', phase: 'fetch' } });
const failedGpu = rec('failed', { failure: { kind: 'capability', phase: 'warmup' } });
const ready = rec('ready');

/** A row: what the tray shows, what the popup says, what is heard. */
const row = (signal, popup, record = ready) => {
  const t = fakeTray();
  t.mgr.state = 'quit'; // force the image to be written
  t.mgr.setState(signal.tray, signal.detail);
  return {
    tray: signal.tray, tooltip: t.tooltip(), popup: popup ?? statusLabel(record).label,
    sound: signal.cue === null ? 'none' : signal.cue,
  };
};
const base = (record) => row(baselineSignal(record), null, record);
const press = (record) => row(refusalSignal(record), null, record);
const event = (name) => row(EVENT_SIGNALS[name]);
const main = (state, detail, popup) => row({ tray: state, detail, cue: null }, popup, null);

const MATRIX = {
  'engine starting': main('starting', undefined),
  'model downloading': base(downloading),
  'model loading': base(rec('loading')),
  'model not yet reported': base(rec('unknown')),
  'download failed': base(failedNet),
  'load failed': base(failedGpu),
  'GPU unusable': base(rec('unusable', { reason: 'GPU unavailable on this system' })),
  'ready (GPU)': base(ready),
  'ready (CPU)': base({ ...rec('unknown'), engine: 'local', modelId: 'local-fast' }),
  'press while loading': press(rec('loading')),
  'press while downloading': press(downloading),
  'press after a failed download': press(failedNet),
  'press after a failed load': press(failedGpu),
  'press while GPU unusable': press(rec('unusable')),
  'recording, mic not yet live': event('recording'),
  'recording, mic live': event('micLive'),
  'recording past 9 minutes': row(EVENT_SIGNALS.countdownWarning, formatCountdown(60)),
  processing: event('processing'),
  'press while processing': event('busyProcessing'),
  'press while the mic is opening': event('busyStarting'),
  'copied': event('delivered'),
  'copy failed': event('copyFailed'),
  'nothing heard': event('nothingHeard'),
  'mic was muted': event('micMuted'),
  'transcription failed': event('transcriptionFailed'),
  'processing timed out': event('timedOut'),
  'stop timed out': event('stopTimedOut'),
  'mic start timed out': event('startTimedOut'),
  'mic blocked': row(micErrorSignal({ name: 'NotAllowedError' })),
  'no mic': row(micErrorSignal({ name: 'NotFoundError' })),
  'mic busy': row(micErrorSignal({ name: 'NotReadableError' })),
  'mic failed otherwise': row(micErrorSignal(new Error('secret internal text'))),
  'mic lost, recording lost': event('micLost'),
  'mic lost, salvaged': event('micSalvaged'),
  'mic delivered nothing': event('micSilent'),
  'no audio captured': event('noAudio'),
  'GPU lost while idle': base(rec('loading')),
  'GPU gone at stop': event('gpuGoneAtStop'),
  'retry needs the GPU': event('retryNeedsGpu'),
  'retry while CPU is selected': event('retryNeedsGpuSelected'),
  'retry with no GPU load under way': event('retryGpuNotLoading'),
  'retry with an unusable GPU': event('retryGpuUnavailable'),
  'retry once presses no longer load the GPU': event('retryGpuExhausted'),
  'load failed, presses no longer load': row(baselineSignal(failedGpu, false), statusLabel(failedGpu).label),
  'press once presses no longer load': row(refusalSignal(failedNet, false), statusLabel(failedNet).label),
  'audio interrupted': row(micErrorSignal({ name: 'AudioInterruptedError' })),
  'hotkey not registered': (() => {
    const t = fakeTray();
    t.mgr.setHotkeyProblem('Ctrl+Alt+Z');
    return { tray: 'ready', tooltip: t.tooltip(), popup: hotkeyBanner({ label: 'Ctrl+Alt+Z', registered: false }), sound: 'none' };
  })(),
  'startup failed': main('error', DETAILS.startupFailed),
  'recording unavailable': main('error', DETAILS.captureLost),
  'server unreachable at test': {
    tray: 'unchanged', tooltip: 'unchanged',
    popup: endpointStatusLabel({ url: 'http://x', probe: { ok: false } }).label, sound: 'none',
  },
};

describe('state matrix', () => {
  for (const [name, cells] of Object.entries(MATRIX)) {
    test(name, () => {
      for (const [column, value] of Object.entries(cells)) {
        assert.ok(typeof value === 'string' && value.trim(), `empty cell: ${name} / ${column}`);
      }
      assert.ok(cells.tooltip.length <= 127, `Windows truncates: ${cells.tooltip}`);
      if (!name.startsWith('ready')) assert.doesNotMatch(cells.tooltip, /\bReady\b/, 'claims Ready');
      assert.notStrictEqual(cells.tooltip, 'MVP-Echo - Error', 'an error needs a reason');
      assert.doesNotMatch(cells.tooltip + cells.popup, /secret internal text/);
    });
  }

  test('every event signal has a row', () => {
    const rows = Object.values(MATRIX).map((r) => `${r.tray}|${r.sound}`);
    for (const [name, s] of Object.entries(EVENT_SIGNALS)) {
      assert.ok(STATES[s.tray], `${name} uses an unknown tray state`);
      assert.ok(rows.includes(`${s.tray}|${s.cue ?? 'none'}`), `${name} has no row`);
    }
  });

  test('every refusal and every failure is audible', () => {
    for (const [name, cells] of Object.entries(MATRIX)) {
      if (/^press (while (loading|down|GPU|processing)|after)/.test(name)
        || /nothing heard|muted|failed$|timed out|blocked|no mic|mic busy|mic lost|delivered nothing|no audio|gone at stop/.test(name)) {
        if (/^(download|load|startup) failed$/.test(name)) continue; // states, not events
        assert.notStrictEqual(cells.sound, 'none', name);
      }
    }
  });
});

describe('the tray keeps showing the truth', () => {
  test('"show the baseline" and the done revert go to the baseline, not to Ready', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fakeTray();
    f.mgr.setBaseline('loading');
    f.mgr.setState('done');
    t.mock.timers.tick(3000);
    assert.strictEqual(f.mgr.state, 'loading');
    f.mgr.setState('starting');
    f.mgr.showBaseline();
    assert.strictEqual(f.mgr.state, 'loading');
    f.mgr.resetBaseline();
    f.mgr.showBaseline();
    assert.strictEqual(f.mgr.state, 'ready');
  });

  test('an unchanged rendering touches the OS no further', () => {
    const f = fakeTray();
    f.mgr.setBaseline('loading');
    const n = [f.calls.image.length, f.calls.tooltip.length];
    f.mgr.setBaseline('loading');
    f.mgr.showBaseline();
    assert.deepStrictEqual([f.calls.image.length, f.calls.tooltip.length], n);
  });

  test('a dead hotkey is never advertised, and recovery restores Ready', () => {
    const f = fakeTray();
    f.mgr.setHotkeyProblem('Ctrl+Alt+Z');
    assert.match(f.tooltip(), /not working/);
    assert.strictEqual(f.image(), 'icon:error');
    f.mgr.setState('recording');
    f.mgr.showBaseline();
    assert.match(f.tooltip(), /not working/);
    f.mgr.setHotkeyProblem(null);
    assert.match(f.tooltip(), /Ready/);
    assert.strictEqual(f.image(), 'icon:ready');
  });

  test('a flash reverts to the baseline as it is WHEN it reverts', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const paints = [];
    let current = { tray: 'ready' };
    const flash = createTrayFlasher({ setState: (...a) => paints.push(a), baseline: () => current });
    flash('error', { detail: 'why', afterMs: 6000 });
    current = { tray: 'failed', detail: 'f' };
    t.mock.timers.tick(5999);
    assert.deepStrictEqual(paints, [['error', 'why', false]]);
    t.mock.timers.tick(1);
    assert.deepStrictEqual(paints.at(-1), ['failed', 'f', true]);
  });
});

describe('cues', () => {
  const setup = () => {
    const played = [];
    const clock = { t: 0 };
    const sound = (name) => ({ ms: 1000, play: () => played.push(name) });
    const play = createCuePlayer(
      Object.fromEntries(['live', 'done', 'warn', 'refused', 'nothing'].map((n) => [n, sound(n)])), () => clock.t,
    );
    return { played, clock, play };
  };

  test('the new cues never stack on a cue still playing', () => {
    const { played, clock, play } = setup();
    play('refused'); play('refused'); play('nothing');
    clock.t = 1000;
    play('nothing');
    assert.deepStrictEqual(played, ['refused', 'nothing']);
  });

  test('the older cues always play: the completion bell means "on your clipboard"', () => {
    const { played, play } = setup();
    play('warn'); play('done'); play(null);
    assert.deepStrictEqual(played, ['warn', 'done']);
  });

  test('a muted cue does not swallow the notice that follows it', () => {
    const played = [];
    const silent = { ms: 1000, play: () => false };
    const loud = (name) => ({ ms: 1000, play: () => { played.push(name); } });
    const play = createCuePlayer(
      { live: loud('live'), done: silent, countdown: silent, warn: loud('warn'), refused: loud('refused'), nothing: loud('nothing') },
      () => 0,
    );
    play('done'); play('countdown'); play('refused');
    assert.deepStrictEqual(played, ['refused']);
  });
});

describe('UX-03 — nothing heard leaves the clipboard alone', () => {
  test('no clipboard write, and the cue is its own, not the completion bell', async () => {
    let copies = 0;
    const out = await runRecordingJob(
      { plan: { modelId: 'local-fast' }, language: '', durationSec: 3, mutedMs: 0, webm: new Uint8Array(1) },
      {
        kept: createKeptRecording({ onChange() {} }), isStale: () => false, isOrchestratorReady: () => true,
        processAudio: async () => ({ success: true, text: '  ' }), copyToClipboard: async () => { copies++; },
        onTimeout() {},
      },
    );
    assert.strictEqual(out.status, 'empty');
    assert.strictEqual(copies, 0);
    assert.strictEqual(EVENT_SIGNALS.nothingHeard.cue, 'nothing');
  });
});

describe('UX-15 — countdown', () => {
  test('the first second reads 1:00, not 0:00', () => {
    assert.deepStrictEqual([60, 59, 10, 0, -1].map(formatCountdown), ['1:00', '0:59', '0:10', '0:00', '0:00']);
  });
});
