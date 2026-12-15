/**
 * The proof's OWN device checks. loadInPhases also asks about the device, so a
 * test through it alone passes with these removed.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { spawn, fakeMachine, STORE_URLS } from '../testkit/worker-harness.mjs';

const { proveSessionInputs } = await import('../app/renderer/app/webgpu/session-proof.ts');
const { DEVICE_LOSS_SETTLE_MS } = await import('../app/renderer/app/webgpu/failure-kind.ts');

const quiet = async (fn) => {
  const { error, warn, log, info } = console;
  Object.assign(console, { error() {}, warn() {}, log() {}, info() {} });
  try { return await fn(); } finally { Object.assign(console, { error, warn, log, info }); }
};

/** The proof alone, on a machine where everything but the device is fine. */
async function prove(deviceAlive) {
  const m = fakeMachine();
  const proven = await proveSessionInputs({
    urls: STORE_URLS, ort: globalThis.ort, deviceAlive: () => deviceAlive(m),
  });
  return { proven, m };
}

describe('proveSessionInputs and the device', () => {
  test('a device alive throughout: proven', () => quiet(async () => {
    assert.strictEqual((await prove(async () => true)).proven, true);
  }));

  test('no live device at the start: not proven, and nothing is read or created', () => quiet(async () => {
    let asked = 0;
    // Alive on the second ask, so only the first check can refuse.
    const { proven, m } = await prove(async () => ++asked > 1);
    assert.deepStrictEqual([proven, m.controls.length, m.reads.length], [false, 0, 0]);
  }));

  test('device gone by the time the files are read: not proven', () => quiet(async () => {
    const { proven, m } = await prove(async (machine) => machine.reads.length === 0);
    assert.deepStrictEqual([proven, m.reads.length], [false, 3]);
  }));
});

async function loadError(arrange) {
  const m = fakeMachine();
  m.createModel = async () => { throw new Error('could not create session'); };
  const undo = arrange(m);
  try {
    const worker = spawn();
    const reply = new Promise((resolve) => worker.addEventListener('message', (e) => {
      if (e.data.type === 'error') resolve(e.data);
    }));
    worker.postMessage({ type: 'init', backend: 'webgpu-hybrid', encoderQuant: 'fp16', urls: STORE_URLS });
    return { error: await reply, m };
  } finally {
    undo?.();
  }
}

describe("the worker's answer to 'is the device alive'", () => {
  const noDevice = {
    'no adapter': () => {
      Object.defineProperty(globalThis.navigator, 'gpu', {
        configurable: true, value: { requestAdapter: async () => null },
      });
    },
    'no navigator.gpu': () => {
      Object.defineProperty(globalThis.navigator, 'gpu', { configurable: true, value: undefined });
    },
  };
  for (const [name, arrange] of Object.entries(noDevice)) {
    test(`${name}: nothing is proven`, () => quiet(async () => {
      const { error, m } = await loadError(arrange);
      assert.deepStrictEqual([error.phase, error.bytesVerified, m.controls.length],
        ['session-create', false, 0]);
    }));
  }

  test('a loss reported after the first check but before the proof: the proof never starts', () => quiet(async () => {
    const { error, m } = await loadError((machine) => {
      const real = globalThis.setTimeout;
      let settleWaits = 0;
      // The second wait for a late loss is the one the proof's own check makes.
      globalThis.setTimeout = (fn, ms, ...rest) => {
        if (ms === DEVICE_LOSS_SETTLE_MS && ++settleWaits === 2) queueMicrotask(() => machine.loseDevice());
        return real(fn, ms, ...rest);
      };
      return () => { globalThis.setTimeout = real; };
    });
    assert.deepStrictEqual([error.phase, error.bytesVerified, m.controls.length], ['device', false, 0]);
    await new Promise((r) => setTimeout(r, 50));
  }));
});
