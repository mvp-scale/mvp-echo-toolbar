/**
 * EN-03 / MP-20 — a crash mid-write must not change the engine or lose the key.
 */
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
const { userData } = installElectronStub();
silenceLogger();
const { EngineManager } = require('../app/stt/engine-manager');
const RemoteAdapter = require('../app/stt/adapters/remote-adapter');
const LocalSidecarAdapter = require('../app/stt/adapters/local-sidecar-adapter');
const WebGpuBridgeAdapter = require('../app/stt/adapters/webgpu-bridge-adapter');

const GPU = 'webgpu-parakeet-0.6b';
const at = (name) => path.join(userData, name);
const STATE = at('engine-state.json');
const ENDPOINT = at('toolbar-endpoint-config.json');
const read = (p) => fs.readFileSync(p, 'utf8');
const json = (p) => JSON.parse(read(p));

beforeEach(() => {
  for (const f of fs.readdirSync(userData)) fs.rmSync(at(f), { recursive: true, force: true });
});

const legacyGpuConfig = () => fs.writeFileSync(at('webgpu-adapter-config.json'), JSON.stringify({ activeModelId: GPU }));

async function boot() {
  const mgr = new EngineManager();
  mgr.webgpuAdapter.probeGpuCapability = async () => 'available';
  await mgr._restoreModelSelection();
  return mgr;
}

describe('EN-03 — engine-state.json', () => {
  for (const [label, bytes] of [['truncated', '{"rev":7,"engine":"local","modelId":"loc'], ['empty', ''], ['literal null', 'null']]) {
    test(`${label}, no backup, stale GPU legacy config: CPU, and the bytes are left alone`, async () => {
      legacyGpuConfig();
      fs.writeFileSync(STATE, bytes);
      const mgr = await boot();
      assert.strictEqual(mgr.state.modelId, 'local-fast');
      assert.strictEqual(read(STATE), bytes, 'restore must not overwrite a file it could not read');
      assert.strictEqual(read(`${STATE}.corrupt`), bytes);
    });
  }

  test('a torn record falls back to the last good copy', async () => {
    legacyGpuConfig();
    const mgr = new EngineManager();
    mgr._saveEngineState({ rev: 1, engine: 'remote', modelId: 'parakeet-tdt-0.6b-v2-int8' });
    mgr._saveEngineState({ rev: 2, engine: 'remote', modelId: 'parakeet-tdt-0.6b-v2-int8' });
    fs.writeFileSync(STATE, '{"rev":3,"eng');
    const next = await boot();
    assert.strictEqual(next.state.modelId, 'parakeet-tdt-0.6b-v2-int8');
    assert.strictEqual(read(STATE), '{"rev":3,"eng');
  });

  test('the next explicit selection repairs the file without poisoning the backup', async () => {
    fs.writeFileSync(`${STATE}.bak`, JSON.stringify({ modelId: 'local-fast', userSelectSeq: 2 }));
    fs.writeFileSync(STATE, '{"torn');
    const mgr = await boot();
    mgr.localSidecarAdapter.switchModel = async () => {};
    await mgr.switchModel('local-fast');
    assert.strictEqual(json(STATE).modelId, 'local-fast');
    assert.strictEqual(json(`${STATE}.bak`).userSelectSeq, 2);
  });

  test('a missing record still migrates from legacy, once, and persists', async () => {
    legacyGpuConfig();
    const mgr = await boot();
    assert.strictEqual(mgr.state.modelId, GPU);
    assert.strictEqual(json(STATE).modelId, GPU);
  });

  test('a failed write leaves the previous record readable', () => {
    const mgr = new EngineManager();
    mgr._saveEngineState({ modelId: 'local-fast' });
    const original = fs.fsyncSync;
    fs.fsyncSync = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
    try { mgr._saveEngineState({ modelId: GPU }); } finally { fs.fsyncSync = original; }
    assert.strictEqual(json(STATE).modelId, 'local-fast');
  });
});

describe('MP-20 — adapter configs', () => {
  test('a torn endpoint config keeps the endpoint and key from the backup', () => {
    const a = new RemoteAdapter();
    a.configure({ endpointUrl: 'http://h:1/v1/audio/transcriptions', apiKey: 'sk-keep' });
    a.configure({ language: 'en' });
    fs.writeFileSync(ENDPOINT, '{"endpointUrl":"http://h:1');
    const b = new RemoteAdapter();
    assert.strictEqual(b.apiKey, 'sk-keep');
    assert.strictEqual(b.endpointUrl, 'http://h:1/v1/audio/transcriptions');
  });

  test('a corrupt endpoint config with no backup survives a later save', () => {
    const torn = '{"endpointUrl":"http://h:1","apiKey":"sk-precious';
    fs.writeFileSync(ENDPOINT, torn);
    const a = new RemoteAdapter();
    a.configure({ model: 'x' });
    assert.strictEqual(read(`${ENDPOINT}.corrupt`), torn);
  });

  for (const [Adapter, file] of [[LocalSidecarAdapter, 'local-sidecar-config.json'], [WebGpuBridgeAdapter, 'webgpu-adapter-config.json']]) {
    test(`${file}: torn file reads from the backup`, () => {
      const a = new Adapter();
      a.activeModelId = 'first'; a._saveConfig();
      a.activeModelId = 'second'; a._saveConfig();
      fs.writeFileSync(at(file), '{"activeMod');
      assert.strictEqual(new Adapter().activeModelId, 'first');
    });
  }
});

/** Every file in userData whose content includes `needle`. */
const holding = (needle) => fs.readdirSync(userData).filter((f) => read(at(f)).includes(needle));

/** Reads of `target` fail the way a scanner-held file does on Windows, until unlock(). */
function lock(target, code = 'EBUSY', times = Infinity) {
  const original = fs.readFileSync;
  let left = times;
  fs.readFileSync = (p, ...rest) => {
    if (p === target && left-- > 0) throw Object.assign(new Error(code), { code });
    return original(p, ...rest);
  };
  return () => { fs.readFileSync = original; };
}

const URL_A = 'http://h:1/v1/audio/transcriptions';

/** An adapter whose key is in the file and, after a second save, in the backup. */
function keyed() {
  const a = new RemoteAdapter();
  a.configure({ endpointUrl: URL_A, apiKey: 'sk-old' });
  a.configure({ language: 'en' });
  return a;
}

describe('a removed or replaced API key survives nowhere', () => {
  for (const [label, next] of [['replaced', 'sk-new'], ['cleared', '']]) {
    test(`${label}: gone from every file, and the backup still has the endpoint`, () => {
      assert.strictEqual(keyed().configure({ apiKey: next }), true);
      assert.deepStrictEqual(holding('sk-old'), []);
      assert.strictEqual(json(`${ENDPOINT}.bak`).endpointUrl, URL_A);
    });
  }

  test('a torn file read from the backup: the next key change cleans the backup too', () => {
    keyed();
    fs.writeFileSync(ENDPOINT, '{"endpointUrl":"http://h:1');
    new RemoteAdapter().configure({ apiKey: 'sk-new' });
    assert.deepStrictEqual(holding('sk-old'), []);
  });

  test('the damaged copy loses the key and keeps the rest, even after an unrelated save', () => {
    fs.writeFileSync(ENDPOINT, `{"endpointUrl":"${URL_A}","apiKey":"sk-precious`);
    const a = new RemoteAdapter();
    a.configure({ model: 'x' });
    new RemoteAdapter().configure({ apiKey: 'sk-new' });
    assert.deepStrictEqual(holding('sk-precious'), []);
    assert.ok(read(`${ENDPOINT}.corrupt`).includes(URL_A));
  });

  for (const [label, bytes] of [
    ['unquoted', '{"apiKey": sk-precious'],
    ['missing its closing quote', '{"apiKey":"sk-precious,"language":"en"}'],
    ['under a damaged name', '{"apiKe\u0000":"sk-precious"'],
  ]) {
    test(`a damaged copy whose key is ${label} is not kept past a key change`, () => {
      fs.writeFileSync(ENDPOINT, bytes);
      new RemoteAdapter().configure({ apiKey: 'sk-new' });
      assert.deepStrictEqual(holding('sk-precious'), []);
    });
  }

  test('a backup that cannot be replaced is removed rather than left with the old key', () => {
    const a = keyed();
    const original = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === `${ENDPOINT}.bak`) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return original(from, to);
    };
    try { assert.strictEqual(a.configure({ apiKey: 'sk-new' }), true); } finally { fs.renameSync = original; }
    assert.deepStrictEqual(holding('sk-old'), []);
  });

  test('if the old key cannot be removed, the save says so; the retry removes it', () => {
    const a = keyed();
    const originals = { renameSync: fs.renameSync, unlinkSync: fs.unlinkSync };
    const busy = () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); };
    fs.renameSync = (from, to) => (to === `${ENDPOINT}.bak` ? busy() : originals.renameSync(from, to));
    fs.unlinkSync = (p) => (p === `${ENDPOINT}.bak` ? busy() : originals.unlinkSync(p));
    try { assert.strictEqual(a.configure({ apiKey: 'sk-new' }), false); } finally { Object.assign(fs, originals); }
    assert.strictEqual(a.configure({ apiKey: 'sk-new' }), true);
    assert.deepStrictEqual(holding('sk-old'), []);
  });
});

describe('a locked file is unknown, not damaged', () => {
  const stored = () => { keyed(); return read(ENDPOINT); };

  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    test(`${code} while loading and saving: nothing is copied, renamed or written`, () => {
      const bytes = stored();
      const unlock = lock(ENDPOINT, code);
      try { assert.strictEqual(new RemoteAdapter().configure({ model: 'x' }), false); } finally { unlock(); }
      assert.strictEqual(read(ENDPOINT), bytes);
      assert.strictEqual(fs.existsSync(`${ENDPOINT}.corrupt`), false);
    });
  }

  test('a brief lock is retried through', () => {
    stored();
    fs.rmSync(`${ENDPOINT}.bak`); // or the backup would hide a missing retry
    const unlock = lock(ENDPOINT, 'EBUSY', 2);
    try { assert.strictEqual(new RemoteAdapter().apiKey, 'sk-old'); } finally { unlock(); }
  });

  for (const backup of [true, false]) {
    test(`locked at load, free at save (backup: ${backup}): the file's own values are kept`, () => {
      keyed().configure({ endpointUrl: 'http://newer:2' });
      if (!backup) fs.rmSync(`${ENDPOINT}.bak`);
      const unlock = lock(ENDPOINT);
      let a;
      try { a = new RemoteAdapter(); } finally { unlock(); }
      assert.strictEqual(a.configure({ model: 'x' }), true);
      assert.strictEqual(json(ENDPOINT).endpointUrl, 'http://newer:2');
      assert.strictEqual(json(ENDPOINT).apiKey, 'sk-old');
    });
  }

  test('blanks from a form filled while the file was locked do not erase it', () => {
    stored();
    fs.rmSync(`${ENDPOINT}.bak`);
    const unlock = lock(ENDPOINT);
    let a;
    try { a = new RemoteAdapter(); a.getConfig(); } finally { unlock(); }
    a.configure({ endpointUrl: '', apiKey: '' });
    assert.strictEqual(json(ENDPOINT).apiKey, 'sk-old');
    assert.strictEqual(json(ENDPOINT).endpointUrl, URL_A);
    a.getConfig(); // the form has now seen the real values, so clearing works
    a.configure({ apiKey: '' });
    assert.strictEqual(json(ENDPOINT).apiKey, null);
  });

  test('CPU adapter: adopting the default never overwrites a file that was locked at load', () => {
    const file = at('local-sidecar-config.json');
    fs.writeFileSync(file, '{"activeModelId":"chosen"}');
    const unlock = lock(file);
    let a;
    try {
      a = new LocalSidecarAdapter();
    } finally { unlock(); }
    a.modelManager = { isModelDownloaded: () => true };
    a._ensureActiveModel();
    assert.strictEqual(json(file).activeModelId, 'chosen');
    assert.strictEqual(a.activeModelId, 'chosen');
  });

  test('engine-state: restore leaves it alone, and a later selection builds on the real record', async () => {
    const record = JSON.stringify({ engine: 'remote', modelId: 'parakeet-tdt-0.6b-v2-int8', userSelectSeq: 7 });
    fs.writeFileSync(STATE, record);
    const unlock = lock(STATE);
    let mgr;
    try { mgr = await boot(); } finally { unlock(); }
    assert.strictEqual(read(STATE), record);
    assert.strictEqual(fs.existsSync(`${STATE}.corrupt`), false);
    mgr.localSidecarAdapter.switchModel = async () => {};
    await mgr.switchModel('local-fast');
    assert.strictEqual(json(STATE).userSelectSeq, 8);
  });
});

describe('noteRendererLost (MP-04 contract)', () => {
  test('a GPU record stops claiming ready, broadcasts once, and is not persisted', async () => {
    legacyGpuConfig();
    const mgr = await boot();
    mgr._applyState({ ...mgr.state, status: 'ready' });
    const seen = [];
    mgr.setStateBroadcaster((s) => seen.push(s));
    mgr.webgpuAdapter.modelManager.setReady(true);
    let saves = 0;
    mgr._saveEngineState = () => { saves += 1; };
    mgr.noteRendererLost();
    mgr.noteRendererLost();
    assert.deepStrictEqual(seen.map((s) => s.status), ['loading']);
    assert.strictEqual(mgr.webgpuAdapter.modelManager._ready, false);
    assert.strictEqual(saves, 0);
  });

  test('an unusable GPU keeps its reason; a CPU record is untouched; no state is a no-op', async () => {
    const mgr = new EngineManager();
    assert.doesNotThrow(() => mgr.noteRendererLost());
    const seen = [];
    mgr.setStateBroadcaster((s) => seen.push(s));
    mgr.state = { rev: 1, engine: 'webgpu', modelId: GPU, status: 'unusable', reason: 'no GPU' };
    mgr.noteRendererLost();
    mgr.state = { rev: 1, engine: 'local', modelId: 'local-fast', status: 'unknown' };
    mgr.noteRendererLost();
    assert.strictEqual(seen.length, 0);
  });
});
