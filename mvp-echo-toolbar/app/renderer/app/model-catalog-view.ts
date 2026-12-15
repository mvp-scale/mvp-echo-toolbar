/**
 * Pure view logic for the model picker: no React, no IPC, no DOM.
 *
 * `normalizeCatalog` is the ONE place a wire field name is read, so a change in
 * what main sends is an edit here and nowhere else. Everything after it works on
 * `ModelEntry`.
 *
 * The picker is one line per model. The rules that matter live here, where a test
 * can reach them without a screen:
 *   - a model that cannot run here (unavailable, runtime missing, not published)
 *     is a normal row whose click changes nothing and whose reason is its status;
 *   - the selected model and the bundled one cannot be removed or re-downloaded;
 *   - a number is shown only if the catalog carried it (no invented quality);
 *   - the facts about a model (source, path, licence...) go to the log, not the list.
 */
import type { WireCatalogEntry } from './model-api';

export type Group = 'cpu' | 'webgpu' | 'server';
export type ModelStatus = 'ready' | 'experimental' | 'unavailable' | 'retired';
export type StateKind =
  | 'installed' | 'not-installed' | 'queued' | 'downloading' | 'damaged' | 'missing' | 'partial' | 'failed';

export interface Licence { spdx: string | null; attribution: string | null; url: string | null }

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
  state: StateKind;
  /** 0-100 while downloading, else null. */
  pct: number | null;
  downloadBytes: number | null;
  diskBytes: number | null;
  licence: Licence | null;
  requiresLine: string | null;
  /** Where its files download from; null when main did not say. */
  source: 'mirror' | 'huggingface' | 'none' | null;
  error: string | null;
}

export const GROUP_TITLES: Record<Group, string> = {
  cpu: 'CPU',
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
  return s === 'experimental' || s === 'unavailable' || s === 'retired' ? s : 'ready';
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
    state,
    pct,
    downloadBytes,
    diskBytes,
    licence: licenceOf(raw),
    requiresLine: requiresLineOf(raw),
    source: raw.source === 'mirror' || raw.source === 'huggingface' || raw.source === 'none' ? raw.source : null,
    error: str(raw.error) ?? (raw.reachable === false ? 'Server not reachable' : null),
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

export interface CatalogGroups {
  cpu: ModelEntry[];
  webgpu: ModelEntry[];
  server: ModelEntry[];
}

/**
 * A model that cannot run in this build: the registry says unavailable, its
 * runtime is missing, or it is retired with nothing on disk. It is still a row;
 * clicking it changes nothing. A server row is never unavailable: the server owns it.
 */
export function isUnavailable(e: ModelEntry): boolean {
  if (e.group === 'server') return false;
  return e.status === 'unavailable'
    || !e.loaderAvailable
    || (e.status === 'retired' && e.state !== 'installed' && !e.selected);
}

export function groupCatalog(entries: ModelEntry[]): CatalogGroups {
  const out: CatalogGroups = { cpu: [], webgpu: [], server: [] };
  for (const e of entries) out[e.group].push(e);
  // Rows that can run come first, the ones that cannot sink; registry order inside each half.
  for (const g of Object.keys(out) as Group[]) {
    out[g] = [...out[g].filter((e) => !isUnavailable(e)), ...out[g].filter(isUnavailable)];
  }
  return out;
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

/** One short red phrase from a long reason: first sentence, no "Experimental:", clipped. */
export function shortReason(reason: string | null | undefined, fallback = 'unavailable'): string {
  const first = String(reason ?? '').trim().split(/(?<=[.!?])\s/)[0]
    .replace(/^Experimental:\s*/i, '').replace(/[.!?]+$/, '').trim();
  if (!first) return fallback;
  const text = first.charAt(0).toLowerCase() + first.slice(1);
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
}

export interface RowContext {
  /** An install call from this window is in flight. */
  installing?: boolean;
  pending?: 'switch' | 'remove' | null;
  /** The last failure on this row, as main wrote it. */
  error?: string | null;
  /** The engine's own record, only for the selected model. */
  live?: { status: string; pct?: number | null } | null;
}

const pctText = (pct: number) => `${Math.round(pct)}%`;

/** What the right-hand side of a row says. One short thing, never prose. */
export function rowStatus(e: ModelEntry, ctx: RowContext = {}): RowStatus {
  const blocked = blockedReason(e);
  if (blocked) return { text: blocked, tone: 'error', title: e.statusReason ?? undefined, bar: null };
  if (ctx.error) return { text: shortReason(ctx.error, 'failed'), tone: 'error', title: ctx.error, bar: null };
  const busy = e.state === 'queued' || e.state === 'downloading' || ctx.installing === true;
  if (busy) {
    const pct = Number.isFinite(e.pct) ? (e.pct as number) : null;
    return { text: pct !== null ? pctText(pct) : e.state === 'queued' ? 'queued' : '0%', tone: 'busy', bar: pct ?? 0 };
  }
  if (ctx.pending === 'switch') return { text: 'switching…', tone: 'busy', bar: null };
  if (ctx.pending === 'remove') return { text: 'removing…', tone: 'busy', bar: null };
  if (e.selected && ctx.live) {
    if (ctx.live.status === 'failed') return { text: 'failed to load', tone: 'error', bar: null };
    if (ctx.live.status === 'loading') return { text: 'loading…', tone: 'busy', bar: null };
    if (ctx.live.status === 'downloading') {
      return Number.isFinite(ctx.live.pct)
        ? { text: pctText(ctx.live.pct as number), tone: 'busy', bar: ctx.live.pct as number }
        : { text: 'downloading…', tone: 'busy', bar: null };
    }
  }
  if (e.error) return { text: shortReason(e.error, 'failed'), tone: 'error', title: e.error, bar: null };
  if (e.state === 'failed') return { text: 'download failed', tone: 'error', bar: null };
  if (e.state === 'damaged') return { text: 'damaged', tone: 'error', bar: null };
  if (e.state === 'missing') return { text: 'files missing', tone: 'error', bar: null };
  if (e.bundled) return { text: 'built in', tone: 'muted', bar: null };
  if (e.group === 'server') return { text: '', tone: 'none', bar: null };
  const size = e.diskBytes ?? e.downloadBytes;
  return { text: size !== null ? sizeLabel(size) : '—', tone: 'muted', bar: null };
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
  ];
  for (const [k, v] of derived) if (v && !has(k)) lines.push(`  ${k}: ${v}`);
  for (const [k, v] of given) lines.push(`  ${k}: ${v}`);
  return lines;
}

/** An install reply that means "the files are on disk now" (not queued, not failed). */
export function installSucceeded(reply: { success?: boolean; data?: unknown; state?: unknown }): boolean {
  if (reply.success !== true) return false;
  const inner = asObject(reply.data);
  if (inner && inner.success === false) return false;
  const state = String(inner?.state ?? reply.state ?? 'installed');
  return state === 'installed';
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

/** An install reply that was only an acknowledgement: the work continues in main. */
export function installAcknowledged(reply: { success?: boolean; data?: unknown; state?: unknown }): boolean {
  if (reply.success !== true) return false;
  const inner = asObject(reply.data);
  const state = String(inner?.state ?? reply.state ?? '');
  return state === 'queued' || state === 'installing' || state === 'downloading';
}
