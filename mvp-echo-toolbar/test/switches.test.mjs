/**
 * TODO 12 — every unproven on-by-default automatic behaviour has an off switch.
 * The table, how it reaches the renderer, and each renderer switch both ways.
 * (Main-process switches are in d-main-lifecycle and download-stall.)
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import Module, { createRequire } from 'node:module';
import fs from 'node:fs';
import { FakeWorker, stubBrowserStorage } from '../testkit/fake-worker.mjs';

const store = stubBrowserStorage();
const require = createRequire(import.meta.url);

const { createBoundedInit } = await import('../app/renderer/app/init-gate.ts');
const { handleModelLost } = await import('../app/renderer/app/init-wiring.ts');
const D = await import('../app/renderer/app/deadlines.ts');
const { InferenceOrchestrator, MAX_TRANSCRIBE_ERRORS } = await import('../app/renderer/app/webgpu/inference-orchestrator.ts');
const { commitModelCache } = await import('../app/renderer/app/webgpu/model-cache.ts');

const table = () => require('../app/main/switches');

afterEach(() => { delete globalThis.window; delete globalThis.indexedDB; });
const turnOff = (...names) => { globalThis.window = { electronAPI: { switchesOff: names } }; };
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const quiet = async (fn) => {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, saved); }
};

describe('the table', () => {
  test('everything is on with no flag and no env var', () => {
    assert.deepStrictEqual(table().switchesOff([], {}), []);
  });

  test('each switch has its own flag and env var, and each turns off only itself', () => {
    const { SWITCHES, switchesOff } = table();
    const names = Object.keys(SWITCHES);
    const all = Object.values(SWITCHES);
    assert.strictEqual(new Set(all.map((s) => s.flag)).size, names.length);
    assert.strictEqual(new Set(all.map((s) => s.env)).size, names.length);
    for (const name of names) {
      const { flag, env, off } = SWITCHES[name];
      assert.match(flag, /^--no-[a-z-]+$/);
      assert.match(env, /^MVP_NO_[A-Z_]+$/);
      assert.ok(off, name);
      assert.deepStrictEqual(switchesOff([flag], {}), [name]);
      assert.deepStrictEqual(switchesOff([], { [env]: '1' }), [name]);
    }
  });

  test('the master flag or env var turns all of them off', () => {
    const { SWITCHES, ALL_OFF, switchesOff } = table();
    assert.deepStrictEqual(switchesOff([ALL_OFF.flag], {}), Object.keys(SWITCHES));
    assert.deepStrictEqual(switchesOff([], { [ALL_OFF.env]: '1' }), Object.keys(SWITCHES));
  });

  test('an unknown name throws, so a typo cannot read as "on"', () => {
    assert.throws(() => table().switchOn('nope', [], {}), /unknown switch/);
  });

  test('every name the app asks about is in the table', () => {
    const root = new URL('../app/', import.meta.url);
    const asked = fs.readdirSync(root, { recursive: true })
      .filter((f) => /\.(js|ts|tsx)$/.test(f))
      .flatMap((f) => [...fs.readFileSync(new URL(f, root), 'utf8').matchAll(/switchOn\('(\w+)'/g)].map((m) => m[1]));
    const known = Object.keys(table().SWITCHES);
    assert.deepStrictEqual(asked.filter((n) => !known.includes(n)), []);
    assert.deepStrictEqual(known.filter((n) => !asked.includes(n)), [], 'a switch nothing reads does nothing');
  });

  // _review/ is stripped from main (.dev-only), where the gate also runs.
  const DOC = new URL('../_review/full-scan/switches.md', import.meta.url);
  test('the written table lists every switch', { skip: !fs.existsSync(DOC) }, () => {
    const doc = fs.readFileSync(DOC, 'utf8');
    const { SWITCHES, ALL_OFF } = table();
    for (const { flag, env } of [...Object.values(SWITCHES), ALL_OFF]) {
      assert.ok(doc.includes(flag) && doc.includes(env), flag);
    }
  });
});

describe('preload hands the renderer what main resolved', () => {
  const preload = (argv) => {
    const exposed = {};
    const electron = { contextBridge: { exposeInMainWorld: (n, api) => { exposed[n] = api; } }, ipcRenderer: { on() {} } };
    const load = Module._load;
    const saved = process.argv;
    const log = console.log;
    Module._load = function (request, ...rest) { return request === 'electron' ? electron : load.call(this, request, ...rest); };
    process.argv = [...saved, ...argv];
    console.log = () => {};
    try {
      const file = require.resolve('../app/preload/preload.js');
      delete require.cache[file];
      require(file);
    } finally { Module._load = load; process.argv = saved; console.log = log; }
    return exposed.electronAPI.switchesOff;
  };

  test('nothing forwarded: nothing off', () => {
    assert.deepStrictEqual(preload([]), []);
  });

  test('the forwarded argument is read back as names', () => {
    assert.deepStrictEqual(preload(['--mvp-switches-off=micSalvage,modelPrune']), ['micSalvage', 'modelPrune']);
  });
});

function gate() {
  const state = { attempts: 0, ok: false, timers: new Map(), t: 1_000_000, resets: 0 };
  let id = 0;
  const clock = {
    now: () => state.t,
    setTimeout: (fn) => { state.timers.set(++id, fn); return id; },
    clearTimeout: (h) => { state.timers.delete(h); },
  };
  state.gate = createBoundedInit({
    attempt: async () => { state.attempts++; if (!state.ok) throw new Error('x'); state.ready = true; },
    isBusy: () => !!state.ready,
    shouldRetry: () => true,
    resetResourceBudget: () => { state.resets++; },
    clock,
  });
  state.exhaust = async () => {
    for (let i = 0; i < D.INIT_MAX_STRIKES; i++) { state.t += 60_000; await state.gate.init(); }
    assert.strictEqual(state.attempts, D.INIT_MAX_STRIKES);
  };
  return state;
}

describe('initRetryTimer', () => {
  test('on: a failure schedules a retry', async () => {
    const s = gate();
    await s.gate.init();
    assert.strictEqual(s.timers.size, 1);
  });

  test('off: no timer; the next broadcast after the backoff still tries', async () => {
    turnOff('initRetryTimer');
    const s = gate();
    await s.gate.init();
    assert.strictEqual(s.timers.size, 0);
    await s.gate.init();
    assert.strictEqual(s.attempts, 1, 'the backoff still holds');
    s.t += D.INIT_BACKOFF_BASE_MS;
    await s.gate.init();
    assert.strictEqual(s.attempts, 2);
  });
});

describe('strikeReset', () => {
  const afterQuiet = async () => {
    const s = gate();
    await s.exhaust();
    s.t += D.INIT_STRIKE_COOLDOWN_MS;
    await s.gate.init();
    return s;
  };

  test('on: five quiet minutes forgive the strikes', async () => {
    assert.strictEqual((await afterQuiet()).attempts, D.INIT_MAX_STRIKES + 1);
  });

  test('off: they do not', async () => {
    turnOff('strikeReset');
    assert.strictEqual((await afterQuiet()).attempts, D.INIT_MAX_STRIKES);
  });

  const orchestratorAfterQuiet = () => quiet(async () => {
    let now = 0;
    let spawned = 0;
    const orch = new InferenceOrchestrator(() => { spawned++; throw new Error('no worker'); }, { now: () => now });
    for (let i = 0; i < D.INIT_MAX_STRIKES; i++) await assert.rejects(orch.initialize('webgpu-hybrid'));
    now += D.INIT_STRIKE_COOLDOWN_MS;
    await assert.rejects(orch.initialize('webgpu-hybrid'));
    return spawned;
  });

  test('on: the worker budget reopens too', async () => {
    assert.strictEqual(await orchestratorAfterQuiet(), D.INIT_MAX_STRIKES + 1);
  });

  test('off: the worker budget stays shut', async () => {
    turnOff('strikeReset');
    assert.strictEqual(await orchestratorAfterQuiet(), D.INIT_MAX_STRIKES);
  });
});

describe('hotkeyRegrant', () => {
  const pressWhenOut = async () => {
    const s = gate();
    await s.exhaust();
    s.t += D.INIT_USER_RETRY_COOLDOWN_MS;
    await s.gate.userRetry();
    return s;
  };

  test('on: out of strikes, a press gets one attempt', async () => {
    assert.strictEqual((await pressWhenOut()).attempts, D.INIT_MAX_STRIKES + 1);
  });

  test('off: it gets none; a new selection still reopens', async () => {
    turnOff('hotkeyRegrant');
    const s = await pressWhenOut();
    assert.strictEqual(s.attempts, D.INIT_MAX_STRIKES);
    s.gate.observeSelection({ engine: 'webgpu', modelId: 'a', userSelectSeq: 1 });
    s.gate.observeSelection({ engine: 'webgpu', modelId: 'a', userSelectSeq: 2 });
    await s.gate.init();
    assert.strictEqual(s.attempts, D.INIT_MAX_STRIKES + 1);
  });
});

describe('gpuLossReload', () => {
  const lose = async () => {
    const s = gate();
    s.ok = true;
    s.reported = [];
    s.failed = [];
    handleModelLost(s.gate, { reportReadiness: () => s.reported.push(1), reportFailed: (f) => s.failed.push(f) }, { engine: 'webgpu' });
    await settle();
    await s.gate.init(); // the broadcast that follows the report
    return s;
  };

  test('on: a lost model is reloaded', async () => {
    const s = await lose();
    assert.strictEqual(s.attempts, 1);
    assert.strictEqual(s.failed.length, 0);
  });

  test('off: the record says failed and nothing reloads by itself, even after the cooldown', async () => {
    turnOff('gpuLossReload');
    const s = await lose();
    assert.strictEqual(s.attempts, 0);
    assert.strictEqual(s.failed.length, 1);
    assert.doesNotMatch(s.failed[0].message, /repeatedly/);
    s.t += D.INIT_STRIKE_COOLDOWN_MS;
    await s.gate.init();
    assert.strictEqual(s.attempts, 0);
    await s.gate.userRetry();
    assert.strictEqual(s.attempts, 1, 'the hotkey reloads');
  });

  test('off, and no hotkey re-grant either: the hotkey still reloads a lost model', async () => {
    turnOff('gpuLossReload', 'hotkeyRegrant');
    const s = await lose();
    await s.gate.userRetry();
    assert.strictEqual(s.attempts, 1);
  });

  test('off: a new selection reopens it', async () => {
    turnOff('gpuLossReload');
    const s = await lose();
    s.gate.observeSelection({ engine: 'webgpu', modelId: 'a', userSelectSeq: 1 });
    s.gate.observeSelection({ engine: 'webgpu', modelId: 'a', userSelectSeq: 2 });
    await s.gate.init();
    assert.strictEqual(s.attempts, 1);
  });
});

describe('transcribeTeardown', () => {
  const hung = () => quiet(async () => {
    let worker;
    const lost = [];
    const orch = new InferenceOrchestrator(() => {
      worker = new FakeWorker();
      worker.onPost = (m) => {
        if (m.type === 'init') setImmediate(() => worker.emit({ type: 'ready' }));
        if (m.type === 'transcribe') setImmediate(() => worker.emit({ type: 'error', message: 'device gone', phase: 'device' }));
      };
      return worker;
    });
    orch.onLost = (r) => lost.push(r);
    await orch.initialize('webgpu-hybrid');
    for (let i = 0; i < MAX_TRANSCRIBE_ERRORS + 1; i++) await assert.rejects(orch.transcribe(new Float32Array(16000)));
    return { ready: orch.isReady(), terminated: worker.terminated, lost: lost.length };
  });

  test('on: repeated device errors tear the worker down', async () => {
    assert.deepStrictEqual(await hung(), { ready: false, terminated: true, lost: 1 });
  });

  test('off: each error is only reported', async () => {
    turnOff('transcribeTeardown');
    assert.deepStrictEqual(await hung(), { ready: true, terminated: false, lost: 0 });
  });
});

describe('modelPrune (renderer cache)', () => {
  const KEYS = ['hf-r-m-x-encoder-model.onnx', 'hf-r-m-x-encoder-model.onnx.data', 'hf-r-m-x-encoder-model.fp16.onnx'];
  const prune = () => quiet(async () => {
    const keys = new Set(KEYS);
    const request = (result) => { const r = { result }; queueMicrotask(() => r.onsuccess?.()); return r; };
    const objectStore = { getAllKeys: () => request([...keys]), delete: (k) => { keys.delete(k); return request(); } };
    const db = { transaction: () => ({ objectStore: () => objectStore }), close() {} };
    globalThis.indexedDB = { open: () => request(db) };
    await commitModelCache('fp16');
    return [...keys];
  });

  test('on: a loaded fp16 removes the cached fp32 encoder', async () => {
    assert.deepStrictEqual(await prune(), [KEYS[2]]);
  });

  test('off: nothing is deleted', async () => {
    turnOff('modelPrune');
    assert.deepStrictEqual(await prune(), KEYS);
  });
});
