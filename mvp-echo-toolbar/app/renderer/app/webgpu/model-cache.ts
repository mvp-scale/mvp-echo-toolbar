/**
 * Model cache lifecycle for parakeet.js.
 *
 * parakeet.js stores model blobs in IndexedDB ('parakeet-cache-db' / 'file-store').
 * Without intervention Chromium can evict that ~1.2GB blob under storage pressure,
 * forcing a re-download on next launch. This module:
 *
 *   1. Requests persistent storage so the cache survives quota eviction.
 *   2. After fp16 has LOADED, removes the fp32 encoder. Never before, never on
 *      a failure, and the fp16 encoder is never removed.
 */
import { withDeadline, PERSIST_DEADLINE_MS } from '../deadlines';
import { switchOn } from '../switches';

const DB_NAME = 'parakeet-cache-db';
const STORE_NAME = 'file-store';
const VERSION_KEY = 'mvp-echo:cache-version';

/** Which encoder file this machine can run. Decided by capability, never assumed. */
export type EncoderVariant = 'fp32' | 'fp16';

/**
 * Which model and variant last loaded, as recorded in localStorage. An app
 * update never changes these.
 */
export const CACHE_KEYS: Record<EncoderVariant, string> = {
  fp32: 'model:parakeet-tdt-0.6b-v2:1',
  fp16: 'model:parakeet-tdt-0.6b-v2:fp16:1',
};

async function requestPersistence(deadlineMs: number): Promise<boolean> {
  if (!navigator.storage?.persist) return false;
  const ask = async () => (await navigator.storage.persisted()) || navigator.storage.persist();
  try {
    return await withDeadline(ask(), deadlineMs, 'storage.persist');
  } catch {
    return false;
  }
}

function openParakeetDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
  });
}

/**
 * The encoder files each variant makes redundant, as filename suffixes of
 * parakeet.js's cache keys (`hf-<repo>-<revision>-<subfolder>-<file>`).
 */
const SUPERSEDED: Record<EncoderVariant, string[]> = {
  fp16: ['-encoder-model.onnx', '-encoder-model.onnx.data'],
  // Never fp16: a GPU probe that flips would re-download it every time.
  fp32: [],
};

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
}

async function deleteSuperseded(variant: EncoderVariant): Promise<number> {
  const db = await openParakeetDb();
  try {
    const store = () => db.transaction([STORE_NAME], 'readwrite').objectStore(STORE_NAME);
    const stale = (await idbRequest(store().getAllKeys()))
      .map(String)
      .filter((key) => SUPERSEDED[variant].some((suffix) => key.endsWith(suffix)));
    for (const key of stale) await idbRequest(store().delete(key));
    return stale.length;
  } finally {
    db.close();
  }
}

/**
 * The one prune in flight, if any. The next load waits for it (bounded by the
 * caller), so it can never delete bytes that load is writing.
 */
let pendingPrune: Promise<void> | null = null;

/**
 * Call only after `variant` has loaded in this session. Removes the other
 * variant's encoder from the cache; nothing else ever deletes from it.
 */
export function commitModelCache(variant: EncoderVariant): Promise<void> {
  if (typeof indexedDB === 'undefined' || !switchOn('modelPrune')) return Promise.resolve();
  pendingPrune ??= deleteSuperseded(variant)
    .then((removed) => {
      localStorage.setItem(VERSION_KEY, CACHE_KEYS[variant]);
      if (removed) console.log(`[ModelCache] ${variant} loaded — removed ${removed} superseded file(s)`);
    })
    .catch((e) => console.warn('[ModelCache] could not prune superseded files:', e))
    .finally(() => { pendingPrune = null; });
  return pendingPrune;
}

/**
 * Prepare the parakeet.js IndexedDB cache for use.
 * Call before the inference worker starts downloading.
 *
 * Requests persistent storage so the blob survives eviction. It deletes
 * nothing: a variant switch used to wipe the working copy here, before the
 * replacement had been fetched, let alone loaded.
 */
export async function prepareModelCache(
  variant: EncoderVariant = 'fp32',
  { persistDeadlineMs = PERSIST_DEADLINE_MS }: { persistDeadlineMs?: number } = {},
): Promise<{ persistent: boolean }> {
  const persistent = await requestPersistence(persistDeadlineMs);
  await pendingPrune;
  console.log(`[ModelCache] persistent=${persistent} variant=${variant}`);
  return { persistent };
}
