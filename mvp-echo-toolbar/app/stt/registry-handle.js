/**
 * Lazy access to the model registry for the engine layer.
 *
 * Every consumer takes the registry as an injected dependency, so tests use a
 * fixture. The default is `./model-registry`, loaded on first use inside a
 * try/catch: a build without it behaves as a registry-less install (the
 * bundled CPU model only) instead of failing to start.
 *
 * Registry interface used by this layer (WP1):
 *   get(id)             -> row | null
 *   list()              -> row[]
 *   forEngine(engine)   -> row[]            ('local' | 'webgpu')
 * Row fields read: id, engine, loader, status, statusReason, label, publisher,
 *   languages, storeKey, bundled, defaultVariant, variants.<v>.files[{name, arg?,
 *   key?, bytes|null, sidecarOf?}], loaderOptions.
 *   storePath(id, variant, name) -> path relative to the models root | null
 */
const { log } = require('../main/logger');

let cached;

function defaultRegistry() {
  if (cached !== undefined) return cached;
  try {
    // eslint-disable-next-line global-require
    cached = require('./model-registry');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && /model-registry/.test(err.message)) {
      return null; // not shipped in this build yet: try again later, do not cache
    }
    log('registry-handle: model-registry failed to load:', err && err.message);
    cached = null;
  }
  return cached;
}

/** `injected === undefined` means "use the default"; `null` means "no registry". */
function resolveRegistry(injected) {
  return injected === undefined ? defaultRegistry() : injected;
}

/** The row for `id`, or null when there is no registry or no such row. Never throws. */
function rowFor(registry, id) {
  if (!registry || !id) return null;
  try {
    return registry.get(id) || null;
  } catch (_e) {
    return null;
  }
}

/** Rows for one engine, or [] when there is no registry. Never throws. */
function rowsForEngine(registry, engine) {
  if (!registry) return [];
  try {
    return (typeof registry.forEngine === 'function'
      ? registry.forEngine(engine)
      : registry.list().filter((r) => r.engine === engine)) || [];
  } catch (_e) {
    return [];
  }
}

/**
 * May the user select (and the engine run) this row? `ready` and
 * `experimental` rows can be selected; `unavailable` and `retired` rows cannot,
 * and the reason is the row's own text, shown verbatim.
 */
function selectability(row) {
  if (!row) return { ok: true };
  if (row.status === 'unavailable' || row.status === 'retired') {
    return {
      ok: false,
      code: 'model-unavailable',
      reason: row.statusReason || `${row.label || 'This model'} is not available in this version`,
    };
  }
  return { ok: true };
}

/** The row's default variant, else its first (CPU rows have exactly one). Isolated so a row-shape change lands here. */
function primaryVariant(row) {
  if (row && row.defaultVariant && row.variants && row.variants[row.defaultVariant]) return row.defaultVariant;
  const names = row && row.variants ? Object.keys(row.variants) : [];
  return names.length ? names[0] : null;
}

/** The files of a row's variant (default: the primary one); [] when none. */
function rowFiles(row, variant) {
  const v = variant || primaryVariant(row);
  const files = v && row.variants && row.variants[v] && row.variants[v].files;
  return Array.isArray(files) ? files : [];
}

module.exports = { resolveRegistry, rowFor, rowsForEngine, selectability, primaryVariant, rowFiles };
