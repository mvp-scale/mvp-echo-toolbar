/**
 * Pure view logic for the model picker: no React, no IPC, no DOM.
 *
 * `normalizeCatalog` is the ONE place a wire field name is read, so a change in
 * what main sends is an edit here and nowhere else. Everything after it works on
 * `ModelEntry`.
 *
 * The rules that matter live here, where a test can reach them without a screen:
 *   - an unavailable model can never be installed (it gets no action at all);
 *   - the selected model cannot be removed (main refuses it too: "switch first");
 *   - the experimental confirm applies to Install and Install-and-use only;
 *   - a number is shown only if the catalog carried it (no invented quality).
 */
import type { WireCatalogEntry } from './model-api';

export type Group = 'cpu' | 'webgpu' | 'server';
export type ModelStatus = 'ready' | 'experimental' | 'unavailable' | 'retired';
export type StateKind =
  | 'installed' | 'not-installed' | 'queued' | 'downloading' | 'damaged' | 'missing' | 'partial' | 'failed';
export type ActionId =
  | 'install' | 'install-use' | 'use' | 'cancel' | 'retry' | 'repair' | 'remove' | 'verify';
export type Tone = 'ok' | 'busy' | 'warn' | 'error' | 'muted';

export interface Licence { spdx: string | null; attribution: string | null; url: string | null }

export interface ModelEntry {
  id: string;
  label: string;
  publisher: string | null;
  languages: string[];
  group: Group;
  status: ModelStatus;
  statusReason: string | null;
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
  measuredLine: string | null;
  error: string | null;
}

export const GROUP_TITLES: Record<Group, string> = {
  cpu: 'CPU (this PC)',
  webgpu: 'GPU – WebGPU (this PC)',
  server: 'Server (URL)',
};
export const NOT_AVAILABLE_TITLE = 'Not available in this version';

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

const humanKey = (k: string) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');

/** Harness numbers only. Absent, empty or all-null means no line at all. */
function measuredLineOf(raw: WireCatalogEntry): string | null {
  const m = raw.measured;
  if (typeof m === 'string') return str(m);
  if (Array.isArray(m)) {
    const items = m.map((x) => (typeof x === 'string' ? x : asObject(x) ? `${asObject(x)!.label ?? ''} ${asObject(x)!.value ?? ''}`.trim() : ''))
      .filter(Boolean);
    return items.length ? items.join(' · ') : null;
  }
  const o = asObject(m);
  if (!o) return null;
  const items: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'number' && Number.isFinite(v)) items.push(`${humanKey(k)} ${v}`);
    else if (typeof v === 'string' && v.trim()) items.push(`${humanKey(k)} ${v}`);
  }
  return items.length ? items.join(' · ') : null;
}

export function normalizeEntry(raw: WireCatalogEntry): ModelEntry | null {
  if (!raw || typeof raw.id !== 'string' || !raw.id) return null;
  const { state, pct } = stateOf(raw);
  const { downloadBytes, diskBytes } = sizesOf(raw);
  return {
    id: raw.id,
    label: str(raw.label) ?? raw.id,
    publisher: str(raw.publisher),
    languages: Array.isArray(raw.languages) ? raw.languages.filter((l) => typeof l === 'string') : [],
    group: groupOf(raw),
    status: statusOf(raw),
    statusReason: str(raw.statusReason),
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
    measuredLine: measuredLineOf(raw),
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
  /** Collapsed under "Not available in this version". */
  unavailable: ModelEntry[];
}

/**
 * Shown under "Not available in this version": nothing here can be installed.
 * A retired row counts only while nothing of it is on disk and it is not chosen.
 * A server row is never "unavailable": the server owns it.
 */
export function isUnavailable(e: ModelEntry): boolean {
  if (e.group === 'server') return false;
  return e.status === 'unavailable'
    || (e.status === 'retired' && e.state !== 'installed' && !e.selected);
}

/** Unavailable rows leave their engine group. */
export function groupCatalog(entries: ModelEntry[]): CatalogGroups {
  const out: CatalogGroups = { cpu: [], webgpu: [], server: [], unavailable: [] };
  for (const e of entries) {
    if (isUnavailable(e)) out.unavailable.push(e);
    else out[e.group].push(e);
  }
  return out;
}

export function formatBytes(n: number): string {
  const MB = 1024 * 1024;
  return n >= 1024 * MB ? `${(n / (1024 * MB)).toFixed(2)} GB` : `${(n / MB).toFixed(1)} MB`;
}

/** "English · 1.15 GB download" style single line; only facts the catalog gave. */
export function detailLine(e: ModelEntry): string {
  const parts: string[] = [];
  if (e.publisher) parts.push(e.publisher);
  if (e.languages.length) parts.push(e.languages.join(', '));
  if (e.downloadBytes !== null) parts.push(`${formatBytes(e.downloadBytes)} download`);
  if (e.diskBytes !== null && e.diskBytes !== e.downloadBytes) parts.push(`${formatBytes(e.diskBytes)} on disk`);
  return parts.join(' · ');
}

export function licenceLine(l: Licence | null): string | null {
  if (!l) return null;
  const text = [l.spdx, l.attribution].filter(Boolean).join(' · ');
  return text || null;
}

export const NOT_MIRRORED_REASON = 'not mirrored yet';

/** The "Downloads from" line; null for a server row, a bundled model or an unknown source. */
export function sourceLine(e: ModelEntry): string | null {
  if (e.group === 'server' || e.bundled) return null;
  if (e.source === 'mirror') return 'Downloads from: GitHub mirror';
  if (e.source === 'huggingface') return 'Downloads from: Hugging Face (pinned revision)';
  return null;
}

export interface CardContext {
  /** An install request is in flight from this window. */
  installing?: boolean;
  /** A switch / remove / verify call is in flight for this card. */
  pending?: 'switch' | 'remove' | 'verify' | null;
  /** The engine's own record, only for the selected model. */
  live?: { status: string; pct?: number | null } | null;
}

export interface Chip { label: string; tone: Tone }

export function chipFor(e: ModelEntry, ctx: CardContext = {}): Chip {
  if (isUnavailable(e)) return { label: 'Unavailable', tone: 'muted' };
  if (ctx.pending === 'switch') return { label: 'Switching...', tone: 'busy' };
  if (ctx.pending === 'remove') return { label: 'Removing...', tone: 'busy' };
  if (ctx.pending === 'verify') return { label: 'Verifying...', tone: 'busy' };
  if (e.selected && ctx.live) {
    if (ctx.live.status === 'failed') return { label: 'Failed to load', tone: 'error' };
    if (ctx.live.status === 'loading') return { label: 'Loading...', tone: 'busy' };
    if (ctx.live.status === 'downloading') {
      return Number.isFinite(ctx.live.pct)
        ? { label: `Downloading ${Math.round(ctx.live.pct as number)}%`, tone: 'busy' }
        : { label: 'Downloading...', tone: 'busy' };
    }
  }
  if (e.group === 'server') return { label: e.selected ? 'In use' : 'Server', tone: e.selected ? 'ok' : 'muted' };
  switch (e.state) {
    case 'downloading':
      return { label: Number.isFinite(e.pct) ? `Downloading ${Math.round(e.pct as number)}%` : 'Downloading...', tone: 'busy' };
    case 'queued': return { label: 'Queued', tone: 'busy' };
    case 'damaged': return { label: 'Damaged', tone: 'error' };
    case 'missing': return { label: 'Missing', tone: 'error' };
    case 'partial': return { label: 'Partly downloaded', tone: 'warn' };
    case 'failed': return { label: 'Failed', tone: 'error' };
    case 'installed': return { label: 'Installed', tone: 'ok' };
    default:
      return ctx.installing ? { label: 'Queued', tone: 'busy' } : { label: 'Not installed', tone: 'muted' };
  }
}

export interface Action { id: ActionId; label: string; /** Shown, but cannot be pressed: why. */ disabled?: string }
const A = (id: ActionId, label: string): Action => ({ id, label });
const INSTALLING: ReadonlySet<ActionId> = new Set(['install', 'install-use', 'repair', 'retry']);

/**
 * The buttons a card offers, in order. An unavailable row gets none: there is no
 * code path from this list to an install of it.
 */
export function actionsFor(e: ModelEntry, ctx: CardContext = {}): Action[] {
  const actions = baseActionsFor(e, ctx);
  // A row with no download source cannot be fetched: show why instead of a button that fails.
  if (e.source !== 'none' || e.group === 'server' || e.bundled) return actions;
  return actions.map((a) => (INSTALLING.has(a.id) ? { ...a, disabled: NOT_MIRRORED_REASON } : a));
}

function baseActionsFor(e: ModelEntry, ctx: CardContext): Action[] {
  if (ctx.pending) return [];
  const loadFailed = e.selected && ctx.live?.status === 'failed';
  if (e.group === 'server') return e.selected && !loadFailed ? [] : [A('use', loadFailed ? 'Retry' : 'Use')];
  if (isUnavailable(e)) return [];

  const busy = e.state === 'queued' || e.state === 'downloading' || ctx.installing === true;
  if (busy) return [A('cancel', 'Cancel')];

  const canInstall = e.status === 'ready' || e.status === 'experimental';
  const use = loadFailed ? [A('use', 'Retry')] : e.selected ? [] : [A('use', 'Use')];
  const remove = e.selected || e.bundled ? [] : [A('remove', 'Remove')];

  switch (e.state) {
    case 'installed':
      return [...use, ...(e.bundled ? [] : [A('verify', 'Verify')]), ...remove];
    case 'damaged':
      return [...(canInstall ? [A('repair', 'Repair')] : []), A('verify', 'Verify'), ...remove];
    case 'missing':
      return canInstall ? [A('repair', 'Repair')] : [];
    case 'partial':
      return [...(canInstall ? [A('retry', 'Retry')] : []), ...remove];
    case 'failed':
      return canInstall ? [A('retry', 'Retry')] : [];
    default:
      return canInstall ? [A('install', 'Install'), A('install-use', 'Install and use')] : [];
  }
}

/** Experimental models install only after the user confirms; nothing else asks. */
export function needsExperimentalConfirm(e: ModelEntry, action: ActionId): boolean {
  return e.status === 'experimental' && (action === 'install' || action === 'install-use');
}

/** What the Remove confirm says it will free; null when the catalog gave no size. */
export function freedBytesFor(e: ModelEntry): number | null {
  return e.diskBytes ?? e.downloadBytes;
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
