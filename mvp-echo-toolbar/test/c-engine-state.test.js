/**
 * Area C — the `failed` status.
 *
 * The transition table below enumerates every status against every event. A new
 * status or event with an unfilled cell fails here.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');

const S = require('../app/stt/engine-state');

const GPU = 'webgpu-parakeet-0.6b';
const base = (status, extra = {}) => ({
  ...S.createState({ engine: 'webgpu', modelId: GPU, gpu: status === 'unusable' ? 'unusable' : 'usable' }),
  status,
  progress: status === 'downloading' ? { loaded: 1, total: 2, pct: 50, at: 1 } : null,
  failure: status === 'failed' ? { kind: 'transport', phase: 'fetch', message: 'x', at: 1 } : null,
  ...extra,
});
const fail = (kind, modelId = GPU) => (s) => S.applyModelFailed(s, { modelId, kind, phase: 'warmup', message: 'm', at: 2 });

const EVENTS = {
  selectSame: (s) => S.select(s, GPU),
  selectCpu: (s) => S.select(s, 'local-fast'),
  restart: (s) => S.restore(S.toPersisted(s), { gpu: s.gpu }),
  restartUnpersisted: (s) => S.restore(s, { gpu: s.gpu }),
  ready: (s) => S.applyModelReady(s, true),
  notReady: (s) => S.applyModelReady(s, false),
  progress: (s) => S.applyDownloadProgress(s, { modelId: GPU, loaded: 1, total: 2, pct: 50 }),
  failTransport: fail('transport'),
  failCapability: fail('capability'),
  failUnknown: fail('unknown'),
  failCancelled: fail('cancelled'),
  failOtherModel: fail('transport', 'webgpu-other'),
  downloadFailed: (s) => S.applyDownloadFailed(s, { modelId: GPU, message: 'm' }),
};

// Columns follow Object.keys(EVENTS). '=' means the status is unchanged.
const TABLE = {
  //            same       cpu        restart    restartRaw ready    notReady   progress       fTransport fCapab.   fUnknown  fCancel fOther dlFailed
  unknown:     ['=',       'unknown', 'unknown', 'unknown', 'ready', 'loading', 'downloading', 'failed',  'failed', 'failed', '=',    '=',   '='],
  loading:     ['=',       'unknown', 'unknown', 'unknown', 'ready', 'loading', 'downloading', 'failed',  'failed', 'failed', '=',    '=',   '='],
  downloading: ['=',       'unknown', 'unknown', 'unknown', 'ready', 'loading', 'downloading', 'failed',  'failed', 'failed', '=',    '=',   'failed'],
  ready:       ['=',       'unknown', 'unknown', 'unknown', 'ready', 'loading', 'downloading', 'failed',  'failed', 'failed', '=',    '=',   '='],
  unusable:    ['unusable', 'unknown', 'unusable', 'unusable', 'ready', 'loading', 'downloading', '=',   '=',      '=',      '=',    '=',   '='],
  failed:      ['unknown', 'unknown', 'unknown', 'unknown', 'ready', 'loading', 'downloading', 'failed',  'failed', 'failed', '=',    '=',   '='],
};

describe('status x event transition table', () => {
  test('every status the module declares has a row, and no row has a gap', () => {
    assert.deepStrictEqual(Object.keys(TABLE).sort(), [...S.STATUSES].sort());
    for (const [status, row] of Object.entries(TABLE)) {
      assert.strictEqual(row.length, Object.keys(EVENTS).length, `${status} row`);
      assert.ok(row.every((c) => c === '=' || S.STATUSES.includes(c)), `${status} has an undefined cell`);
    }
  });

  for (const [status, row] of Object.entries(TABLE)) {
    Object.entries(EVENTS).forEach(([name, event], i) => {
      test(`${status} x ${name}`, () => {
        const after = event(base(status));
        assert.strictEqual(after.status, row[i] === '=' ? status : row[i]);
        // A failure record exists exactly while the status says failed.
        assert.strictEqual(!!after.failure, after.status === 'failed', 'failure record out of step');
        assert.ok(after.status === 'downloading' || !after.progress, 'progress outlived its download');
      });
    });
  }
});

describe('the failed status', () => {
  test('is never persisted, and neither is any other observation', () => {
    for (const status of ['failed', 'ready', 'loading', 'downloading']) {
      const saved = S.toPersisted(base(status));
      assert.strictEqual(saved.status, 'unknown', status);
      assert.strictEqual(saved.failure, null);
      assert.strictEqual(saved.progress, null);
    }
  });

  test('never moves the GPU verdict, whatever the kind', () => {
    for (const kind of ['transport', 'capability', 'unknown']) {
      assert.strictEqual(fail(kind)(base('loading')).gpu, 'usable', kind);
    }
  });

  test('an unrecognised kind is unknown, and URLs (with the session token) are redacted', () => {
    const after = S.applyModelFailed(base('loading'), {
      modelId: GPU, kind: 'nonsense', phase: 'fetch', message: 'GET http://127.0.0.1:5/tok3n/enc.onnx failed',
    });
    assert.strictEqual(after.failure.kind, 'unknown');
    assert.doesNotMatch(after.failure.message, /tok3n/);
  });

  test('the same failure twice is not a visible change (no re-init loop)', () => {
    const a = fail('transport')(base('loading'));
    const b = S.applyModelFailed(a, { modelId: GPU, kind: 'transport', phase: 'warmup', message: 'other', at: 99 });
    assert.ok(S.sameVisibleState(a, b));
    assert.ok(!S.sameVisibleState(a, fail('capability')(a)));
  });
});
