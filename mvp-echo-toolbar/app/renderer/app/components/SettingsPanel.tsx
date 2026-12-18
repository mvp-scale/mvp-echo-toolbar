import { useState, useEffect, useCallback, useRef } from 'react';
import { endpointStatusLabel, type EndpointProbe } from '../engine-status-label';
import { saveEndpoint, saveAndTestEndpoint, saveAppSetting } from '../endpoint-save';
import type { EngineStateRecord } from '../capture-plan';
import { withDeadline } from '../deadlines';
import {
  boundedIpc, ipcDeadlineMs, settleOrLate, gpuInfoAfterCheckError, IPC_REPLY_DEADLINE_MS,
} from '../ipc-deadlines';
import { ilog } from '../diag';
import { callModel, callSelect, getModelBridge, type InstallProgressEvent } from '../model-api';
import {
  GROUP_TITLES, blockedReason, canManage, detailLogLines, groupCatalog, jobBusy, jobFailed, needsDownload,
  normalizeCatalog, normalizeSelection, replyCancelled, replyError, rowStatus, settledJobs,
  type ModelEntry, type Selection,
} from '../model-catalog-view';
import ModelRow from './ModelRow';
import ShortcutsRow from './ShortcutsRow';
import LiveTypingSettings from './LiveTypingSettings';

/** What a row says about the last click or menu action on it (cleared by the next one). */
interface CardUi {
  /** A re-download started from this window is running. */
  installing?: boolean;
  removing?: boolean;
  /** Why the last action on this row was refused, as main wrote it. */
  error?: string;
}

type MicReadinessMode = 'keep-ready' | 'release-each';

/** Long enough to cover normal typing, short enough to feel like autosave. */
const SAVE_DEBOUNCE_MS = 700;

/**
 * The model picker is a PURE VIEW of main's selection controller. One click is
 * one `model:select`; main downloads, verifies and loads, and pushes
 * `model:selection` {rev, active, pending, jobs}. The radio is `active`; a row's
 * phase, percent or red reason is its job. The job lives in main, so closing and
 * reopening this panel mid-download shows it again.
 *
 * `engineState` (PopupApp passes it for StatusIndicator) is no longer read here:
 * the selection push is the one observable state.
 */
export default function SettingsPanel(_props: { engineState?: EngineStateRecord | null } = {}) {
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
  /** main's selection state (newest `rev`); null until a push or snapshot arrives. */
  const [selection, setSelection] = useState<Selection | null>(null);
  /** Only a fallback for which model is chosen, before main has said. */
  const [configModelId, setConfigModelId] = useState('');
  const [cardUi, setCardUi] = useState<Record<string, CardUi>>({});
  /** Download percent per model for a re-download, from `model:install-progress`. */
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
  const catalogRef = useRef<ModelEntry[]>([]);
  const [serverState, setServerState] = useState<string | null>(null);
  /** The newest selection, for handlers that must not go stale between renders. */
  const selectionRef = useRef<Selection | null>(null);
  /** Models seen downloading in this window: their `ready` is logged as "installed". */
  const downloadedRef = useRef<Set<string>>(new Set());

  const patchUi = useCallback((id: string, patch: Partial<CardUi>) => {
    setCardUi((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }, []);

  /**
   * Reveal the endpoint fields even while a local/webgpu model is selected.
   *
   * Without this the hosted option is unreachable by construction: the fields
   * are hidden whenever a local/webgpu model is active, and selecting a hosted
   * model can fail with "Remote endpoint not configured" — so the selection never
   * changes, isLocalMode stays true, and the form you need in order to fix it
   * never appears. Clicking a server card, or "Server URL", opens it.
   */
  const [showEndpointForm, setShowEndpointForm] = useState(false);
  // main's active model; before it has said, the catalog's, then the saved config's.
  const activeId = selection?.active?.modelId
    || catalog?.find((e) => e.selected)?.id
    || configModelId;
  // The catalog knows which group the chosen model is in; the id prefix is only the
  // fallback for the moment before it has answered.
  const selectedGroup = catalog?.find((e) => e.id === activeId)?.group;
  const isLocalMode = !activeId
    || (selectedGroup ? selectedGroup !== 'server'
      : activeId.startsWith('local-') || activeId.startsWith('webgpu-'));
  const endpointFieldsVisible = !isLocalMode || showEndpointForm;

  /** The facts about a model go to the app log (what the Debug button shows), never the list. */
  const logDetails = useCallback((entry: ModelEntry, event: 'selected' | 'installed') => {
    for (const line of detailLogLines(entry, event)) ilog(line);
  }, []);

  const refreshCatalog = useCallback(async () => {
    const bridge = getModelBridge();
    if (!bridge) { setCatalogError('The model list is not available in this build.'); return; }
    const seq = ++catalogSeqRef.current;
    const reply = await callModel(() => withDeadline(bridge.catalog(), IPC_REPLY_DEADLINE_MS, 'model:catalog'));
    if (!aliveRef.current || seq !== catalogSeqRef.current) return;
    if (!reply.success) { setCatalogError(reply.error || 'Could not list the models'); return; }
    const entries = normalizeCatalog(reply.data);
    // Main answers at once from its cache; the server's own state rides along.
    const remoteState = (reply.data as { remote?: { state?: unknown } } | null)?.remote?.state;
    setServerState(typeof remoteState === 'string' ? remoteState : null);
    catalogRef.current = entries;
    setCatalog(entries);
    setCatalogError(null);
  }, []);

  /** A `model:selection` push or snapshot: the newest `rev` wins, an older one is dropped. */
  const applySelection = useCallback((raw: unknown) => {
    const next = normalizeSelection(raw);
    if (!next || !aliveRef.current) return;
    const prev = selectionRef.current;
    if (prev && next.rev <= prev.rev) return;
    selectionRef.current = next;
    setSelection(next);

    for (const [id, job] of Object.entries(next.jobs)) if (job.phase === 'downloading') downloadedRef.current.add(id);
    const settled = settledJobs(prev, next);
    for (const id of settled) {
      const entry = catalogRef.current.find((e) => e.id === id);
      if (next.jobs[id].phase === 'ready' && downloadedRef.current.has(id) && entry) logDetails(entry, 'installed');
      downloadedRef.current.delete(id);
    }
    // What was active before: the last selection, or (first one) the catalog's choice.
    const was = prev ? (prev.active?.modelId ?? null)
      : catalogRef.current.length ? (catalogRef.current.find((e) => e.selected)?.id ?? null) : undefined;
    const now = next.active?.modelId ?? null;
    const becameActive = was !== undefined && now !== null && now !== was;
    if (becameActive) {
      const entry = catalogRef.current.find((e) => e.id === now);
      if (entry) logDetails(entry, 'selected');
    }
    // The files on disk or the chosen row changed: ask the catalog again.
    if (becameActive || settled.length) void refreshCatalog();
  }, [logDetails, refreshCatalog]);

  // The picker lives off main's pushes: one refetch per catalog change, progress
  // and selection straight into the rows. There is no timer.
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
    const offSelection = bridge?.onSelection?.(applySelection);
    // A panel opened mid-download asks for the job main already has.
    try {
      if (bridge?.selection) Promise.resolve(bridge.selection()).then(applySelection, () => {});
    } catch { /* the push will say */ }
    return () => {
      aliveRef.current = false;
      if (typeof offChanged === 'function') offChanged();
      if (typeof offProgress === 'function') offProgress();
      if (typeof offSelection === 'function') offSelection();
    };
  }, [refreshCatalog, applySelection]);

  /** main's job for a row: its pushed selection once there is one, else the catalog's copy. */
  const jobOf = (e: ModelEntry) => (selection ? selection.jobs[e.id] ?? null : e.job);

  const runRemove = useCallback(async (entry: ModelEntry) => {
    const bridge = getModelBridge();
    if (!bridge) return;
    patchUi(entry.id, { removing: true, error: undefined });
    const reply = await callModel(() => withDeadline(bridge.remove(entry.id, entry.variant), IPC_REPLY_DEADLINE_MS, 'model:remove'));
    if (!aliveRef.current) return;
    patchUi(entry.id, reply.success ? { removing: false } : { removing: false, error: replyError(reply, 'Remove failed') });
    void refreshCatalog();
  }, [patchUi, refreshCatalog]);

  /** Every file is fetched again by main (`force`); the working copy stays until the new one is in place. Never selects. */
  const runRedownload = useCallback(async (entry: ModelEntry) => {
    setMenuId(null);
    const bridge = getModelBridge();
    if (!bridge) return;
    const id = entry.id;
    patchUi(id, { installing: true, error: undefined });
    const reply = await callModel(() => bridge.install(id, entry.variant, { force: true }));
    if (!aliveRef.current) return;
    setProgress((prev) => { const { [id]: _gone, ...rest } = prev; return rest; });
    patchUi(id, { installing: false, error: reply.success || replyCancelled(reply) ? undefined : replyError(reply, 'Install failed') });
    await refreshCatalog();
    if (aliveRef.current && reply.success) {
      const fresh = catalogRef.current.find((x) => x.id === id);
      if (fresh) logDetails(fresh, 'installed');
    }
  }, [patchUi, refreshCatalog, logDetails]);

  const handleMenuRemove = useCallback((entry: ModelEntry) => { setMenuId(null); void runRemove(entry); }, [runRemove]);

  /**
   * One click is one `model:select`. Main does the rest (download, verify, load,
   * switch) and a newer select supersedes an older one. Nothing is queued or
   * remembered here. A click does nothing only when it would say nothing new:
   * a row that cannot run (its reason is already on it), the row main is already
   * bringing up, or the active model with nothing wrong.
   */
  const handleSelect = useCallback(async (entry: ModelEntry) => {
    setMenuId(null);
    // Clicking a server model always opens the endpoint fields, whether or not
    // the selection then works: a refusal is the most likely reason someone needs them.
    if (entry.group === 'server') setShowEndpointForm(true);
    if (blockedReason(entry)) return;
    const sel = selectionRef.current;
    if (sel?.pending?.modelId === entry.id) return;
    const job = sel ? sel.jobs[entry.id] ?? null : entry.job;
    if (entry.group !== 'server' && entry.selected && !jobFailed(job) && !needsDownload(entry)) return;
    const bridge = getModelBridge();
    if (!bridge) return;
    patchUi(entry.id, { error: undefined });
    const reply = await callSelect(() => withDeadline(bridge.select(entry.id), IPC_REPLY_DEADLINE_MS, 'model:select'));
    if (!aliveRef.current || reply.accepted) return;
    patchUi(entry.id, { error: reply.reason || 'Selection rejected' });
  }, [patchUi]);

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
            if (config?.selectedModel) setConfigModelId((chosen) => chosen || config.selectedModel);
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
      // The dot is filled for main's active model and nothing else.
      selected: e.id === activeId,
      state: live ? 'downloading' : e.state,
      pct: live ? pct : e.pct,
    };
  };
  const groups = groupCatalog((catalog ?? []).map(viewEntry));
  const renderRow = (e: ModelEntry) => {
    const ui = cardUi[e.id] ?? {};
    const job = jobOf(e);
    const status = rowStatus(e, { job, installing: ui.installing, removing: ui.removing, error: ui.error ?? null });
    return (
      <ModelRow
        key={e.id}
        entry={e}
        status={status}
        manageable={canManage(e) && !ui.removing && !ui.installing && !jobBusy(job)}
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
          {serverState === 'checking' && <span className="shrink-0 text-[10px] text-muted-foreground">checking…</span>}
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
        <LiveTypingSettings />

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
