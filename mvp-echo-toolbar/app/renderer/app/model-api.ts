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
  /** Registry status: ready | experimental | unavailable | retired. */
  status?: string;
  statusReason?: string | null;
  /** Hand-written short reason (<=30 chars) for an unavailable row. */
  shortReason?: string | null;
  variant?: string | null;
  bundled?: boolean;
  selected?: boolean;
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
