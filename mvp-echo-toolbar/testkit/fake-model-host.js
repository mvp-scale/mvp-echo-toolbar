/**
 * Fake model host: the edge for everything the installer downloads.
 *
 * Two pieces:
 *
 *  - `scaleDoc(doc)`: the REAL registry document with every file's `bytes` set to
 *    `min(bytes, 64 KiB) + i` and its `sha256` recomputed from deterministic
 *    content. Names, keys, args, `sidecarOf`, `parts`, storeKey, variants and
 *    sources are untouched (a guard test in test/e2e-switching-scenarios.test.js
 *    asserts that). This is what keeps a 12-row x 3-start matrix from writing the
 *    multi-GB temp files behind 78016b4.
 *  - `createFakeModelHost({registry})`: a `fetchImpl` that serves EVERY URL the
 *    store can build for those rows (mirror, Hugging Face, `parts`, `Range`,
 *    `HEAD`) at the scaled size, records each request so tests can count
 *    downloads, and can inject faults (drop at 50 %, 404, sha mismatch) or hold a
 *    row's downloads until released.
 *
 * CommonJS, no Electron.
 */

const crypto = require('crypto');

const SIZE_CAP = 64 * 1024;

/** Deterministic file content: depends only on the name and the size. */
function contentFor(name, bytes) {
  const seed = crypto.createHash('sha256').update(String(name)).digest();
  const buf = Buffer.allocUnsafe(bytes);
  for (let i = 0; i < bytes; i++) buf[i] = seed[i % seed.length] ^ ((i >> 5) & 0xff);
  return buf;
}

const sha256Of = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Part sizes of a scaled file: the first part takes half, the last the rest. */
function partSizes(bytes, count) {
  const sizes = [];
  let left = bytes;
  for (let i = 0; i < count; i++) {
    const n = i === count - 1 ? left : Math.floor(bytes / count);
    sizes.push(n);
    left -= n;
  }
  return sizes;
}

/**
 * A scaled deep copy of a registry document. A file is identified by its name and
 * its ORIGINAL size, so one upstream file that two rows serve under the same URL
 * (two variants sharing `vocab.txt`; the CPU and GPU rows of one Hugging Face
 * repo) keeps one scaled size, as the real file would.
 */
function scaleDoc(doc) {
  const out = JSON.parse(JSON.stringify(doc));
  const sizeOf = new Map();
  for (const row of out.models) {
    for (const spec of Object.values(row.variants || {})) {
      for (const f of spec.files || []) {
        const orig = typeof f.bytes === 'number' ? f.bytes : SIZE_CAP;
        const key = `${f.name}|${orig}`;
        if (!sizeOf.has(key)) sizeOf.set(key, Math.min(orig, SIZE_CAP) + sizeOf.size);
        f.bytes = sizeOf.get(key);
        f.sha256 = sha256Of(contentFor(f.name, f.bytes));
        delete f.note;
      }
    }
  }
  return out;
}

/** `bytes=a-b` -> {start,end}; anything else -> null (the whole file is sent). */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  const start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  const end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(size - 1, Number(m[2]));
  return start > end ? null : { start, end };
}

/**
 * @param {object} deps
 * @param {object} deps.registry  a registry built from `scaleDoc(...)` (createRegistry)
 * @param {object} deps.store     app/main/model-store (manifestFromRow, sourceFor, sourceUrls)
 */
function createFakeModelHost({ registry, store }) {
  /** url -> {rowId, variant, file, content, part?} */
  const index = new Map();
  for (const row of registry.list()) {
    if (row.bundled) continue;
    const source = store.sourceFor(row);
    if (source.kind === 'none') continue;
    for (const [variant, files] of Object.entries(store.manifestFromRow(row))) {
      for (const f of files) {
        const content = contentFor(f.upstream, f.bytes);
        const urls = store.sourceUrls(row, f, source);
        if (urls.parts) {
          const sizes = partSizes(f.bytes, urls.parts.length);
          let at = 0;
          urls.parts.forEach((u, i) => {
            index.set(u, { rowId: row.id, rowIds: new Set([row.id]), variant, file: f.upstream, content: content.subarray(at, at + sizes[i]), part: i });
            at += sizes[i];
          });
        } else {
          const owner = index.get(urls.url);
          // One upstream file served to two rows (the CPU and GPU rows of one repo) is one URL.
          if (owner) owner.rowIds.add(row.id);
          else index.set(urls.url, { rowId: row.id, rowIds: new Set([row.id]), variant, file: f.upstream, content });
        }
      }
    }
  }

  const requests = [];
  const faults = new Map(); // rowId -> {kind: 'drop'|'404'|'sha'}
  const holds = new Map(); // rowId -> Promise released by release()
  const releasers = new Map();

  const host = {
    requests,
    index,
    /** Every request made since the last reset. */
    count: () => requests.length,
    reset() { requests.length = 0; },
    setFault(rowId, fault) { if (fault) faults.set(rowId, fault); else faults.delete(rowId); },
    clearFaults() { faults.clear(); },
    /** Hold every GET of `rowId` until `release(rowId)`. HEAD is answered at once. */
    hold(rowId) {
      let release;
      holds.set(rowId, new Promise((resolve) => { release = resolve; }));
      releasers.set(rowId, release);
    },
    release(rowId) {
      const r = releasers.get(rowId);
      if (r) r();
      holds.delete(rowId);
      releasers.delete(rowId);
    },
    requestsFor(rowId) { return requests.filter((r) => r.rowIds && r.rowIds.includes(rowId)); },

    async fetch(url, init = {}) {
      const method = String(init.method || 'GET').toUpperCase();
      const range = (init.headers && (init.headers.Range || init.headers.range)) || null;
      const entry = index.get(String(url));
      requests.push({ method, url: String(url), range, rowId: entry ? entry.rowId : null, rowIds: entry ? [...entry.rowIds] : [], file: entry ? entry.file : null });
      if (!entry) return new Response('not found', { status: 404 });
      const owners = [...entry.rowIds];
      const fault = owners.map((id) => faults.get(id)).find(Boolean);
      const held = owners.find((id) => holds.has(id));
      if (fault && fault.kind === '404') return new Response('not found', { status: 404 });

      if (method === 'GET' && held) {
        const gate = holds.get(held);
        await new Promise((resolve, reject) => {
          const signal = init.signal;
          if (signal && signal.aborted) { reject(signal.reason || new Error('aborted')); return; }
          const onAbort = () => reject(signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          gate.then(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); });
        });
      }

      let data = entry.content;
      if (fault && fault.kind === 'sha' && data.length) {
        data = Buffer.from(data);
        data[0] ^= 0xff; // same length, different hash
      }
      const headers = { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' };
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { ...headers, 'content-length': String(data.length) } });

      const r = range ? parseRange(range, data.length) : null;
      const body = r ? data.subarray(r.start, r.end + 1) : data;
      const extra = r ? { 'content-range': `bytes ${r.start}-${r.end}/${data.length}` } : {};

      if (fault && fault.kind === 'drop') {
        const half = Math.max(1, Math.floor(body.length / 2));
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(body.subarray(0, half)));
            controller.error(Object.assign(new Error('ECONNRESET: the connection dropped at 50%'), { code: 'ECONNRESET' }));
          },
        });
        return new Response(stream, { status: r ? 206 : 200, headers: { ...headers, ...extra, 'content-length': String(body.length) } });
      }
      return new Response(body, { status: r ? 206 : 200, headers: { ...headers, ...extra, 'content-length': String(body.length) } });
    },
  };
  host.fetchImpl = (url, init) => host.fetch(url, init);
  return host;
}

module.exports = { scaleDoc, createFakeModelHost, contentFor, sha256Of, partSizes, SIZE_CAP };
