/**
 * Pure view logic for the model picker: no React, no IPC, no DOM.
 *
 * `normalizeCatalog` is the ONE place a wire field name is read, so a change in
 * what main sends is an edit here and nowhere else. Everything after it works on
 * `ModelEntry`.
 *
 * The picker is one line per model. The rules that matter live here, where a test
 * can reach them without a screen:
 *   - stars come from the catalog (registry data); the list order is the same in
 *     both modes (recorded figures) and only the Top pick follows the mode;
 *   - a model this build cannot run is not listed, unless it is the one in use;
 *   - a model in use cannot be hidden, and it and the bundled one cannot be removed;
 *   - a number is shown only if the catalog carried it (no invented quality);
 *   - the facts about a model (source, path, licence...) go to the log, not the list;
 *   - the picker is a PURE VIEW of main's selection state: the radio is the active
 *     model, a row's progress/failure is its job. Nothing here decides what happens.
 */
import type { WireCatalogEntry, WireJob, WireSelection } from './model-api';

export type Group = 'cpu' | 'webgpu' | 'server';
export type ModelStatus = 'ready' | 'unproven' | 'unavailable' | 'retired';
export type StateKind =
  | 'installed' | 'not-installed' | 'queued' | 'downloading' | 'damaged' | 'missing' | 'partial' | 'failed';

export interface Licence { spdx: string | null; attribution: string | null; url: string | null }

export type JobPhase = 'queued' | 'downloading' | 'verifying' | 'loading' | 'ready' | 'failed';

/** What main is doing for one model right now (from `model:selection`). */
export interface Job { phase: JobPhase; pct: number | null; reason: string | null }

/** Recorded (Ctrl+Alt+Z) and Live (Ctrl+Alt+X) are two independent model choices. */
export type Mode = 'recorded' | 'live';

export interface Selection {
  rev: number;
  /** The resident model (the one GPU slot). */
  active: { modelId: string; engine: string | null } | null;
  /** Each mode's model; null when main did not say. */
  choices: { recorded: string | null; live: string | null } | null;
  pending: { modelId: string; mode?: Mode } | null;
  jobs: Record<string, Job>;
}

/** `stars` 0..3, or null: the model does not run that way (it is not listed in that mode). */
export interface Rating { stars: number | null; text: string }
export interface Ratings {
  recorded: { accuracy: Rating; speed: Rating };
  live: { accuracy: Rating; speed: Rating };
}

export interface ModelEntry {
  id: string;
  label: string;
  /** Compact name for the one-line row; absent: the label. */
  short: string | null;
  /** Extra facts main supplies (path, installed date...), written to the log only. */
  details: Record<string, string> | null;
  /** False when the runtime that would run it is not in this build. */
  loaderAvailable: boolean;
  version: string | null;
  publisher: string | null;
  languages: string[];
  group: Group;
  status: ModelStatus;
  statusReason: string | null;
  /** Hand-written red phrase (<=30 chars) for an unavailable row; absent: statusReason clipped. */
  shortReason: string | null;
  variant: string | null;
  bundled: boolean;
  selected: boolean;
  ratings: Ratings | null;
  hiddenByDefault: boolean;
  state: StateKind;
  /** 0-100 while downloading, else null. */
  pct: number | null;
  downloadBytes: number | null;
  diskBytes: number | null;
  licence: Licence | null;
  requiresLine: string | null;
  /** The real run behind a ready row ("tested 2026-12-15: WER 0.00, ..."); null when none is recorded. */
  evidenceLine: string | null;
  /** Public page that backs a blocked row's reason; null when none. */
  blockerSource: string | null;
  /** Where its files download from; null when main did not say. */
  source: 'mirror' | 'huggingface' | 'none' | null;
  error: string | null;
  /** The catalog's own copy of the row's job, used until a selection push says better. */
  job: Job | null;
}

export const GROUP_TITLES: Record<Group, string> = {
  cpu: 'CPU (this PC)',
  webgpu: 'GPU (WebGPU)',
  server: 'Server',
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** A byte count to show: zero means "nothing there" (not installed, bundled), not "0 MB". */
const bytes = (v: unknown): number | null => { const n = num(v); return n !== null && n > 0 ? n : null; };
const asObject = (v: unknown): Record<string, unknown> | null =>
  (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function groupOf(raw: WireCatalogEntry): Group {
  const g = String(raw.group ?? raw.engine ?? '').toLowerCase();
  if (g === 'cpu' || g === 'local') return 'cpu';
  if (g === 'webgpu' || g === 'gpu-webgpu') return 'webgpu';
  if (g === 'server' || g === 'remote' || g === 'gpu' || g === 'hosted') return 'server';
  if (raw.id.startsWith('local-')) return 'cpu';
  if (raw.id.startsWith('webgpu-')) return 'webgpu';
  return 'server';
}

function statusOf(raw: WireCatalogEntry): ModelStatus {
  const s = String(raw.status ?? 'ready').toLowerCase();
  return s === 'unproven' || s === 'unavailable' || s === 'retired' ? s : 'ready';
}

const STATE_ALIASES: Record<string, StateKind> = {
  installed: 'installed', ready: 'installed', bundled: 'installed', present: 'installed',
  'not-installed': 'not-installed', not_installed: 'not-installed', idle: 'not-installed',
  none: 'not-installed', cancelled: 'not-installed', canceled: 'not-installed', available: 'not-installed',
  queued: 'queued',
  downloading: 'downloading', installing: 'downloading', 'in-progress': 'downloading',
  damaged: 'damaged', corrupt: 'damaged',
  missing: 'missing',
  partial: 'partial', 'partly-downloaded': 'partial',
  failed: 'failed', error: 'failed',
};

function stateOf(raw: WireCatalogEntry): { state: StateKind; pct: number | null } {
  const s = raw.state;
  const kind = typeof s === 'string' ? s : s?.kind;
  const state = STATE_ALIASES[String(kind ?? '').toLowerCase()]
    ?? (raw.bundled ? 'installed' : 'not-installed');
  const pct = num(raw.progress?.pct) ?? (typeof s === 'object' && s ? num(s.pct) : null);
  return { state, pct: state === 'downloading' ? pct : null };
}

function sizesOf(raw: WireCatalogEntry): { downloadBytes: number | null; diskBytes: number | null } {
  const s = raw.sizes;
  if (bytes(s) !== null) return { downloadBytes: bytes(s), diskBytes: bytes(s) };
  const o = asObject(s);
  if (!o) return { downloadBytes: null, diskBytes: null };
  const download = bytes(o.downloadBytes) ?? bytes(o.download) ?? bytes(o.bytes);
  const disk = bytes(o.diskBytes) ?? bytes(o.disk) ?? bytes(o.onDisk);
  // Not installed: the disk size is what the download will take.
  return { downloadBytes: download, diskBytes: disk ?? download };
}

function detailsOf(v: unknown): Record<string, string> | null {
  const o = asObject(v);
  if (!o) return null;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(o)) {
    if (typeof val === 'string' && val.trim()) out[k] = val;
    else if (typeof val === 'number' && Number.isFinite(val)) out[k] = String(val);
  }
  return Object.keys(out).length ? out : null;
}

function licenceOf(raw: WireCatalogEntry): Licence | null {
  if (typeof raw.licence === 'string') return { spdx: raw.licence, attribution: null, url: null };
  const o = asObject(raw.licence);
  if (!o) return null;
  const licence = { spdx: str(o.spdx), attribution: str(o.attribution), url: str(o.url) };
  return licence.spdx || licence.attribution || licence.url ? licence : null;
}

/** "Runs in the bundled sherpa-onnx CPU engine", "WebGPU + shader-f16; GPU memory not measured". */
function requiresLineOf(raw: WireCatalogEntry): string | null {
  if (typeof raw.requires === 'string') return str(raw.requires);
  const r = asObject(raw.requires);
  if (!r) return null;
  const given = str(r.line) ?? str(r.text);
  if (given) return given;
  const backend = String(r.backend ?? '').toLowerCase();
  const parts: string[] = [];
  if (backend === 'cpu') {
    parts.push(str(r.sherpaMin)
      ? `Runs in the bundled sherpa-onnx CPU engine (sherpa-onnx ${r.sherpaMin} or newer)`
      : 'Runs in the bundled sherpa-onnx CPU engine');
  } else if (backend === 'webgpu') {
    parts.push(r.shaderF16 === true ? 'WebGPU + shader-f16' : 'WebGPU');
    parts.push(num(r.minVramMB) !== null ? `at least ${r.minVramMB} MB GPU memory` : 'GPU memory not measured');
  } else if (backend) {
    parts.push(backend);
  }
  if (num(r.ramMB) !== null) parts.push(`${r.ramMB} MB RAM`);
  return parts.length ? parts.join('; ') : null;
}

/** "tested 2026-12-15: WER 0.00, load 9.3 s, 1.19x real time (machine)" from a registry evidence record. */
export function evidenceLineOf(raw: unknown): string | null {
  const o = asObject(raw);
  if (!o) return null;
  const wer = num(o.wer);
  const rtf = num(o.rtf);
  const loadMs = num(o.loadMs);
  if (wer === null || rtf === null || loadMs === null) return null;
  const when = str(o.date);
  const where = str(o.machine);
  return `${when ? `tested ${when}: ` : 'tested: '}WER ${wer.toFixed(2)}, load ${(loadMs / 1000).toFixed(1)} s, ${rtf.toFixed(2)}x real time${where ? ` (${where})` : ''}`;
}

function ratingOf(raw: unknown): Rating {
  const o = asObject(raw);
  const stars = num(o?.stars);
  return { stars: stars === null ? null : Math.max(0, Math.min(3, Math.round(stars))), text: str(o?.text) ?? '' };
}

function ratingsOf(raw: unknown): Ratings | null {
  const o = asObject(raw);
  const recorded = asObject(o?.recorded);
  const live = asObject(o?.live);
  if (!recorded || !live) return null;
  return {
    recorded: { accuracy: ratingOf(recorded.accuracy), speed: ratingOf(recorded.speed) },
    live: { accuracy: ratingOf(live.accuracy), speed: ratingOf(live.speed) },
  };
}

const PHASES: readonly string[] = ['queued', 'downloading', 'verifying', 'loading', 'ready', 'failed'];

function normalizeJob(raw: WireJob | null | undefined): Job | null {
  const o = asObject(raw);
  const phase = String(o?.phase ?? '').toLowerCase();
  if (!o || !PHASES.includes(phase)) return null;
  const pct = num(o.pct);
  return { phase: phase as JobPhase, pct: pct === null ? null : Math.max(0, Math.min(100, pct)), reason: str(o.reason) };
}

/** `model:selection` (or a snapshot of it, flat or `{success,data}`) as a Selection; null when it is not one. */
export function normalizeSelection(raw: unknown): Selection | null {
  const outer = asObject(raw);
  const o = outer && 'rev' in outer ? outer : asObject(outer?.data);
  const rev = num((o as WireSelection | null)?.rev);
  if (!o || rev === null) return null;
  const active = asObject(o.active);
  const pending = asObject(o.pending);
  const jobs: Record<string, Job> = {};
  for (const [id, j] of Object.entries(asObject(o.jobs) ?? {})) {
    const job = normalizeJob(j as WireJob);
    if (job) jobs[id] = job;
  }
  const choices = asObject(o.choices);
  const mode = pending?.mode === 'recorded' || pending?.mode === 'live' ? (pending.mode as Mode) : undefined;
  return {
    rev,
    active: str(active?.modelId) ? { modelId: str(active?.modelId) as string, engine: str(active?.engine) } : null,
    choices: choices ? { recorded: str(choices.recorded), live: str(choices.live) } : null,
    pending: str(pending?.modelId) ? { modelId: str(pending?.modelId) as string, ...(mode ? { mode } : {}) } : null,
    jobs,
  };
}

/** The job is still working (the dot shows the pending ring). */
export const jobBusy = (j: Job | null | undefined): boolean =>
  !!j && (j.phase === 'queued' || j.phase === 'downloading' || j.phase === 'verifying' || j.phase === 'loading');

export const jobFailed = (j: Job | null | undefined): boolean => j?.phase === 'failed';

/** Ids whose job just ended (ready or failed) in `next`: the catalog should be asked again. */
export function settledJobs(prev: Selection | null, next: Selection): string[] {
  return Object.keys(next.jobs).filter((id) => {
    const phase = next.jobs[id].phase;
    return (phase === 'ready' || phase === 'failed') && prev?.jobs[id]?.phase !== phase;
  });
}

export function normalizeEntry(raw: WireCatalogEntry): ModelEntry | null {
  if (!raw || typeof raw.id !== 'string' || !raw.id) return null;
  const { state, pct } = stateOf(raw);
  const { downloadBytes, diskBytes } = sizesOf(raw);
  return {
    id: raw.id,
    label: str(raw.label) ?? raw.id,
    short: str(raw.short),
    details: detailsOf(raw.details),
    loaderAvailable: raw.loaderAvailable !== false,
    version: str(raw.version),
    publisher: str(raw.publisher),
    languages: Array.isArray(raw.languages) ? raw.languages.filter((l) => typeof l === 'string') : [],
    group: groupOf(raw),
    status: statusOf(raw),
    statusReason: str(raw.statusReason),
    shortReason: str(raw.shortReason),
    variant: str(raw.variant),
    bundled: raw.bundled === true,
    selected: raw.selected === true,
    ratings: ratingsOf((raw as { ratings?: unknown }).ratings),
    hiddenByDefault: (raw as { hiddenByDefault?: unknown }).hiddenByDefault === true,
    state,
    pct,
    downloadBytes,
    diskBytes,
    licence: licenceOf(raw),
    requiresLine: requiresLineOf(raw),
    evidenceLine: evidenceLineOf((raw as { evidence?: unknown }).evidence),
    blockerSource: str((raw as { blockerSource?: unknown }).blockerSource),
    source: raw.source === 'mirror' || raw.source === 'huggingface' || raw.source === 'none' ? raw.source : null,
    error: str(raw.error) ?? (raw.reachable === false ? 'Server not reachable' : null),
    job: normalizeJob(raw.job),
  };
}

/** Accepts `[...]` or `{models|entries|catalog: [...]}` from a catalog reply's `data`. */
export function normalizeCatalog(data: unknown): ModelEntry[] {
  const list = Array.isArray(data)
    ? data
    : (['models', 'entries', 'catalog'] as const)
      .map((k) => asObject(data)?.[k]).find(Array.isArray) as unknown[] | undefined;
  return (list ?? []).map((raw) => normalizeEntry(raw as WireCatalogEntry)).filter((e): e is ModelEntry => e !== null);
}

/**
 * A model that cannot run in this build: the registry says unavailable, its
 * runtime is missing, or it is retired with nothing on disk. A server row is
 * never unavailable: the server owns it.
 */
export function isUnavailable(e: ModelEntry): boolean {
  if (e.group === 'server') return false;
  return e.status === 'unavailable'
    || !e.loaderAvailable
    || (e.status === 'retired' && e.state !== 'installed' && !e.selected);
}

/** The ids tucked under "N hidden": the user's own list, else the registry's. */
export function hiddenIds(entries: ModelEntry[], saved: readonly string[] | null): Set<string> {
  return new Set(saved ?? entries.filter((e) => e.hiddenByDefault).map((e) => e.id));
}

const NO_RATING: Rating = { stars: null, text: '' };
const rated = (e: ModelEntry, mode: Mode) => e.ratings?.[mode] ?? { accuracy: NO_RATING, speed: NO_RATING };
const stars = (r: Rating) => r.stars ?? 0;
const errorRate = (r: Rating) => parseFloat(r.text) || 99;

/** Best first: accuracy stars, speed stars, then the error rate behind the accuracy. */
function compare(mode: Mode) {
  return (a: ModelEntry, b: ModelEntry) => {
    const x = rated(a, mode);
    const y = rated(b, mode);
    return stars(y.accuracy) - stars(x.accuracy) || stars(y.speed) - stars(x.speed)
      || errorRate(x.accuracy) - errorRate(y.accuracy);
  };
}

export interface PickerSection {
  visible: ModelEntry[];
  hidden: ModelEntry[];
  /** The id that carries the Top pick badge. */
  top: string | null;
}

/**
 * One group of the card. The order is the recorded figures' in both modes, so
 * rows never move when the switch is flipped.
 */
export function pickerSection(
  entries: ModelEntry[], group: Group, mode: Mode, hidden: ReadonlySet<string>, inUse: ReadonlySet<string>,
): PickerSection {
  const listed = entries.filter((e) => e.group === group
    && (inUse.has(e.id) || !isUnavailable(e))
    && !(e.ratings && e.ratings[mode].speed.stars === null));
  const isHidden = (e: ModelEntry) => hidden.has(e.id) && !inUse.has(e.id);
  const visible = listed.filter((e) => !isHidden(e)).sort(compare('recorded'));
  const best = visible.filter((e) => e.ratings && !blockedReason(e)).sort(compare(mode))[0];
  return { visible, hidden: listed.filter(isHidden), top: best?.id ?? null };
}

export const displayName = (e: ModelEntry): string => e.short ?? e.label;

export function formatBytes(n: number): string {
  const MB = 1024 * 1024;
  return n >= 1024 * MB ? `${(n / (1024 * MB)).toFixed(2)} GB` : `${(n / MB).toFixed(1)} MB`;
}

/** The size on a row: "0.80 GB" from 100 MB up, "17 MB" below. */
export function sizeLabel(n: number): string {
  const MB = 1024 * 1024;
  return n >= 100 * MB ? `${(n / (1024 * MB)).toFixed(2)} GB` : `${Math.max(1, Math.round(n / MB))} MB`;
}

export function licenceLine(l: Licence | null): string | null {
  if (!l) return null;
  const text = [l.spdx, l.attribution].filter(Boolean).join(' · ');
  return text || null;
}

export const NOT_MIRRORED_REASON = 'not published yet';
const REASON_MAX = 30;

/** One short red phrase from a long reason: first sentence, clipped. (Legacy "Unproven:" lead-ins are dropped.) */
export function shortReason(reason: string | null | undefined, fallback = 'unavailable'): string {
  const first = String(reason ?? '').trim().split(/(?<=[.!?])\s/)[0]
    .replace(/^Unproven:\s*/i, '').replace(/[.!?]+$/, '').trim();
  if (!first) return fallback;
  // Lower-case the first word, but leave an acronym (GPU, WASM) alone.
  const text = /^[A-Z][A-Z]/.test(first) ? first : first.charAt(0).toLowerCase() + first.slice(1);
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1).trimEnd()}…` : text;
}

/** Where its files download from; null for a server row, a bundled model or an unknown source. */
export function sourceLine(e: ModelEntry): string | null {
  if (e.group === 'server' || e.bundled) return null;
  if (e.source === 'mirror') return 'GitHub mirror';
  if (e.source === 'huggingface') return 'Hugging Face (pinned revision)';
  return null;
}

/** Files must be fetched before this row can be used. */
export function needsDownload(e: ModelEntry): boolean {
  return e.group !== 'server' && !e.bundled && e.state !== 'installed';
}

/** Downloaded, non-selected, non-bundled: the rows that get the hover menu. */
export function canManage(e: ModelEntry): boolean {
  return e.group !== 'server' && !e.bundled && !e.selected && e.state === 'installed';
}

/** Why a click on this row would do nothing; null when it will do something. */
export function blockedReason(e: ModelEntry): string | null {
  if (isUnavailable(e)) return e.shortReason ?? shortReason(e.statusReason, 'unavailable');
  if (needsDownload(e) && e.source === 'none') return NOT_MIRRORED_REASON;
  return null;
}

export type RowTone = 'error' | 'busy' | 'muted' | 'none';
export interface RowStatus {
  text: string;
  tone: RowTone;
  /** The full text when `text` is a shortened one. */
  title?: string;
  /** 0-100 for the thin bar under the row; null: no bar. */
  bar: number | null;
  /** Main is working on this row (queued, downloading, verifying, loading): the dot wears a ring. */
  pending: boolean;
}

export interface RowContext {
  /** main's job for this row (`model:selection`), if any. */
  job?: Job | null;
  /** A re-download started from this window is running. */
  installing?: boolean;
  removing?: boolean;
  /** Why the last click or menu action on this row was refused, as main wrote it. */
  error?: string | null;
}

const pctText = (pct: number) => `${Math.round(pct)}%`;

/** The right-hand side while main works on a row: phase text or percent, and the bar. */
function jobStatus(job: Job): RowStatus {
  const pending = true;
  if (job.phase === 'downloading') {
    return job.pct !== null
      ? { text: pctText(job.pct), tone: 'busy', bar: job.pct, pending }
      : { text: 'downloading…', tone: 'busy', bar: 0, pending };
  }
  const text = job.phase === 'queued' ? 'queued' : job.phase === 'verifying' ? 'verifying…' : 'loading…';
  return { text, tone: 'busy', bar: null, pending };
}

/** What the right-hand side of a row says. One short thing, never prose. */
export function rowStatus(e: ModelEntry, ctx: RowContext = {}): RowStatus {
  const blocked = blockedReason(e);
  if (blocked) return { text: blocked, tone: 'error', title: e.statusReason ?? undefined, bar: null, pending: false };
  if (ctx.error) return { text: shortReason(ctx.error, 'failed'), tone: 'error', title: ctx.error, bar: null, pending: false };
  const job = ctx.job ?? e.job;
  if (job && jobFailed(job)) {
    return { text: shortReason(job.reason, 'failed'), tone: 'error', title: job.reason ?? undefined, bar: null, pending: false };
  }
  if (job && jobBusy(job)) return jobStatus(job);
  const busy = e.state === 'queued' || e.state === 'downloading' || ctx.installing === true;
  if (busy) {
    const pct = Number.isFinite(e.pct) ? (e.pct as number) : null;
    return { text: pct !== null ? pctText(pct) : e.state === 'queued' ? 'queued' : '0%', tone: 'busy', bar: pct ?? 0, pending: false };
  }
  if (ctx.removing) return { text: 'removing…', tone: 'busy', bar: null, pending: false };
  const plain = (text: string, tone: RowTone, title?: string): RowStatus => ({ text, tone, title, bar: null, pending: false });
  if (e.error) return plain(shortReason(e.error, 'failed'), 'error', e.error);
  if (e.state === 'failed') return plain('download failed', 'error');
  if (e.state === 'damaged') return plain('damaged', 'error');
  if (e.state === 'missing') return plain('files missing', 'error');
  if (e.bundled) return plain('built in', 'muted');
  if (e.group === 'server') return plain('', 'none');
  const size = e.diskBytes ?? e.downloadBytes;
  return plain(size !== null ? sizeLabel(size) : '—', 'muted');
}

/**
 * The facts about a model, one log line each. They go to the app log (the lines the
 * Debug button shows), never into the list. Only what the catalog carried.
 */
export function detailLogLines(e: ModelEntry, event: 'selected' | 'installed'): string[] {
  const lines = [`Model ${event}: ${displayName(e)} (${e.id}${e.variant ? `/${e.variant}` : ''}, ${e.group})`];
  const given = Object.entries(e.details ?? {});
  const has = (key: string) => given.some(([k]) => k.toLowerCase() === key);
  const derived: Array<[string, string | null]> = [
    ['source', sourceLine(e)],
    ['size on disk', e.diskBytes !== null ? formatBytes(e.diskBytes) : null],
    ['version', e.version],
    ['licence', licenceLine(e.licence)],
    ['requirements', e.requiresLine],
    ['evidence', e.evidenceLine],
    ['blocked by', e.blockerSource],
  ];
  for (const [k, v] of derived) if (v && !has(k)) lines.push(`  ${k}: ${v}`);
  for (const [k, v] of given) lines.push(`  ${k}: ${v}`);
  return lines;
}

/** The reply's reason, verbatim, for a card. */
export function replyError(reply: { error?: unknown; data?: unknown }, fallback: string): string {
  const inner = asObject(reply.data);
  return str(reply.error) ?? str(inner?.error) ?? fallback;
}

/** Bytes a Remove reply says it freed (main's installer calls it `freedBytes`). */
export function freedByReply(reply: { data?: unknown; freedBytes?: unknown; bytesFreed?: unknown }): number | null {
  const inner = asObject(reply.data);
  return num(inner?.freedBytes) ?? num(inner?.bytesFreed) ?? num(reply.freedBytes) ?? num(reply.bytesFreed);
}

/** A reply that says the user (or a queue flush) stopped the install, not that it broke. */
export function replyCancelled(reply: { code?: unknown; data?: unknown; cancelled?: unknown }): boolean {
  const inner = asObject(reply.data);
  return reply.code === 'CANCELLED' || inner?.code === 'CANCELLED' || reply.cancelled === true || inner?.cancelled === true;
}
