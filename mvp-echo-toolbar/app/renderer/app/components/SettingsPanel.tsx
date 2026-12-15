import { useState, useEffect, useCallback, useRef } from 'react';
import { endpointStatusLabel, type EndpointProbe } from '../engine-status-label';
import { saveEndpoint, saveAndTestEndpoint, saveAppSetting } from '../endpoint-save';
import type { EngineStateRecord } from '../capture-plan';
import { DeadlineError, withDeadline } from '../deadlines';
import {
  boundedIpc, ipcDeadlineMs, settleOrLate, gpuInfoAfterCheckError, NO_REPLY_MESSAGE, IPC_REPLY_DEADLINE_MS,
} from '../ipc-deadlines';
import { callModel, getModelBridge, type InstallProgressEvent } from '../model-api';
import {
  GROUP_TITLES, NOT_AVAILABLE_TITLE, freedBytesFor, freedByReply, groupCatalog, installAcknowledged,
  installSucceeded, needsExperimentalConfirm, normalizeCatalog, replyCancelled, replyError, formatBytes,
  type ActionId, type CardContext, type ModelEntry,
} from '../model-catalog-view';
import ModelCard, { type CardConfirm } from './ModelCard';
import ShortcutsRow from './ShortcutsRow';

/** Verifying hashes a multi-GB file; allow far longer than an ordinary reply. */
const VERIFY_DEADLINE_MS = 10 * 60_000;

/** What one card is doing or saying right now. Cleared by the next action on it. */
interface CardUi {
  /** An install call from this window is in flight. */
  installing?: boolean;
  pending?: 'switch' | 'remove' | 'verify';
  error?: string;
  note?: string;
  info?: string;
  confirm?: CardConfirm;
}

type MicReadinessMode = 'keep-ready' | 'release-each';

const SOUND_VOLUMES = [25, 50, 75, 100] as const;

/** Long enough to cover normal typing, short enough to feel like autosave. */
const SAVE_DEBOUNCE_MS = 700;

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
  const [showUnavailable, setShowUnavailable] = useState(false);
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
  const [soundVolume, setSoundVolume] = useState<number>(100);
  /** Why the last sound or microphone setting was not saved. */
  const [settingSaveError, setSettingSaveError] = useState<string | null>(null);
  const [soundMuted, setSoundMuted] = useState(false);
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
  const isLocalMode = !selectedModelId
    || selectedModelId.startsWith('local-') || selectedModelId.startsWith('webgpu-');
  const endpointFieldsVisible = !isLocalMode || showEndpointForm;

  /** Switch the engine to one model. Instant for anything already installed. */
  const selectModel = useCallback(async (entry: ModelEntry, { auto = false }: { auto?: boolean } = {}) => {
    const id = entry.id;
    // A selection the user makes cancels every pending "Install and use": the
    // later explicit choice wins. Only the install's own follow-up (auto) keeps them.
    if (!auto) useAfterInstallRef.current.clear();
    // Clicking a server model always opens the endpoint fields, whether or not
    // the switch then succeeds: that failure is the most likely reason someone
    // needs them.
    setShowEndpointForm(entry.group === 'server');
    patchUi(id, { pending: 'switch', error: undefined, note: undefined, info: undefined, confirm: undefined });
    const ipc = ipcRef.current;
    if (!ipc) { patchUi(id, { pending: undefined }); setSelectedModelId(id); return; }
    try {
      const result = await ipc.invoke('engine:switch-model', id);
      if (!aliveRef.current) return;
      if (result?.success) {
        // Main keeps each adapter in step with the engine record; the old
        // `cloud:configure({model})` that echoed a local id into the endpoint
        // config is gone. `warning` is a problem WITH the selection, not a
        // failure OF it: the card stays selected and carries the note.
        setSelectedModelId(id);
        patchUi(id, { pending: undefined, note: result.warning });
        if (result.warning) console.warn('Selected, with a warning:', result.warning);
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
  }, [patchUi]);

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

    // An install main only acknowledged: the catalog tells us how it ended.
    for (const id of [...ackedInstallsRef.current]) {
      const entry = entries.find((e) => e.id === id);
      if (entry && (entry.state === 'queued' || entry.state === 'downloading')) continue;
      ackedInstallsRef.current.delete(id);
      patchUi(id, { installing: false });
      if (useAfterInstallRef.current.delete(id) && entry?.state === 'installed') void selectModel(entry, { auto: true });
    }
  }, [patchUi, selectModel]);

  // The picker lives off main's pushes: one refetch per catalog change, progress
  // straight into the card. There is no timer: the 2 s `webgpu:model-status`
  // poll that used to wait for a download is gone.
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

  const runInstall = useCallback(async (entry: ModelEntry, useAfter: boolean) => {
    const bridge = getModelBridge();
    const id = entry.id;
    if (!bridge) return;
    patchUi(id, { installing: true, error: undefined, note: undefined, info: undefined, confirm: undefined });
    if (useAfter) useAfterInstallRef.current.add(id);
    const reply = await callModel(() => bridge.install(id, entry.variant));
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
      // "Install and use" switches only here, after the files are in place:
      // until then the current model keeps working.
      if (useAfterInstallRef.current.delete(id) && aliveRef.current) await selectModel({ ...entry, selected: false }, { auto: true });
      return;
    }
    useAfterInstallRef.current.delete(id);
    patchUi(id, { installing: false, error: replyCancelled(reply) ? undefined : replyError(reply, 'Install failed') });
    void refreshCatalog();
  }, [patchUi, refreshCatalog, selectModel]);

  const runRemove = useCallback(async (entry: ModelEntry) => {
    const bridge = getModelBridge();
    if (!bridge) return;
    patchUi(entry.id, { pending: 'remove', error: undefined, confirm: undefined });
    const reply = await callModel(() => withDeadline(bridge.remove(entry.id, entry.variant), IPC_REPLY_DEADLINE_MS, 'model:remove'));
    if (!aliveRef.current) return;
    if (reply.success) {
      const freed = freedByReply(reply) ?? freedBytesFor(entry);
      patchUi(entry.id, { pending: undefined, info: freed !== null ? `Removed. Freed ${formatBytes(freed)}.` : 'Removed.' });
    } else {
      patchUi(entry.id, { pending: undefined, error: replyError(reply, 'Remove failed') });
    }
    void refreshCatalog();
  }, [patchUi, refreshCatalog]);

  const runVerify = useCallback(async (entry: ModelEntry) => {
    const bridge = getModelBridge();
    if (!bridge) return;
    patchUi(entry.id, { pending: 'verify', error: undefined, info: undefined });
    const reply = await callModel(() => withDeadline(bridge.verify(entry.id, entry.variant, { wait: true }), VERIFY_DEADLINE_MS, 'model:verify'));
    if (!aliveRef.current) return;
    if (!reply.success) {
      patchUi(entry.id, { pending: undefined, error: replyError(reply, 'Verify failed') });
    } else if ((reply.data as any)?.ok === false || reply.ok === false) {
      const bad = ((reply.data as any)?.damaged ?? reply.damaged) as unknown[] | undefined;
      patchUi(entry.id, {
        pending: undefined,
        error: `Damaged: ${Array.isArray(bad) && bad.length ? `${bad.length} file(s)` : 'files'} did not match. Use Repair.`,
      });
    } else {
      patchUi(entry.id, { pending: undefined, info: 'Verified: every file matches.' });
    }
    void refreshCatalog();
  }, [patchUi, refreshCatalog]);

  const handleAction = useCallback((entry: ModelEntry, action: ActionId) => {
    switch (action) {
      case 'use': void selectModel(entry); break;
      case 'install':
      case 'install-use':
        if (needsExperimentalConfirm(entry, action)) patchUi(entry.id, { confirm: { kind: 'experimental', action }, error: undefined });
        else void runInstall(entry, action === 'install-use');
        break;
      case 'retry':
      case 'repair': void runInstall(entry, false); break;
      case 'cancel': {
        const bridge = getModelBridge();
        if (!bridge) break;
        void callModel(() => withDeadline(bridge.cancel(entry.id, entry.variant), IPC_REPLY_DEADLINE_MS, 'model:cancel'))
          .then((reply) => {
            if (!aliveRef.current) return;
            if (!reply.success) patchUi(entry.id, { error: replyError(reply, 'Could not cancel') });
            void refreshCatalog();
          });
        break;
      }
      case 'remove':
        patchUi(entry.id, { confirm: { kind: 'remove', freedBytes: freedBytesFor(entry) }, error: undefined, info: undefined });
        break;
      case 'verify': void runVerify(entry); break;
    }
  }, [selectModel, runInstall, runVerify, patchUi, refreshCatalog]);

  const handleConfirm = useCallback((entry: ModelEntry) => {
    const confirm = cardUi[entry.id]?.confirm;
    if (!confirm) return;
    if (confirm.kind === 'remove') void runRemove(entry);
    else void runInstall(entry, confirm.action === 'install-use');
  }, [cardUi, runInstall, runRemove]);

  const handleDismiss = useCallback((entry: ModelEntry) => patchUi(entry.id, { confirm: undefined }), [patchUi]);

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

  // Load mic readiness and sound settings from app-config on mount
  useEffect(() => {
    const bridge = (window as any).electron?.ipcRenderer;
    if (!bridge) return;
    boundedIpc(bridge).invoke('app-config:get').then((cfg: any) => {
      if (cfg?.micReadinessMode) setMicReadinessMode(cfg.micReadinessMode as MicReadinessMode);
      if (typeof cfg?.micIdleReleaseMs === 'number') setMicIdleReleaseMs(cfg.micIdleReleaseMs);
      if (typeof cfg?.soundVolume === 'number') setSoundVolume(cfg.soundVolume);
      if (typeof cfg?.soundMuted === 'boolean') setSoundMuted(cfg.soundMuted);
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

  /** `volume` null means mute, which keeps the level: the unmuted cues use it. */
  const handleSound = useCallback((volume: number | null) => {
    setSoundMuted(volume === null);
    if (volume !== null) setSoundVolume(volume);
    void saveSetting(volume === null ? { soundMuted: true } : { soundVolume: volume, soundMuted: false });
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
  const liveFor = (e: ModelEntry): CardContext['live'] => (
    e.selected && engineState?.modelId === e.id
      && (engineState.status === 'loading' || engineState.status === 'downloading' || engineState.status === 'failed')
      ? { status: engineState.status, pct: engineState.progress?.pct ?? null }
      : null);
  const renderCard = (e: ModelEntry, engineTag: string | null = null) => {
    const ui = cardUi[e.id] ?? {};
    return (
      <ModelCard
        key={e.id}
        entry={e}
        ctx={{ installing: ui.installing, pending: ui.pending ?? null, live: liveFor(e) }}
        note={ui.note ?? null}
        info={ui.info ?? null}
        error={ui.error ?? null}
        confirm={ui.confirm ?? null}
        onAction={handleAction}
        onConfirm={handleConfirm}
        onDismiss={handleDismiss}
        engineTag={engineTag}
      />
    );
  };
  const groupTitle = (text: string) => (
    <div className="text-[8px] font-semibold text-muted-foreground uppercase tracking-wider mt-1 mb-0.5 px-1">{text}</div>
  );
  const emptyNote = (text: string) => <div className="text-[8px] text-muted-foreground px-2">{text}</div>;

  return (
    <div className="border-t border-border px-3 py-2 bg-muted/20 max-h-[400px] overflow-y-auto">
      <div className="space-y-2">
        {/* Endpoint URL -- hidden when local/webgpu model is active */}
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

        {/* API Key -- hidden when local/webgpu model is active */}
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

        {/* Connection Status + Test -- hidden when local/webgpu model is active */}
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

        {/* Engine & Model */}
        <div>
          <label className="text-[9px] font-medium text-muted-foreground block mb-0.5">
            Engine & Model
          </label>

          {catalog === null && !catalogError && emptyNote('Loading models...')}
          {catalogError && <p className="text-[9px] text-red-500 px-1">{catalogError}</p>}

          {/* CPU */}
          {groupTitle(GROUP_TITLES.cpu)}
          {catalog !== null && groups.cpu.length === 0 && emptyNote('No CPU models listed.')}
          {groups.cpu.map((e) => renderCard(e))}

          <div className="my-1 border-t border-border" />

          {/* GPU */}
          {groupTitle(GROUP_TITLES.webgpu)}
          {gpuInfo && (
            <div className="px-2 mb-0.5">
              {gpuInfo.available ? (
                <span className="text-[8px] text-green-500">
                  WebGPU: Available
                </span>
              ) : gpuInfo.indeterminate ? (
                // We could not ask (timeout, window not ready). Not a verdict about the GPU.
                <span className="text-[8px] text-muted-foreground">
                  WebGPU: Status unknown — could not check
                </span>
              ) : (
                <span className="text-[8px] text-muted-foreground">
                  WebGPU: Not available — CPU fallback
                </span>
              )}
            </div>
          )}
          {catalog !== null && groups.webgpu.length === 0 && emptyNote('No WebGPU models listed.')}
          {groups.webgpu.map((e) => renderCard(e))}

          <div className="my-1 border-t border-border" />

          {/* Server */}
          {groupTitle(GROUP_TITLES.server)}
          {catalog !== null && groups.server.length === 0
            && emptyNote('Enter a server address above and press Test Connection to list its models.')}
          {groups.server.map((e) => renderCard(e))}
          {isLocalMode && (
            <button
              onClick={() => setShowEndpointForm((open) => !open)}
              className="px-2 py-0.5 text-[9px] text-muted-foreground hover:text-foreground"
            >
              {showEndpointForm ? 'Hide server address' : 'Set server address'}
            </button>
          )}

          {/* Rows this build cannot run: the reason is shown as written, and there is nothing to click. */}
          {groups.unavailable.length > 0 && (
            <>
              <div className="my-1 border-t border-border" />
              <button
                onClick={() => setShowUnavailable((open) => !open)}
                aria-expanded={showUnavailable}
                className="w-full text-left px-1 text-[8px] font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground"
              >
                {showUnavailable ? '▾' : '▸'} {NOT_AVAILABLE_TITLE} ({groups.unavailable.length})
              </button>
              {showUnavailable && groups.unavailable.map((e) =>
                renderCard(e, e.group === 'cpu' ? 'CPU' : 'WebGPU'))}
            </>
          )}
        </div>

        {settingSaveError && (
          <p className="text-[9px] text-red-500">Not saved. {settingSaveError}</p>
        )}

        {/* Sounds */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[9px] font-medium text-muted-foreground shrink-0">Sound volume</span>
          {[null, ...SOUND_VOLUMES].map((volume) => {
            const selected = volume === null ? soundMuted : !soundMuted && soundVolume === volume;
            return (
              <button
                key={volume ?? 'mute'}
                aria-pressed={selected}
                onClick={() => handleSound(volume)}
                className={`px-1.5 py-0.5 rounded text-[9px] transition-colors ${
                  selected ? 'bg-primary/10 text-foreground' : 'hover:bg-muted/50 text-muted-foreground'
                }`}
              >
                {selected && (
                  <span className="inline-block w-1 h-1 rounded-full bg-green-400 mr-0.5 align-middle" />
                )}
                {volume === null ? 'Mute done & countdown' : `${volume}%`}
              </button>
            );
          })}
          <p className="w-full text-[8px] text-muted-foreground">
            Volume applies to every sound. Mute silences only the done sound and the countdown warning (the popup still counts down). The start chirp and problem sounds still play at your last volume.
          </p>
        </div>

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
