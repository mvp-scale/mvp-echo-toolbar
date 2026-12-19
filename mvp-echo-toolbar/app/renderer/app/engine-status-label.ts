/**
 * Turn the engine record into something honest to display.
 *
 * StatusIndicator previously took no props and rendered a hardcoded green dot
 * and the literal "Ready". The one window a user opens to find out what is
 * wrong asserted that nothing was — including throughout the Electron 43
 * failure, where the worker was blocked, the orchestrator never became ready
 * and the hotkey was dead.
 *
 * Pure, so the rules are testable without a DOM.
 */

import type { EngineStateRecord } from './capture-plan';
import { switchOn } from './switches';

export type StatusTone = 'ok' | 'busy' | 'error' | 'idle';

export interface StatusLabel {
  label: string;
  tone: StatusTone;
  /** Which engine is actually in use, when there is one. */
  detail: string | null;
  /** The compact model name ('Parakeet 110m'), when the caller knew it. Never a raw id. */
  modelName?: string | null;
}

/**
 * The compact name of the model in use: the catalog's `short` (else its label).
 * A server model is named by the server, so its id is already the name. A local
 * or GPU id with no catalog entry yet is never shown raw: the name is omitted.
 */
export function modelNameFor(
  state: { engine: string; modelId: string } | null,
  entries: ReadonlyArray<{ id: string; short?: string | null; label?: string | null }> | null | undefined,
): string | null {
  if (!state || !state.modelId) return null;
  const hit = (entries ?? []).find((e) => e.id === state.modelId);
  const named = hit ? (hit.short || hit.label || null) : null;
  if (named) return named;
  return state.engine === 'remote' ? state.modelId : null;
}

export interface FooterName { id: string; short?: string | null; label?: string | null; group?: string }

export interface FooterLine {
  /** `Ready · Redux · GPU`: state, the chosen view's model, where it runs. */
  text: string;
  tone: StatusTone;
}

const GROUP_NAMES: Record<string, string> = { cpu: 'CPU', webgpu: 'GPU', server: 'Server' };

/** `name · where` for one mode's model. A local or GPU id is never shown raw. */
function footerChoice(modelId: string | undefined, entries: ReadonlyArray<FooterName> | null | undefined): string {
  if (!modelId) return '…';
  const group = (entries ?? []).find((e) => e.id === modelId)?.group
    ?? (modelId.startsWith('webgpu-') ? 'webgpu' : modelId.startsWith('local-') ? 'cpu' : 'server');
  const engine = group === 'server' ? 'remote' : group;
  const name = modelNameFor({ engine, modelId }, entries) ?? '…';
  return `${name} · ${GROUP_NAMES[group] ?? group}`;
}

/** The state in one word, as the engine record has it. */
function stateWord(state: EngineStateRecord): string {
  switch (state.status) {
    case 'ready': return 'Ready';
    case 'loading': return 'Loading';
    case 'downloading': {
      const pct = state.progress?.pct;
      return Number.isFinite(pct) ? `Downloading ${pct}%` : 'Downloading';
    }
    case 'failed': return 'Failed';
    case 'unusable': return 'Unavailable';
    // Only the GPU engine has anything to load.
    default: return state.engine === 'webgpu' ? 'Starting' : 'Ready';
  }
}

/** The popup footer: one line for the Recorded or Live model. */
export function footerLine(
  state: (EngineStateRecord & { recordedModelId?: string; liveModelId?: string }) | null,
  entries: ReadonlyArray<FooterName> | null | undefined,
  mode: 'recorded' | 'live' = 'recorded',
): FooterLine {
  if (!state) return { text: 'Connecting…', tone: 'idle' };
  const modelId = (mode === 'live' ? state.liveModelId : state.recordedModelId) ?? state.modelId;
  const choice = footerChoice(modelId, entries);
  // The record is about the resident model. Another view's CPU or server model loads nothing.
  if (modelId !== state.modelId && !choice.endsWith(' · GPU')) return { text: `Ready · ${choice}`, tone: 'ok' };
  return { text: `${stateWord(state)} · ${choice}`, tone: statusLabel(state).tone };
}

const ENGINE_NAMES: Record<string, string> = {
  webgpu: 'GPU',
  local: 'CPU',
  remote: 'Server',
};

/** The outcome of one Test Connection, as main reports it. */
export interface EndpointProbe {
  ok: boolean;
  /** HTTP status, when there was a response at all. */
  status?: number | null;
  error?: string | null;
  /** How many models the server offered, when it answered. */
  modelCount?: number | null;
}

/**
 * Describe the hosted endpoint using only what was actually observed.
 *
 * The word "Connected" is gone deliberately. It was shown whenever a URL string
 * was non-empty, so typing into the box turned the dot green — and it conflated
 * four separate facts: a URL exists, the host answered, the key was accepted,
 * and a model can be switched.
 *
 * This reports the two we can genuinely establish: whether the host answered,
 * and what it offered. It never claims the key was accepted on a 200, because a
 * server that does not check keys returns 200 to anyone — the one at
 * 192.168.1.169:20300 does exactly that today. Rejection IS provable, so a
 * 401/403 is reported as such. That makes this correct against a server with
 * auth and one without, which is the point.
 */
export function endpointStatusLabel(
  { url, testing = false, probe = null }:
  { url?: string | null; testing?: boolean; probe?: EndpointProbe | null },
): StatusLabel {
  if (!url) return { label: 'Not configured', tone: 'idle', detail: null };
  if (testing) return { label: 'Testing…', tone: 'busy', detail: null };
  if (!probe) return { label: 'Not tested', tone: 'idle', detail: null };

  if (probe.ok) {
    const n = probe.modelCount ?? null;
    return {
      label: 'Reachable',
      tone: 'ok',
      detail: n === null ? null : `${n} model${n === 1 ? '' : 's'}`,
    };
  }

  if (probe.status === 401 || probe.status === 403) {
    return { label: 'Key rejected', tone: 'error', detail: null };
  }

  return { label: probe.error || 'Unreachable', tone: 'error', detail: null };
}

export function statusLabel(state: EngineStateRecord | null, modelName: string | null = null): StatusLabel {
  // No record yet is genuinely unknown. Rendering it as Ready is the specific
  // dishonesty this function exists to remove.
  if (!state) return { label: 'Connecting…', tone: 'idle', detail: null, modelName: null };

  const engineName = ENGINE_NAMES[state.engine] ?? state.engine;

  switch (state.status) {
    case 'ready':
      return { label: 'Ready', tone: 'ok', detail: engineName, modelName };
    case 'downloading': {
      // Deliberately distinct from 'loading'. Warming a cached model takes ~20s
      // and moves no bytes; fetching the encoder takes ~90s and moves 1.2GB.
      // One word for both is why a blocked press promised "ready shortly" when
      // it might have been minutes.
      const pct = state.progress?.pct;
      return {
        label: Number.isFinite(pct)
          ? `Downloading ${engineName} model — ${pct}%`
          : `Downloading ${engineName} model…`,
        tone: 'busy',
        detail: engineName,
        modelName,
      };
    }
    case 'loading':
      // No number here, ever. There are no bytes in flight to report, so any
      // percentage would be invented — which is the dishonesty this whole
      // module exists to remove.
      return { label: `Loading ${engineName} model…`, tone: 'busy', detail: engineName, modelName };
    case 'failed': {
      const what = state.failure?.kind === 'transport'
        ? `Could not get ${engineName} model`
        : `${engineName} model failed to load`;
      // With the re-grant off a press stops working once the retries are used
      // up, and this window cannot count them. Selecting again always retries.
      const how = switchOn('hotkeyRegrant') ? 'press the hotkey' : `select ${engineName} again in Settings`;
      return { label: `${what} — ${how} to retry`, tone: 'error', detail: engineName, modelName };
    }
    case 'unusable':
      // Prefer the record's own reason — it is written by whatever made the
      // demotion and is more specific than anything invented here.
      return { label: state.reason || `${engineName} unavailable`, tone: 'error', detail: engineName, modelName };
    default:
      // Only the GPU engine has anything to load. A CPU or server record stays
      // 'unknown' for good, and used to read "Starting up…" for good.
      return state.engine === 'webgpu'
        ? { label: 'Starting up…', tone: 'idle', detail: engineName, modelName }
        : { label: 'Ready', tone: 'ok', detail: engineName, modelName };
  }
}
