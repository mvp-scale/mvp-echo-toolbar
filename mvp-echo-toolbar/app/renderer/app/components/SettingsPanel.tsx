import { useState, useEffect, useCallback, useRef } from 'react';
import { endpointStatusLabel, type EndpointProbe } from '../engine-status-label';
import { saveEndpoint, saveAndTestEndpoint, saveAppSetting } from '../endpoint-save';
import type { EngineStateRecord } from '../capture-plan';
import { DeadlineError, withDeadline } from '../deadlines';
import {
  boundedIpc, ipcDeadlineMs, settleOrLate, gpuInfoAfterCheckError, NO_REPLY_MESSAGE, IPC_REPLY_DEADLINE_MS,
} from '../ipc-deadlines';
import { ilog } from '../diag';
import { callModel, getModelBridge, type InstallProgressEvent } from '../model-api';
import {
  GROUP_TITLES, blockedReason, canManage, detailLogLines, groupCatalog, installAcknowledged,
  installSucceeded, needsDownload, normalizeCatalog, replyCancelled, replyError, rowStatus,
  type ModelEntry, type RowContext,
} from '../model-catalog-view';
import ModelRow from './ModelRow';
import ShortcutsRow from './ShortcutsRow';

/** What one row is doing or saying right now. Cleared by the next action on it. */
interface CardUi {
  /** An install call from this window is in flight. */
  installing?: boolean;
  pending?: 'switch' | 'remove';
  /** Why the last action on this row failed, as main wrote it. */
  error?: string;
}

type MicReadinessMode = 'keep-ready' | 'release-each';

/** Long enough to cover normal typing, short enough to feel like autosave. */
const SAVE_DEBOUNCE_MS = 700;

/** The engine's own record, only for the selected model, only while it says something. */
function liveFor(e: ModelEntry, engineState: EngineStateRecord | null): RowContext['live'] {
  return e.selected && engineState?.modelId === e.id
    && (engineState.status === 'loading' || engineState.status === 'downloading' || engineState.status === 'failed')
    ? { status: engineState.status, pct: engineState.progress?.pct ?? null }
    : null;
}

/**
 * `engineState` arrives as a prop rather than through a second 'engine:state'
 * subscription, because PopupApp already holds the record for StatusIndicator.
 * A duplicate listener inside this component is what produced the orphaned
 * poll it already had to fix once.
 */
export default function SettingsPanel({ engineState = null }: { engineState?: EngineStateRecord | null }) {
  // Starts EMPTY. It used to be seeded with a real LAN address, so the field
  // displayed a URL that had never been saved — the endpoint looked configured
  // while the adapter had none, and selecting a hosted model failed with
  // "Remote endpoint not configured" for reasons the UI actively contradicted.
  // The literal survives as the placeholder at the input, which is where an
  // example belongs.
  const [endpointUrl, setEndpointUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  /** The picker's rows, from `model:catalog`. null until the first answer. */
  const [catalog, setCatalog] = useState<ModelEntry[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  /** Empty until config, the catalog or the engine record says which model is chosen. */
  const [selectedModelId, setSelectedModelId] = useState('');
  const [cardUi, setCardUi] = useState<Record<string, CardUi>>({});
  /** Download percent per model, from `model:install-progress`. */
  const [progress, setProgress] = useState<Record<string, number>>({});
  /** The row whose hover menu is open. */
  const [menuId, setMenuId] = useState<string | null>(null);
  // What the last Test Connection actually observed. `null` means never tested,
  // which is a different thing from "not working" and is now shown as such.
  const [endpointProbe, setEndpointProbe] = useState<EndpointProbe | null>(null);
  /** Why the last autosave was refused, shown under the address field. */
  const [endpointSaveError, setEndpointSaveError] = useState<string | null>(null);
  const [testingEndpoint, setTestingEndpoint] = useState(false);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [gpuInfo, setGpuInfo] = useState<{ available: boolean; indeterminate?: boolean; adapterName?: string; error?: string } | null>(null);
  const [micReadinessMode, setMicReadinessMode] = useState<MicReadinessMode>('keep-ready');
  const [micIdleReleaseMs, setMicIdleReleaseMs] = useState<number>(30000);
  /** Why the last microphone setting was not saved. */
  const [settingSaveError, setSettingSaveError] = useState<string | null>(null);
  const ipcRef = useRef<any>(null);
  /** Set by the input handlers, so loading config cannot look like an edit. */
  const dirtyRef = useRef(false);
  /** False once unmounted: a late reply must not set state on a gone panel. */
  const aliveRef = useRef(true);
  /** Newest catalog request wins; an older answer arriving late is dropped. */
  const catalogSeqRef = useRef(0);
  /** Installs the user started with "Install and use": switch only after they succeed. */
  const useAfterInstallRef = useRef<Set<string>>(new Set());
  /** Installs main only acknowledged; the catalog says when they finish. */
  const ackedInstallsRef = useRef<Set<string>>(new Set());
  const catalogRef = useRef<ModelEntry[]>([]);
  /** The latest row states, for handlers that must not go stale between renders. */
  const uiRef = useRef<Record<string, CardUi>>({});
  uiRef.current = cardUi;

  const patchUi = useCallback((id: string, patch: Partial<CardUi>) => {
    setCardUi((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }, []);

  /**
   * Reveal the endpoint fields even while a local/webgpu model is selected.
   *
   * Without this the hosted option is unreachable by construction: the fields
   * are hidden whenever a local model is active, and selecting a hosted model
   * FAILS with "Remote endpoint not configured" — so the selection never
   * changes, isLocalMode stays true, and the form you need in order to fix it
   * never appears. Clicking a server card, or "Set server address", opens it.
   */
  const [showEndpointForm, setShowEndpointForm] = useState(false);
  // The catalog knows which group the chosen model is in; the id prefix is only the
  // fallback for the moment before it has answered.
  const selectedGroup = catalog?.find((e) => e.id === selectedModelId)?.group;
  const isLocalMode = !selectedModelId
    || (selectedGroup ? selectedGroup !== 'server'
      : selectedModelId.startsWith('local-') || selectedModelId.startsWith('webgpu-'));
  const endpointFieldsVisible = !isLocalMode || showEndpointForm;

  /** The facts about a model go to the app log (what the Debug button shows), never the list. */
  const logDetails = useCallback((entry: ModelEntry, event: 'selected' | 'installed') => {
    for (const line of detailLogLines(entry, event)) ilog(line);
  }, []);

  /** Switch the engine to one model. Instant for anything already installed. */
  const selectModel = useCallback(async (entry: ModelEntry, { auto = false }: { auto?: boolean } = {}) => {
    const id = entry.id;
    // A selection the user makes cancels every pending "download, then switch": the
    // later explicit choice wins. Only a download's own follow-up (auto) keeps them.
    if (!auto) useAfterInstallRef.current.clear();
    // Clicking a server model always opens the endpoint fields, whether or not
    // the switch then succeeds: that failure is the most likely reason someone
    // needs them.
    if (entry.group === 'server') setShowEndpointForm(true);
    patchUi(id, { pending: 'switch', error: undefined });
    const ipc = ipcRef.current;
    if (!ipc) { patchUi(id, { pending: undefined }); setSelectedModelId(id); return; }
    try {
      const result = await ipc.invoke('engine:switch-model', id);
      if (!aliveRef.current) return;
      if (result?.success) {
        // Main keeps each adapter in step with the engine record. `warning` is a
        // problem WITH the selection, not a failure OF it: the row stays selected.
        setSelectedModelId(id);
        patchUi(id, { pending: undefined });
        if (result.warning) console.warn('Selected, with a warning:', result.warning);
        logDetails(entry, 'selected');
      } else {
        console.error('Model selection rejected:', result?.error);
        patchUi(id, { pending: undefined, error: result?.error || 'Selection rejected' });
      }
    } catch (e) {
      if (!aliveRef.current) return;
      console.error('Model switch error:', e);
      patchUi(id, {
        pending: undefined,
        error: e instanceof DeadlineError ? NO_REPLY_MESSAGE : e instanceof Error ? e.message : 'Switch failed',
      });
    }
  }, [patchUi, logDetails]);

  const refreshCatalog = useCallback(async () => {
    const bridge = getModelBridge();
    if (!bridge) { setCatalogError('The model list is not available in this build.'); return; }
    const seq = ++catalogSeqRef.current;
    const reply = await callModel(() => withDeadline(bridge.catalog(), IPC_REPLY_DEADLINE_MS, 'model:catalog'));
    if (!aliveRef.current || seq !== catalogSeqRef.current) return;
    if (!reply.success) { setCatalogError(reply.error || 'Could not list the models'); return; }
    const entries = normalizeCatalog(reply.data);
    catalogRef.current = entries;
    setCatalog(entries);
    setCatalogError(null);
    const chosen = entries.find((e) => e.selected);
    if (chosen) setSelectedModelId(chosen.id);

    // A download main only acknowledged: the catalog tells us how it ended.
    for (const id of [...ackedInstallsRef.current]) {
      const entry = entries.find((e) => e.id === id);
      if (entry && (entry.state === 'queued' || entry.state === 'downloading')) continue;
      ackedInstallsRef.current.delete(id);
      patchUi(id, { installing: false });
      if (entry?.state === 'installed') logDetails(entry, 'installed');
      if (useAfterInstallRef.current.delete(id) && entry?.state === 'installed') void selectModel(entry, { auto: true });
    }
  }, [patchUi, selectModel, logDetails]);

  // The picker lives off main's pushes: one refetch per catalog change, progress
  // straight into the row. There is no timer.
  useEffect(() => {
    aliveRef.current = true;
    const bridge = getModelBridge();
    void refreshCatalog();
    const offChanged = bridge?.onCatalogChanged?.(() => { void refreshCatalog(); });
    const offProgress = bridge?.onInstallProgress?.((event: InstallProgressEvent) => {
      if (!event?.modelId) return;
      const pct = Number.isFinite(event.pct) ? (event.pct as number)
        : event.total ? Math.round(((event.loaded ?? 0) / event.total) * 100) : null;
      if (pct !== null) setProgress((prev) => ({ ...prev, [event.modelId]: pct }));
    });
    return () => {
      aliveRef.current = false;
      if (typeof offChanged === 'function') offChanged();
      if (typeof offProgress === 'function') offProgress();
    };
  }, [refreshCatalog]);

  // The engine's own record is the truth about which model is chosen.
  const engineModelId = engineState?.modelId ?? null;
  useEffect(() => { if (engineModelId) setSelectedModelId(engineModelId); }, [engineModelId]);

  /** Download a model; with `useAfter`, switch to it once (and only if) it is on disk. */
  const runInstall = useCallback(async (entry: ModelEntry, useAfter: boolean, force = false) => {
    const bridge = getModelBridge();
    const id = entry.id;
    if (!bridge) return;
    patchUi(id, { installing: true, error: undefined });
    if (useAfter) useAfterInstallRef.current.add(id);
    const reply = await callModel(() => (force ? bridge.install(id, entry.variant, { force: true }) : bridge.install(id, entry.variant)));
    if (!aliveRef.current) return;
    if (installAcknowledged(reply)) {
      ackedInstallsRef.current.add(id);
      void refreshCatalog();
      return;
    }
    setProgress((prev) => { const { [id]: _gone, ...rest } = prev; return rest; });
    if (installSucceeded(reply)) {
      patchUi(id, { installing: false });
      await refreshCatalog();
      if (!aliveRef.current) return;
      logDetails(catalogRef.current.find((x) => x.id === id) ?? entry, 'installed');
      // The switch happens only here, after the files are in place: until then
      // the current model keeps working. A click elsewhere has cleared the intent.
      if (useAfterInstallRef.current.delete(id)) await selectModel({ ...entry, selected: false }, { auto: true });
      return;
    }
    useAfterInstallRef.current.delete(id);
    patchUi(id, { installing: false, error: replyCancelled(reply) ? undefined : replyError(reply, 'Install failed') });
    void refreshCatalog();
  }, [patchUi, refreshCatalog, selectModel, logDetails]);

  const runRemove = useCallback(async (entry: ModelEntry): Promise<boolean> => {
    const bridge = getModelBridge();
    if (!bridge) return false;
    patchUi(entry.id, { pending: 'remove', error: undefined });
    const reply = await callModel(() => withDeadline(bridge.remove(entry.id, entry.variant), IPC_REPLY_DEADLINE_MS, 'model:remove'));
    if (!aliveRef.current) return false;
    patchUi(entry.id, reply.success ? { pending: undefined } : { pending: undefined, error: replyError(reply, 'Remove failed') });
    void refreshCatalog();
    return reply.success === true;
  }, [patchUi, refreshCatalog]);

  /** Every file is fetched again by main (`force`); the working copy stays until the new one is in place. Never switches. */
  const runRedownload = useCallback((entry: ModelEntry) => {
    setMenuId(null);
    void runInstall(entry, false, true);
  }, [runInstall]);

  const handleMenuRemove = useCallback((entry: ModelEntry) => { setMenuId(null); void runRemove(entry); }, [runRemove]);

  /**
   * One click on a row is the whole interaction: pick it, fetching its files first
   * when they are missing. The current model keeps working until the new one is ready.
   */
  const handleSelect = useCallback((entry: ModelEntry) => {
    setMenuId(null);
    if (blockedReason(entry)) return; // the reason is already on the row; nothing changes
    const ui = uiRef.current[entry.id] ?? {};
    if (ui.pending) return;
    // A manual click anywhere cancels every earlier "download, then switch".
    useAfterInstallRef.current.clear();
    const busy = entry.state === 'queued' || entry.state === 'downloading' || ui.installing === true;
    if (entry.group === 'server') { void selectModel(entry); return; }
    if (entry.selected) {
      if (liveFor(entry, engineState)?.status === 'failed') void selectModel(entry);
      else if (needsDownload(entry) && !busy) void runInstall(entry, true); // repair the chosen model
      return;
    }
    if (!needsDownload(entry)) { void selectModel(entry); return; }
    if (busy) { useAfterInstallRef.current.add(entry.id); ackedInstallsRef.current.add(entry.id); return; } // already coming: switch when it lands
    void runInstall(entry, true);
  }, [selectModel, runInstall, engineState]);

  // Detect WebGPU on mount
  useEffect(() => {
    const detectGpu = async () => {
      const bridge = (window as any).electron?.ipcRenderer;
      if (!bridge) return;
      const ipc = boundedIpc(bridge);
      try {
        const result = await ipc.invoke('webgpu:check-availability');
        setGpuInfo(result);
      } catch (e) {
        setGpuInfo(gpuInfoAfterCheckError(e));
      }
    };
    detectGpu();
  }, []);

  // Load config on mount
  useEffect(() => {
    const bridge = (window as any).electron?.ipcRenderer;
    const ipc = bridge && boundedIpc(bridge);
    ipcRef.current = ipc;
    if (!ipc) { setConfigLoaded(true); return; }

    const loadConfig = async () => {
      try {
        await settleOrLate<any>(
          bridge.invoke('cloud:get-config'), ipcDeadlineMs('cloud:get-config'), 'cloud:get-config',
          (config) => {
            // Per field: a late answer must not overwrite what was typed since,
            // nor leave an untouched one blank for autosave to write back.
            if (config?.endpointUrl) setEndpointUrl((typed) => typed || config.endpointUrl);
            if (config?.apiKey) setApiKey((typed) => typed || config.apiKey);
            // Only a fallback: the catalog and the engine record know better.
            if (config?.selectedModel) setSelectedModelId((chosen) => chosen || config.selectedModel);
            // Nothing here may set a connection state. Loading a saved URL tells
            // you a string was saved, not that anything is reachable — treating
            // those as the same fact is what turned the dot green on a typed URL.
            // Only once answered: autosave on fields never loaded would blank them.
            setConfigLoaded(true);
          },
        );
      } catch (e) {
        console.error('Failed to load cloud config:', e);
        setConfigLoaded(true);
      }
    };
    void loadConfig();
  }, []);

  // Load mic readiness from app-config on mount
  useEffect(() => {
    const bridge = (window as any).electron?.ipcRenderer;
    if (!bridge) return;
    boundedIpc(bridge).invoke('app-config:get').then((cfg: any) => {
      if (cfg?.micReadinessMode) setMicReadinessMode(cfg.micReadinessMode as MicReadinessMode);
      if (typeof cfg?.micIdleReleaseMs === 'number') setMicIdleReleaseMs(cfg.micIdleReleaseMs);
    }).catch(() => {});
  }, []);

  // Save the endpoint after typing stops — not on every keystroke.
  //
  // This fired once per character. Typing an endpoint produced a series of
  // configure calls against partial values: "1", then "92.168.1.169:203001",
  // then eventually the real URL. Each one was persisted, so the saved endpoint
  // spent most of its life being a prefix of what the user meant, and any
  // verification of it would have to be invalidated by every keystroke too.
  //
  // `dirtyRef` gates on an actual user edit rather than on `configLoaded`. The
  // mount-time write it prevents is the one that used to erase the endpoint
  // outright, back when cloud:get-config returned the wrong adapter's config
  // and the fields were therefore blank.
  useEffect(() => {
    if (!configLoaded || !dirtyRef.current) return;
    const ipc = ipcRef.current;
    if (!ipc) return;

    const timer = setTimeout(() => {
      saveEndpoint((channel, ...args) => ipc.invoke(channel, ...args), { endpointUrl, apiKey })
        .then(setEndpointSaveError);
    }, SAVE_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [configLoaded, endpointUrl, apiKey]);

  const handleTestConnection = useCallback(async () => {
    if (!endpointUrl) return;
    setTestingEndpoint(true);

    try {
      const ipc = ipcRef.current;
      if (!ipc) { setEndpointProbe({ ok: false, error: 'No IPC bridge' }); return; }

      // Save first — testing a URL the adapter has not been given tests the
      // previous one. The debounced autosave may not have fired yet.
      const probe = await saveAndTestEndpoint(
        (channel, ...args) => ipc.invoke(channel, ...args), { endpointUrl, apiKey },
      );
      setEndpointProbe(probe);
      if (probe.ok) await refreshCatalog();
    } catch (error) {
      setEndpointProbe({ ok: false, error: error instanceof Error ? error.message : 'Test failed' });
    } finally {
      setTestingEndpoint(false);
    }
  }, [endpointUrl, apiKey, refreshCatalog]);

  // Editing the endpoint or key invalidates what the last test proved. Leaving
  // a stale green dot above a changed URL is the same lie in slower motion.
  useEffect(() => { setEndpointProbe(null); setEndpointSaveError(null); }, [endpointUrl, apiKey]);

  const endpointStatus = endpointStatusLabel({
    url: endpointUrl,
    testing: testingEndpoint,
    probe: endpointProbe,
  });

  const saveSetting = useCallback(async (updates: Record<string, unknown>) => {
    const ipc = ipcRef.current;
    if (!ipc) return;
    const refused = await saveAppSetting(ipc.invoke, updates);
    if (refused) console.warn(`Failed to save ${Object.keys(updates).join(', ')}: ${refused}`);
    setSettingSaveError(refused);
  }, []);

  const handleMicReadinessMode = useCallback((mode: MicReadinessMode) => {
    setMicReadinessMode(mode);
    void saveSetting({ micReadinessMode: mode });
  }, []);

  const handleMicIdleReleaseMs = useCallback((ms: number) => {
    setMicIdleReleaseMs(ms);
    void saveSetting({ micIdleReleaseMs: ms });
  }, []);

  // --- the picker's view of the catalog ---
  const viewEntry = (e: ModelEntry): ModelEntry => {
    const ui = cardUi[e.id];
    const pct = progress[e.id];
    const live = (e.state === 'queued' || e.state === 'downloading' || ui?.installing) && Number.isFinite(pct);
    return {
      ...e,
      selected: e.id === selectedModelId,
      state: live ? 'downloading' : e.state,
      pct: live ? pct : e.pct,
    };
  };
  const groups = groupCatalog((catalog ?? []).map(viewEntry));
  const renderRow = (e: ModelEntry) => {
    const ui = cardUi[e.id] ?? {};
    const status = rowStatus(e, {
      installing: ui.installing, pending: ui.pending ?? null, error: ui.error ?? null, live: liveFor(e, engineState),
    });
    return (
      <ModelRow
        key={e.id}
        entry={e}
        status={status}
        manageable={canManage(e) && !ui.pending && !ui.installing}
        menuOpen={menuId === e.id}
        onSelect={handleSelect}
        onToggleMenu={(row) => setMenuId((open) => (open === row.id ? null : row.id))}
        onCloseMenu={() => setMenuId(null)}
        onRedownload={runRedownload}
        onRemove={handleMenuRemove}
      />
    );
  };
  const groupTitle = (text: string, suffix: string | null = null) => (
    <div className="px-3 pt-2 pb-0.5 text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
      {text}{suffix && <span className="normal-case tracking-normal"> · {suffix}</span>}
    </div>
  );
  const gpuMissing = gpuInfo && !gpuInfo.available && !gpuInfo.indeterminate;

  return (
    <div className="border-t border-border pb-2">
      {/* Engine & model: one line per model. Click = pick it (download first if needed). */}
      <div role="radiogroup" aria-label="Engine and model">
        {catalog === null && !catalogError && <div className="px-3 pt-2 text-[10px] text-muted-foreground">Loading models...</div>}
        {catalogError && <p className="px-3 pt-2 text-[10px] text-red-500">{catalogError}</p>}

        {groups.cpu.length > 0 && groupTitle(GROUP_TITLES.cpu)}
        {groups.cpu.map(renderRow)}

        {groups.webgpu.length > 0 && groupTitle(GROUP_TITLES.webgpu, gpuMissing ? 'not available' : null)}
        {groups.webgpu.map(renderRow)}

        {groupTitle(GROUP_TITLES.server)}
        {groups.server.map(renderRow)}
        <div
          data-model-id="server-url"
          role="button"
          aria-expanded={endpointFieldsVisible}
          onClick={() => setShowEndpointForm((open) => !open)}
          className="flex items-center gap-2.5 h-[26px] px-3 cursor-pointer hover:bg-muted/50"
        >
          <span className="w-3 h-3 rounded-full shrink-0 border border-muted-foreground/50" />
          <span className="flex-1 min-w-0 truncate text-[12px] text-foreground">Server URL…</span>
        </div>
      </div>

      <div className="space-y-2 px-3 pt-2">
        {/* Endpoint URL, API key, test: opened by the Server URL row or by a server model */}
        {endpointFieldsVisible && (
          <div>
            <label className="text-[9px] font-medium text-muted-foreground block mb-0.5">
              Endpoint URL
            </label>
            <input
              type="text"
              value={endpointUrl}
              onChange={(e) => { dirtyRef.current = true; setEndpointUrl(e.target.value); }}
              placeholder="http://192.168.1.10:20300/v1/audio/transcriptions"
              className="w-full px-2 py-1 text-[10px] bg-background border border-border rounded font-mono"
            />
            {endpointSaveError && (
              <p className="text-[9px] text-red-500 mt-0.5">Not saved. {endpointSaveError}</p>
            )}
          </div>
        )}

        {endpointFieldsVisible && (
          <div>
            <label className="text-[9px] font-medium text-muted-foreground block mb-0.5">
              API Key
            </label>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => { dirtyRef.current = true; setApiKey(e.target.value); }}
              placeholder="sk-..."
              className="w-full px-2 py-1 text-[10px] bg-background border border-border rounded"
            />
          </div>
        )}

        {endpointFieldsVisible && (
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 min-w-0">
              <div className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                endpointStatus.tone === 'ok' ? 'bg-green-500' :
                endpointStatus.tone === 'busy' ? 'bg-yellow-500 animate-pulse' :
                endpointStatus.tone === 'error' ? 'bg-red-500' :
                'bg-gray-400'
              }`} />
              <span className={`text-[9px] font-medium truncate ${
                endpointStatus.tone === 'ok' ? 'text-green-600' :
                endpointStatus.tone === 'busy' ? 'text-yellow-600' :
                endpointStatus.tone === 'error' ? 'text-red-500' :
                'text-gray-500'
              }`} title={endpointStatus.label}>
                {endpointStatus.label}
              </span>
              {endpointStatus.detail && (
                <span className="text-[8px] text-muted-foreground shrink-0">{endpointStatus.detail}</span>
              )}
            </div>
            <button
              onClick={handleTestConnection}
              disabled={testingEndpoint}
              className="px-2 py-0.5 bg-primary text-primary-foreground text-[9px] font-semibold rounded hover:bg-primary/90 disabled:opacity-50"
            >
              Test Connection
            </button>
          </div>
        )}

        {settingSaveError && (
          <p className="text-[9px] text-red-500">Not saved. {settingSaveError}</p>
        )}

        <ShortcutsRow />

        {/* Microphone readiness */}
        <div>
          <label className="text-[9px] font-medium text-muted-foreground block mb-0.5">
            Microphone Readiness
          </label>
          <button
            onClick={() => handleMicReadinessMode('keep-ready')}
            className={`w-full flex items-center px-2 py-1 rounded transition-colors text-left mb-0.5 ${
              micReadinessMode === 'keep-ready' ? 'bg-primary/10' : 'hover:bg-muted/50'
            }`}
          >
            <div className="flex-1 flex items-center gap-1.5 min-w-0">
              {micReadinessMode === 'keep-ready'
                ? <span className="w-1.5 h-1.5 rounded-full bg-green-400 shrink-0" />
                : <span className="w-1.5 h-1.5 rounded-full border border-muted-foreground/40 shrink-0" />}
              <span className="text-[10px] text-foreground">Keep ready</span>
              <span className="text-[8px] text-muted-foreground ml-1">— warm stream, instant repeats, auto-releases after idle</span>
            </div>
          </button>
          <button
            onClick={() => handleMicReadinessMode('release-each')}
            className={`w-full flex items-center px-2 py-1 rounded transition-colors text-left ${
              micReadinessMode === 'release-each' ? 'bg-primary/10' : 'hover:bg-muted/50'
            }`}
          >
            <div className="flex-1 flex items-center gap-1.5 min-w-0">
              {micReadinessMode === 'release-each'
                ? <span className="w-1.5 h-1.5 rounded-full bg-green-400 shrink-0" />
                : <span className="w-1.5 h-1.5 rounded-full border border-muted-foreground/40 shrink-0" />}
              <span className="text-[10px] text-foreground">Release after each use</span>
              <span className="text-[8px] text-muted-foreground ml-1">— OS mic indicator off between recordings</span>
            </div>
          </button>
          {micReadinessMode === 'keep-ready' && (
            <div className="flex flex-wrap items-center gap-1.5 mt-1 px-2">
              <span className="text-[9px] text-muted-foreground shrink-0">Hold for</span>
              {([
                { label: '30s', ms: 30000 },
                { label: '1m',  ms: 60000 },
                { label: '2m',  ms: 120000 },
                { label: '5m',  ms: 300000 },
                { label: '10m', ms: 600000 },
                { label: '30m', ms: 1800000 },
                { label: '1h',  ms: 3600000 },
              ] as const).map(({ label, ms }) => (
                <button
                  key={ms}
                  onClick={() => handleMicIdleReleaseMs(ms)}
                  className={`px-1.5 py-0.5 rounded text-[9px] transition-colors ${
                    micIdleReleaseMs === ms
                      ? 'bg-primary/10 text-foreground'
                      : 'hover:bg-muted/50 text-muted-foreground'
                  }`}
                >
                  {micIdleReleaseMs === ms && (
                    <span className="inline-block w-1 h-1 rounded-full bg-green-400 mr-0.5 align-middle" />
                  )}
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
