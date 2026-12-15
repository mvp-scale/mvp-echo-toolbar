/**
 * Shared by the picker tests: a catalog row, and a fake `window.electron.model`
 * whose every call is recorded and whose slow calls the test can finish by hand.
 * Not a test file (the glob only runs *.test.mjs).
 */
export const MB = 1024 * 1024;

export function row(id, over = {}) {
  return {
    id,
    label: `Model ${id}`,
    publisher: 'Acme Labs',
    languages: ['en'],
    group: 'cpu',
    status: 'ready',
    statusReason: null,
    variant: 'int8',
    bundled: false,
    selected: false,
    state: 'not-installed',
    sizes: { downloadBytes: 200 * MB, diskBytes: 220 * MB },
    licence: { spdx: 'CC-BY-4.0', attribution: `Model ${id} by Acme Labs`, url: 'https://example.test/licence' },
    requires: { backend: 'cpu', sherpaMin: '1.12' },
    measured: null,
    ...over,
  };
}

export function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * @param entries  the catalog; mutate it (or `bridge.entries`) to change what the next catalog() says
 * @param handlers per-method overrides: install, cancel, remove, verify
 */
export function fakeModelBridge(entries, handlers = {}) {
  const changed = [];
  const progress = [];
  const bridge = {
    entries,
    calls: [],
    asked: (name) => bridge.calls.filter(([n]) => n === name).map(([, ...a]) => a),
    catalog: async () => {
      bridge.calls.push(['catalog']);
      return { success: true, data: bridge.entries.map((e) => ({ ...e })) };
    },
    install: async (...a) => { bridge.calls.push(['install', ...a]); return handlers.install ? handlers.install(...a) : { success: true, data: { state: 'installed' } }; },
    cancel: async (...a) => { bridge.calls.push(['cancel', ...a]); return handlers.cancel ? handlers.cancel(...a) : { success: true }; },
    remove: async (...a) => { bridge.calls.push(['remove', ...a]); return handlers.remove ? handlers.remove(...a) : { success: true, data: { freedBytes: 220 * MB } }; },
    verify: async (...a) => { bridge.calls.push(['verify', ...a]); return handlers.verify ? handlers.verify(...a) : { success: true, data: { ok: true, damaged: [] } }; },
    onCatalogChanged: (cb) => { changed.push(cb); return () => { changed.splice(changed.indexOf(cb), 1); }; },
    onInstallProgress: (cb) => { progress.push(cb); return () => { progress.splice(progress.indexOf(cb), 1); }; },
    listenerCount: () => changed.length + progress.length,
    emitChanged: async () => { for (const cb of [...changed]) await cb({}); },
    emitProgress: (event) => { for (const cb of [...progress]) cb(event); },
  };
  return bridge;
}
