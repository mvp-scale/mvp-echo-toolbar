/**
 * The renderer's whole view of the model-install IPC (`window.electron.model`).
 *
 * Main (WP4) and preload own the real channels. Everything the picker needs from
 * them is written down HERE, narrowly, so a renamed channel or a changed field is
 * a one-file fix: `getModelBridge` for a method name, `normalizeCatalog`
 * (model-catalog-view.ts) for a field name.
 *
 * Every reply is `{ success, data?, error? }`. A thrown error is turned into that
 * shape by `callModel`, so callers handle one failure shape, not two.
 */

import { DeadlineError } from './deadlines';
import { NO_REPLY_MESSAGE } from './ipc-deadlines';

export interface ModelReply<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  [extra: string]: unknown;
}

/** What `model.catalog()` carries per model. Every field is read defensively. */
export interface WireCatalogEntry {
  id: string;
  label?: string;
  /** Compact name for the one-line row (the row shows `short || label`). */
  short?: string | null;
  /** Facts for the log only: path, installed date, version... */
  details?: Record<string, unknown> | null;
  version?: string | null;
  /** False when the runtime that would run the model is not in this build. */
  loaderAvailable?: boolean;
  publisher?: string | null;
  languages?: string[] | null;
  /** 'cpu' | 'webgpu' | 'server' (older spellings 'local' / 'gpu' / 'remote' are mapped). */
  group?: string;
  engine?: string;
  /** Registry status: ready | unproven | unavailable | retired. */
  status?: string;
  statusReason?: string | null;
  /** Hand-written short reason (<=30 chars) for an unavailable row. */
  shortReason?: string | null;
  variant?: string | null;
  bundled?: boolean;
  selected?: boolean;
  /** Stars per mode and axis, from the registry. */
  ratings?: unknown;
  hiddenByDefault?: boolean;
  /** Catalog fallback for a job in flight (same shape as `model:selection` `jobs[id]`). */
  job?: WireJob | null;
  /** Server rows only: false when a saved choice's server is not answering. */
  reachable?: boolean;
  sizes?: unknown;
  /** The state chip: installed | not-installed | queued | downloading | damaged | missing | partial | failed. */
  state?: string | { kind?: string; pct?: number | null } | null;
  progress?: { pct?: number | null } | null;
  licence?: unknown;
  requires?: unknown;
  measured?: unknown;
  lastUsedAt?: string | null;
  /** Where the files come from: 'mirror' (GitHub release) | 'huggingface' (pinned revision) | 'none' (not published yet). */
  source?: string | null;
  actions?: string[];
  error?: string | null;
}

/** One model's progress in main's selection controller (`model:selection` `jobs[id]`). */
export interface WireJob {
  phase?: string;
  pct?: number | null;
  reason?: string | null;
  code?: string | null;
}

/** The push `model:selection`: main's whole selection state, newest `rev` wins. */
export interface WireSelection {
  rev?: number;
  active?: { modelId?: string; engine?: string } | null;
  /** Each hotkey's model. */
  choices?: { recorded?: string; live?: string } | null;
  pending?: { modelId?: string; jobId?: string | number; mode?: string } | null;
  jobs?: Record<string, WireJob> | null;
}

/** The reply to `select`: flat, as main sends it (not wrapped in `{success, data}`). */
export interface SelectReply {
  accepted: boolean;
  jobId?: string | number;
  code?: string;
  reason?: string;
}

export interface InstallProgressEvent {
  modelId: string;
  variant?: string;
  file?: string;
  loaded?: number;
  total?: number;
  pct?: number | null;
}

type Unsubscribe = (() => void) | void;

export interface ModelBridge {
  catalog(): PromiseLike<ModelReply>;
  /** `force: true` fetches every file again (Re-download). */
  install(modelId: string, variant?: string | null, opts?: { force?: boolean }): PromiseLike<ModelReply>;
  cancel(modelId: string, variant?: string | null): PromiseLike<ModelReply>;
  remove(modelId: string, variant?: string | null): PromiseLike<ModelReply>;
  /**
   * THE ONE ACTION: pick a model. Main downloads, verifies and loads it, and
   * switches only when it works; a newer select supersedes an older one.
   * Replies at once `{accepted:true, jobId}` or `{accepted:false, code, reason}`.
   */
  select(modelId: string, mode?: 'recorded' | 'live'): PromiseLike<SelectReply>;
  /** Optional snapshot of the current selection (a remounted panel asks once). */
  selection?(): PromiseLike<unknown>;
  /** Subscribe to `model:selection` pushes; returns the unsubscribe. */
  onSelection(callback: (selection: WireSelection) => void): Unsubscribe;
  onCatalogChanged(callback: (event?: unknown) => void): Unsubscribe;
  onInstallProgress(callback: (event: InstallProgressEvent) => void): Unsubscribe;
}

/** `window.electron.model` (preload.js), or null outside Electron / before preload exposes it. */
export function getModelBridge(): ModelBridge | null {
  const bridge = (globalThis as any).window?.electron?.model;
  return bridge && typeof bridge.catalog === 'function' ? (bridge as ModelBridge) : null;
}

/** Run one bridge call; a throw or a non-object reply becomes `{success:false, error}`. */
export async function callModel(work: () => PromiseLike<ModelReply>): Promise<ModelReply> {
  try {
    const reply = await work();
    if (reply && typeof reply === 'object') return reply;
    return { success: false, error: 'No answer from the app' };
  } catch (error) {
    if (error instanceof DeadlineError) return { success: false, error: NO_REPLY_MESSAGE, code: 'NO_REPLY' };
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** `select`, with a throw or a silent main turned into a rejected reply (never a throw). */
export async function callSelect(work: () => PromiseLike<SelectReply>): Promise<SelectReply> {
  try {
    const reply = await work();
    if (reply && typeof reply === 'object') return reply;
    return { accepted: false, code: 'NO_REPLY', reason: 'No answer from the app' };
  } catch (error) {
    if (error instanceof DeadlineError) return { accepted: false, code: 'NO_REPLY', reason: NO_REPLY_MESSAGE };
    return { accepted: false, code: 'ERROR', reason: error instanceof Error ? error.message : String(error) };
  }
}
