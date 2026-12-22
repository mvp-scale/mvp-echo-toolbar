/**
 * Saving and testing the hosted endpoint from Settings. Pure apart from the
 * `invoke` it is handed, so it is testable without a DOM.
 */
import type { EndpointProbe } from './engine-status-label';
import { DeadlineError } from './deadlines';
import { NO_REPLY_MESSAGE } from './ipc-deadlines';

type Invoke = (channel: string, ...args: unknown[]) => Promise<any>;
export interface EndpointDraft { endpointUrl: string; apiKey: string }

/** @returns null when saved, otherwise the reason to show next to the field. */
export async function saveEndpoint(invoke: Invoke, draft: EndpointDraft): Promise<string | null> {
  try {
    const result = await invoke('cloud:configure', draft);
    return result?.success === false ? (result.error || 'Could not save the settings') : null;
  } catch {
    return 'Could not save the settings';
  }
}

/**
 * Save, then test. A refused save stops here: testing would probe the PREVIOUS
 * address and report its result against the one on screen.
 */
export async function saveAndTestEndpoint(invoke: Invoke, draft: EndpointDraft): Promise<EndpointProbe> {
  const refused = await saveEndpoint(invoke, draft);
  if (refused) return { ok: false, error: refused };
  return testEndpoint(invoke);
}

/** Ask the saved address what it offers. Saves nothing. */
export async function testEndpoint(invoke: Invoke): Promise<EndpointProbe> {
  let result: any;
  try {
    result = await invoke('cloud:test-connection');
  } catch (error) {
    if (!(error instanceof DeadlineError)) throw error;
    return { ok: false, error: NO_REPLY_MESSAGE };
  }
  return {
    ok: !!result?.success,
    status: result?.status ?? null,
    error: result?.error ?? null,
    modelCount: result?.modelCount ?? null,
    modelNames: result?.modelNames ?? [],
  };
}

/**
 * One app-config setting. A refusal comes back as a reply, not a rejection.
 * @returns null when saved, otherwise the reason to show.
 */
export async function saveAppSetting(invoke: Invoke, updates: Record<string, unknown>): Promise<string | null> {
  try {
    const result = await invoke('app-config:set', updates);
    return result?.success === false ? (result.error || 'Could not save the settings') : null;
  } catch (error) {
    return error instanceof DeadlineError ? NO_REPLY_MESSAGE : 'Could not save the settings';
  }
}
