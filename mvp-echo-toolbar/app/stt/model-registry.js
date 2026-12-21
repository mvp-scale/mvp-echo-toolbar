/**
 * Model registry: the one place a model id or a store file name is written down.
 *
 * Data lives in `model-registry.json` (shipped in the asar; never fetched at run
 * time). This module loads it, validates it, and answers questions about it.
 * Everything here is pure: no filesystem access beyond reading the JSON once, no
 * network, no throwing from the lookup functions.
 *
 * Rows are never deleted. An obsolete model gets `status: "retired"` so a saved
 * `modelId` always resolves.
 *
 * Remote-server models are NOT rows: the server owns those ids.
 */

const path = require('path');
const DATA = require('./model-registry.json');

/** Prefix routing, same rule as engine-state.js. */
const PREFIX = { local: 'local-', webgpu: 'webgpu-' };
const STATUSES = ['ready', 'unproven', 'unavailable', 'retired'];
const ENGINES = ['local', 'webgpu'];

/**
 * Every loader name this build knows about. `runtime:false` means no runtime for
 * it ships in this build, so a row using it must be `unavailable` or `retired`.
 * `reason` is the text shown when the loader itself is the blocker.
 */
const LOADERS = Object.freeze({
  'sherpa-nemo-ctc': { engine: 'local', runtime: true, reason: null },
  'sherpa-transducer': { engine: 'local', runtime: true, reason: null },
  'sherpa-cohere': {
    engine: 'local', runtime: false,
    reason: 'Needs a sherpa-onnx release newer than v2.0.4. Cohere support is merged upstream but not yet released.',
  },
  cactus: { engine: 'local', runtime: true, reason: null },
  'remote-http': { engine: 'remote', runtime: true, reason: null },
  // wordTimestamps: chunks come back with timed words, so live may overlap them and de-duplicate.
  'parakeet-js': { engine: 'webgpu', runtime: true, reason: null, wordTimestamps: true },
  earshot: {
    engine: 'webgpu', runtime: false,
    reason: 'Needs the Earshot WebGPU decoder, which this version does not include.',
  },
  'whistle-js': { engine: 'webgpu', runtime: true, reason: null },
  // streaming: the loader keeps the model's own cache between steps; live feeds it new audio only.
  'nemotron-stream': { engine: 'webgpu', runtime: true, reason: null, streaming: true },
  'fluid-mini': { engine: 'webgpu', runtime: true, reason: null },
  cohere: { engine: 'webgpu', runtime: true, reason: null },
  'fluid-mini-ort': { engine: 'local', runtime: true, reason: null },
  'cohere-ort': { engine: 'local', runtime: true, reason: null },
});

const MODES = ['recorded', 'live'];
/** Recorded mode splits long audio into windows; used when the document names no defaults. */
const RECORDED_DEFAULTS = Object.freeze({ singlePassMaxS: 90, chunkS: 30, contextS: 2 });

const HEX64 = /^[0-9a-f]{64}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.length > 0;
/** A name that stays one path segment: no separators, no "..", no NUL. */
const isSafeName = (v) => isStr(v) && !/[\\/\0]/.test(v) && v !== '..' && v !== '.';
/**
 * An upstream file path: one or more `/`-separated plain segments (a file in a
 * subfolder of the repo). Every segment must itself be a safe name, so `..`, empty
 * segments, backslashes and NUL are still refused.
 */
const isSafePath = (v) => isStr(v) && v.split('/').every(isSafeName);

/**
 * Relative path of a stored file under the models root. null for bundled rows.
 * A CPU model keeps an upstream subfolder (its graphs name their weight files
 * relative to themselves); a GPU model is served flat, so a subfolder is folded
 * into the name with `__`.
 */
function storeRelative(row, file) {
  if (row.bundled) return null;
  const name = typeof file === 'string' ? file : file.name;
  if (row.engine === 'local') return path.join('cpu', row.storeKey, ...name.split('/'));
  const flat = name.split('/').join('__');
  return row.storeKey ? `${row.storeKey}__${flat}` : flat;
}

// `batch` (a row only): windows decoded in one call, for a model whose batched decode was shown identical.
const isLimits = (v, whole) => isObj(v)
  && Object.entries(v).every(([k, n]) => (k === 'batch' ? !whole && Number.isInteger(n) && n > 0
    : k in RECORDED_DEFAULTS && Number.isFinite(n) && n >= 0 && (k === 'contextS' || n > 0)))
  && (!whole || Object.keys(RECORDED_DEFAULTS).every((k) => k in v));
/** One picker cell: 1 to 3 stars, or null where the model was not run, and the measured figure. */
const isCell = (v) => isObj(v) && (v.stars === null || [1, 2, 3].includes(v.stars)) && isStr(v.text);
const isRatings = (v) => isObj(v) && MODES.every((m) => isObj(v[m]) && isCell(v[m].accuracy) && isCell(v[m].speed));

/**
 * Check a parsed registry document.
 * @returns {{ok: boolean, errors: string[]}}
 */
function validate(doc) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isObj(doc) || !Array.isArray(doc.models)) return { ok: false, errors: ['registry: "models" array missing'] };

  const ids = new Set();
  const keys = new Set();
  const emptyKeyEngines = new Set();
  const stored = new Map();
  if (doc.recordedDefaults !== undefined && !isLimits(doc.recordedDefaults, true)) err('registry: recordedDefaults needs singlePassMaxS, chunkS and contextS');

  for (const row of doc.models) {
    if (!isObj(row)) { err('row is not an object'); continue; }
    const at = `row ${row.id}`;
    if (!isStr(row.id)) { err('row without an id'); continue; }
    if (ids.has(row.id)) err(`${at}: duplicate id`);
    ids.add(row.id);

    if (!ENGINES.includes(row.engine)) err(`${at}: engine must be local or webgpu`);
    else if (!row.id.startsWith(PREFIX[row.engine])) err(`${at}: id must start with ${PREFIX[row.engine]}`);

    const loader = LOADERS[row.loader];
    if (!loader) err(`${at}: unknown loader ${row.loader}`);
    else {
      if (loader.engine !== row.engine) err(`${at}: loader ${row.loader} belongs to engine ${loader.engine}`);
      if (!loader.runtime && !['unavailable', 'retired'].includes(row.status)) {
        err(`${at}: loader ${row.loader} has no runtime, so status must be unavailable or retired`);
      }
    }

    // One selection serves Recorded and Live: a row cannot opt out of either. How it runs in each is its loader's capability.
    if (row.modes !== undefined) err(`${at}: modes is gone: every model serves Recorded and Live`);
    if (row.recorded !== undefined && !isLimits(row.recorded, false)) err(`${at}: recorded limits are singlePassMaxS, chunkS, contextS, batch`);
    // A streaming model's Recorded path is ONE sequential stream (its cache carries from step to step), so it has no windows to batch.
    if (loader && loader.streaming && row.recorded !== undefined) err(`${at}: a streaming row has no Recorded windows: no recorded limits and no batch`);
    if (row.ratings !== undefined && !isRatings(row.ratings)) err(`${at}: ratings need recorded and live accuracy and speed, each {stars, text}`);
    // speedMeasured.recorded: runs of the real adapter, and the slowest speed they showed (the long-recording budget).
    if (row.speedMeasured !== undefined && row.speedMeasured !== null) {
      const r = isObj(row.speedMeasured) ? row.speedMeasured.recorded : undefined;
      if (!isObj(r) || !(Number.isFinite(r.xRealtime) && r.xRealtime > 0) || !isStr(r.machine) || !/^\d{4}-\d\d-\d\d$/.test(r.date ?? '')
        || !Array.isArray(r.runs) || !r.runs.length || !r.runs.every((x) => isObj(x) && x.audioSeconds > 0 && x.seconds > 0)) {
        err(`${at}: speedMeasured.recorded needs machine, date, runs [{audioSeconds, seconds}] and xRealtime`);
      } else if (r.xRealtime > Math.min(...r.runs.map((x) => x.audioSeconds / x.seconds)) + 1e-9) {
        err(`${at}: speedMeasured.recorded.xRealtime is faster than its slowest run`);
      }
    }
    if (row.hiddenByDefault !== undefined && typeof row.hiddenByDefault !== 'boolean') err(`${at}: hiddenByDefault must be true or false`);

    // speechGate: the model writes words on non-speech, so audio without speech never reaches it (speech-gate.js).
    if (row.speechGate !== undefined && typeof row.speechGate !== 'boolean') err(`${at}: speechGate must be true or false`);

    if (!STATUSES.includes(row.status)) err(`${at}: invalid status ${row.status}`);
    if (['unavailable', 'unproven'].includes(row.status) && !isStr(row.statusReason)) {
      err(`${at}: ${row.status} rows need a statusReason`);
    }
    if (row.shortReason !== undefined && row.shortReason !== null) {
      if (!isStr(row.shortReason) || row.shortReason.length > 30) err(`${at}: shortReason must be text of at most 30 characters`);
    }
    for (const f of ['label', 'short', 'publisher', 'version']) if (!isStr(row[f])) err(`${at}: ${f} missing`);
    if (!Array.isArray(row.languages) || !row.languages.length) err(`${at}: languages missing`);
    if (!isObj(row.requires)) err(`${at}: requires missing`);

    // Evidence rule (all-models-plan section 6): nothing is "ready" on a CPU row without a record of a real run,
    // and nothing is "unavailable" without naming the public source of its blocker.
    if (row.evidence !== undefined && row.evidence !== null) {
      const e = row.evidence;
      if (isObj(e) && e.kind === 'maintainer-logs') {
        // A real-GPU run recorded only in the maintainer's logs: names the machine and the repo file that cites it.
        if (!isStr(e.machine) || !isStr(e.source) || !isStr(e.note)) err(`${at}: maintainer-logs evidence needs machine, source and note`);
      } else if (!isObj(e) || !isStr(e.machine) || !/^\d{4}-\d\d-\d\d$/.test(e.date ?? '')
        || !Number.isFinite(e.wer) || !Number.isFinite(e.rtf) || !Number.isFinite(e.loadMs)) {
        err(`${at}: evidence needs machine, date (YYYY-MM-DD), wer, rtf and loadMs`);
      }
    } else if (row.status === 'ready' && row.engine === 'local') {
      err(`${at}: a ready CPU row needs an evidence record from a real run`);
    }
    if (row.status === 'unavailable') {
      if (row.blocked !== true) err(`${at}: an unavailable row must say blocked: true`);
      if (!/^https?:\/\/\S+$/.test(row.blockerSource ?? '')) err(`${at}: an unavailable row needs a blockerSource URL`);
    }

    const l = row.licence;
    if (!isObj(l) || !isStr(l.spdx) || !isStr(l.attribution) || !isStr(l.url) || !isStr(l.notice)) {
      err(`${at}: licence needs spdx, attribution, url and notice`);
    }

    // storeKey: unique when set; "" only for the bundled or legacy-named row, once per engine.
    if (typeof row.storeKey !== 'string') err(`${at}: storeKey must be a string`);
    else if (row.storeKey === '') {
      if (!row.bundled && !row.legacyNames) err(`${at}: empty storeKey is only for bundled or legacy rows`);
      if (emptyKeyEngines.has(row.engine)) err(`${at}: a second empty storeKey for engine ${row.engine}`);
      emptyKeyEngines.add(row.engine);
    } else {
      if (!isSafeName(row.storeKey)) err(`${at}: storeKey must be one plain path segment (no separators or "..")`);
      if (keys.has(row.storeKey)) err(`${at}: duplicate storeKey ${row.storeKey}`);
      keys.add(row.storeKey);
    }

    if (!isObj(row.variants)) { err(`${at}: variants must be an object`); continue; }
    const variantNames = Object.keys(row.variants);
    if (['ready', 'unproven'].includes(row.status) && !variantNames.length) err(`${at}: ${row.status} row has no variants`);
    if (row.defaultVariant != null && !row.variants[row.defaultVariant]) err(`${at}: defaultVariant is not a variant`);

    for (const vName of variantNames) {
      const files = row.variants[vName]?.files;
      if (!Array.isArray(files) || !files.length) { err(`${at}/${vName}: files missing`); continue; }
      const archive = row.variants[vName].archive;
      if (archive !== undefined) {
        const aat = `${at}/${vName}/archive`;
        if (!isObj(archive)) err(`${aat}: must be an object`);
        else {
          if (!/^https:\/\/\S+$/.test(archive.url ?? '')) err(`${aat}: url must be https`);
          if (!Number.isInteger(archive.bytes) || archive.bytes <= 0) err(`${aat}: bytes must be a positive integer`);
          if (!HEX64.test(archive.sha256 ?? '')) err(`${aat}: sha256 must be 64 hex chars`);
          if (archive.format !== 'tar.bz2') err(`${aat}: format must be tar.bz2`);
          if (!Number.isInteger(archive.strip) || archive.strip < 0 || archive.strip > 4) err(`${aat}: strip must be a whole number from 0 to 4`);
          if (archive.root !== undefined && archive.root !== '' && !isSafePath(archive.root)) err(`${aat}: root must be plain path segments`);
          const listed = Array.isArray(archive.files) ? archive.files : [];
          if (!listed.length || !listed.every(isSafePath)) err(`${aat}: files must list plain file paths`);
          const names = files.map((f) => f && f.name);
          if (listed.length !== names.length || !names.every((n) => listed.includes(n))) {
            err(`${aat}: files must be exactly the variant's files`);
          }
          // Each extracted file is checked on its own, so every one needs its size and sha256.
          for (const f of files) if (f && (f.bytes === null || !HEX64.test(f.sha256 ?? ''))) err(`${aat}: ${f?.name} needs bytes and sha256`);
        }
      }
      const names = new Set();
      const rels = new Set();
      for (const file of files) {
        const fat = `${at}/${vName}/${file?.name}`;
        if (!isObj(file) || !isStr(file.name)) { err(`${at}/${vName}: file without a name`); continue; }
        if (names.has(file.name)) err(`${fat}: duplicate file name in variant`);
        names.add(file.name);
        if (!isSafePath(file.name)) err(`${fat}: file name must be plain path segments (no "..", empty segment, backslash or NUL)`);
        if (!isStr(file.key) && !isStr(file.arg) && !isStr(file.sidecarOf)) err(`${fat}: needs key, arg or sidecarOf`);
        if (file.bytes === null) {
          if (!isStr(file.note)) err(`${fat}: null bytes needs a note`);
          if (!['unproven', 'unavailable', 'retired'].includes(row.status)) err(`${fat}: a ready row needs exact bytes`);
        } else if (!Number.isInteger(file.bytes) || file.bytes <= 0) err(`${fat}: bytes must be a positive integer`);
        if (file.sha256 !== null && !HEX64.test(file.sha256 ?? '')) err(`${fat}: sha256 must be 64 hex chars or null`);
        if (file.parts !== undefined && (!Array.isArray(file.parts) || !file.parts.every(isStr))) err(`${fat}: parts must be a string array`);
        else if (Array.isArray(file.parts) && !file.parts.every(isSafeName)) err(`${fat}: a part name must be one plain path segment`);
        // Two variants of one row may share a file name (same file); two rows may not.
        const rel = isSafePath(file.name) ? storeRelative({ ...row, bundled: false }, file) : null;
        if (rel !== null && rels.has(rel)) err(`${fat}: two files of one variant would be stored as ${rel}`);
        if (rel !== null) rels.add(rel);
        // ORT resolves an external-data file next to its graph (and sherpa runs
        // with the model folder as its working directory), so a sidecar must be
        // in its parent's folder under the parent's name (switching-plan R1).
        if (isStr(file.sidecarOf)) {
          const parent = files.find((x) => x && x.name === file.sidecarOf);
          if (!parent) err(`${fat}: sidecarOf ${file.sidecarOf} is not a file of this variant`);
          else if (path.posix.dirname(file.name) !== path.posix.dirname(parent.name)) {
            err(`${fat}: sidecar must be in the same folder as ${file.sidecarOf}`);
          }
        }
        if (!row.bundled && rel !== null) {
          const owner = stored.get(rel);
          if (owner && owner !== row.id) err(`${fat}: store name ${rel} also used by ${owner}`);
          stored.set(rel, row.id);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** Build the query API over a registry document. Exported so tests can use fixtures. */
function createRegistry(doc) {
  const rows = deepFreeze(JSON.parse(JSON.stringify(doc.models)));
  const byId = new Map(rows.map((r) => [r.id, r]));

  function get(id) { return byId.get(id) || null; }
  function list() { return rows.slice(); }
  function forEngine(engine) { return rows.filter((r) => r.engine === engine); }

  /** Files of a variant, each with its `store` path (relative to the models root). null if unknown. */
  function filesFor(id, variant) {
    const row = get(id);
    const v = row?.variants?.[variant];
    if (!v) return null;
    return v.files.map((f) => ({ ...f, store: storeRelative(row, f) }));
  }

  /** Where one file of a model is kept, relative to the models root. null if unknown or bundled. */
  function storePath(id, variant, file) {
    const row = get(id);
    const v = row?.variants?.[variant];
    if (!v) return null;
    const name = typeof file === 'string' ? file : file?.name;
    const f = v.files.find((x) => x.name === name);
    return f ? storeRelative(row, f) : null;
  }

  /** How recorded mode splits long audio for this model; null for a model with no row (a server's). */
  function recordedLimitsFor(id) {
    const row = get(id);
    return row ? { ...RECORDED_DEFAULTS, ...(doc.recordedDefaults || {}), ...(row.recorded || {}) } : null;
  }

  /**
   * How a model runs in each mode, from registry data only (never its name):
   *   streaming       the loader streams natively: Live feeds it new audio, Recorded feeds the whole recording
   *                   through the same path faster than real time. Otherwise it is an offline model: Live
   *                   re-decodes the open buffer (LocalAgreement), Recorded cuts into windows and stitches.
   *   wordTimestamps  windows come back with timed words, so they may overlap and be de-duplicated.
   *   recorded        window limits (and `batch` where a batched decode was shown identical); null for no row.
   *   xRealtime       slowest MEASURED Recorded speed (audio seconds per second), or null: the budget of a long
   *                   recording follows it.
   * This is the ONE answer: live:support and recorded:capabilities both read it.
   */
  function capabilitiesFor(id) {
    const row = get(id);
    const loader = (row && LOADERS[row.loader]) || {};
    return {
      streaming: loader.streaming === true,
      wordTimestamps: loader.wordTimestamps === true,
      recorded: recordedLimitsFor(id),
      xRealtime: row && row.speedMeasured && row.speedMeasured.recorded ? row.speedMeasured.recorded.xRealtime : null,
    };
  }

  return { get, list, forEngine, filesFor, storePath, recordedLimitsFor, capabilitiesFor, LOADERS };
}

/**
 * Can this row run right now? Pure: the caller passes what it already knows.
 *
 * @param {object|null} row     registry row
 * @param {object|null} record  installed.json record for the variant in use (null = none)
 * @param {{ok:boolean, code?:string}|null} [check]  launchCheck result for that record, if run
 * @returns {{ok:true}|{ok:false, code:'loader-unavailable'|'model-unavailable'|'not-installed'|'damaged', reason:string}}
 */
function loadability(row, record, check = null) {
  if (!row) return { ok: false, code: 'model-unavailable', reason: 'This model is not in the registry.' };
  if (['unavailable', 'retired'].includes(row.status)) {
    return { ok: false, code: 'model-unavailable', reason: row.statusReason || 'This model is not available in this version.' };
  }
  const loader = LOADERS[row.loader];
  if (!loader || !loader.runtime) {
    return { ok: false, code: 'loader-unavailable', reason: loader?.reason || 'This version has no runtime for this model.' };
  }
  if (row.bundled) return { ok: true };
  if (!record) return { ok: false, code: 'not-installed', reason: 'This model is not installed.' };
  if (record.damaged || (check && check.ok === false)) {
    return { ok: false, code: 'damaged', reason: 'Some of this model\'s files are missing or the wrong size. Repair it from Settings.' };
  }
  return { ok: true };
}

const registry = createRegistry(DATA);
const shipped = validate(DATA);

module.exports = {
  ...registry,
  createRegistry,
  validate,
  loadability,
  storeRelative,
  LOADERS,
  PREFIX,
  STATUSES,
  isSafePath,
  /** Result of validating the shipped file at load time; the test suite requires `ok`. */
  validation: shipped,
};
