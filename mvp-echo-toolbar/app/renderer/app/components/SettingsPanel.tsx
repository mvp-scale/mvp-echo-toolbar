import { useState, useEffect, useCallback, useRef } from 'react';
import { endpointStatusLabel, type EndpointProbe } from '../engine-status-label';
import { saveEndpoint, saveAndTestEndpoint, saveAppSetting } from '../endpoint-save';
import type { EngineStateRecord } from '../capture-plan';
import { DeadlineError } from '../deadlines';
import {
  boundedIpc, ipcDeadlineMs, settleOrLate, gpuInfoAfterCheckError, NO_REPLY_MESSAGE,
} from '../ipc-deadlines';

// 'error' exists because a model card was previously incapable of expressing
// failure: a rejected switch logged to a console nobody was reading and then
// silently re-fetched the list, so the card snapped back and the click looked
// like it had done nothing at all.
type ModelState = 'loaded' | 'available' | 'switching' | 'downloading' | 'download' | 'error';

interface ModelOption {
  id: string;
  label: string;
  quality: string;
  speed: string;
  rating: number; // out of 5, supports halves (e.g. 2.5)
  group: 'gpu' | 'local' | 'webgpu';
  state: ModelState;
  note?: string;
  /** Populated only when state === 'error'; shown to the user on the card. */
  error?: string;
}

// Map server model IDs → client-side display properties
const GPU_MODEL_MAP: Record<string, { label: string; quality: string; speed: string; rating: number; isDefault: boolean }> = {
  'parakeet-tdt-0.6b-v2-int8': { label: 'English', quality: '99%', speed: '<300ms', rating: 5, isDefault: true },
  'parakeet-tdt-0.6b-v3-int8': { label: 'Multilingual', quality: '97%', speed: '<500ms', rating: 4, isDefault: false },
};

const WEBGPU_MODEL_META: Record<string, { label: string; quality: string; speed: string; rating: number }> = {
  'webgpu-parakeet-0.6b': { label: 'English GPU', quality: '98%', speed: '<400ms', rating: 4.5 },
};

const DEFAULT_MODELS: ModelOption[] = [
  { id: 'gpu-english', label: 'English', quality: '99%', speed: '<300ms', rating: 5, group: 'gpu', state: 'available' },
  { id: 'gpu-multilingual', label: 'Multilingual', quality: '97%', speed: '<500ms', rating: 4, group: 'gpu', state: 'available' },
  { id: 'local-fast', label: 'English CPU', quality: '80%', speed: '<2s', rating: 2.5, group: 'local', state: 'available' },
];

const LOCAL_MODELS: ModelOption[] = [
  { id: 'local-fast', label: 'English CPU', quality: '80%', speed: '<2s', rating: 2.5, group: 'local', state: 'available' },
];

function StarRating({ rating }: { rating: number }) {
  const dots = [];
  for (let i = 1; i <= 5; i++) {
    if (i <= Math.floor(rating)) {
      dots.push(<span key={i} className="w-1.5 h-1.5 rounded-full bg-blue-400" />);
    } else if (i - 0.5 === rating) {
      dots.push(
        <span key={i} className="w-1.5 h-1.5 rounded-full overflow-hidden relative bg-muted-foreground/20">
          <span className="absolute inset-y-0 left-0 w-1/2 bg-blue-400" />
        </span>
      );
    } else {
      dots.push(<span key={i} className="w-1.5 h-1.5 rounded-full bg-muted-foreground/20" />);
    }
  }
  return <span className="flex items-center gap-0.5">{dots}</span>;
}

function ModelCard(
  { model, onSelect, downloadPct }:
  { model: ModelOption; onSelect: (m: ModelOption) => void; downloadPct?: number | null },
) {
  const isActive = model.state === 'loaded';
  const isSwitching = model.state === 'switching';
  const isDownloading = model.state === 'downloading';
  const needsDownload = model.state === 'download';
  const isError = model.state === 'error';
  const isBusy = isSwitching || isDownloading;
  // The real number, from the record. This card used to say "Downloading..."
  // and point at a console — the only string in the product that asked the user
  // to open developer tools to find out what was happening.
  const downloadLabel = Number.isFinite(downloadPct)
    ? `Downloading ${downloadPct}%`
    : 'Downloading...';

  return (
    <button
      onClick={() => onSelect(model)}
      disabled={isBusy}
      className={`w-full flex items-center px-2 py-1 rounded transition-colors text-left ${
        isActive ? 'bg-primary/10' : isBusy ? '' : 'hover:bg-muted/50'
      } ${isBusy ? 'cursor-wait' : ''}`}
    >
      <div className="flex-1 flex items-center gap-1.5 min-w-0">
        {isActive && <span className="w-1.5 h-1.5 rounded-full bg-green-400 shrink-0" />}
        {isSwitching && <span className="w-1.5 h-1.5 rounded-full bg-orange-500 animate-pulse shrink-0" />}
        {isDownloading && <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse shrink-0" />}
        {isError && <span className="w-1.5 h-1.5 rounded-full bg-red-500 shrink-0" />}
        {(model.state === 'available' || needsDownload) && <span className="w-1.5 h-1.5 rounded-full border border-muted-foreground/40 shrink-0" />}
        <span className={`text-[10px] ${
          isSwitching ? 'text-orange-400 font-semibold' :
          isDownloading ? 'text-blue-500 font-semibold' :
          isError ? 'text-red-400 font-semibold' :
          'text-foreground'
        }`}>
          {isSwitching ? 'Switching...' : isDownloading ? downloadLabel : model.label}
        </span>
        {/* Shown on a SELECTED card too, not just a failed one. A hosted model
            whose server has no /v1/models/switch route is still your selection;
            the 404 is a note attached to it, not a reason to undo the click. */}
        {model.error && (
          <span
            className={`text-[7px] px-1 py-0.5 truncate ${isError ? 'text-red-400' : 'text-amber-400'}`}
            title={model.error}
          >
            {model.error}
          </span>
        )}
        {needsDownload && (
          <span className="text-[7px] bg-blue-50 text-blue-500 px-1 py-0.5 rounded font-medium">
            download
          </span>
        )}
        {model.note && !isBusy && !needsDownload && (
          <span className="text-[7px] bg-primary/10 text-primary px-1 py-0.5 rounded font-medium">
            {model.note}
          </span>
        )}
      </div>
      <span className="w-[44px] text-right text-[9px] text-foreground font-bold">{model.quality}</span>
      <span className="w-[44px] text-right text-[9px] text-foreground font-bold">{model.speed}</span>
      <span className="w-[52px] flex justify-end"><StarRating rating={model.rating} /></span>
    </button>
  );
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
  // Keyed on the model the bytes are FOR, never on whichever card is busy —
  // the same rule the record itself applies. A percentage on the wrong card is
  // worse than no percentage.
  const downloadPctFor = (modelId: string): number | null =>
    (engineState?.status === 'downloading' && engineState.modelId === modelId
      ? engineState.progress?.pct ?? null
      : null);
  // Starts EMPTY. It used to be seeded with a real LAN address, so the field
  // displayed a URL that had never been saved — the endpoint looked configured
  // while the adapter had none, and selecting a hosted model failed with
  // "Remote endpoint not configured" for reasons the UI actively contradicted.
  // The literal survives as the placeholder at the input, which is where an
  // example belongs.
  const [endpointUrl, setEndpointUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState<ModelOption[]>(DEFAULT_MODELS);
  const [selectedModelId, setSelectedModelId] = useState('local-fast');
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
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** Set by the input handlers, so loading config cannot look like an edit. */
  const dirtyRef = useRef(false);
  // Mirror selectedModelId so fetchModels can reconcile state without
  // becoming stale or triggering re-renders via dependency churn.
  const selectedModelIdRef = useRef(selectedModelId);
  useEffect(() => { selectedModelIdRef.current = selectedModelId; }, [selectedModelId]);

  // Always clear the WebGPU model-status poll on unmount. The popup that hosts
  // this panel is created/destroyed repeatedly, so a poll left running (panel
  // closed mid-download, or a model that never reports ready) would otherwise
  // leak an interval firing IPC every 2s forever.
  useEffect(() => () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } }, []);

  const reconcileLoadedState = useCallback((list: ModelOption[]): ModelOption[] => {
    const selected = selectedModelIdRef.current;
    return list.map(m => {
      if (m.state === 'switching' || m.state === 'downloading' || m.state === 'download') return m;
      if (m.id === selected) return m.state === 'loaded' ? m : { ...m, state: 'loaded' as ModelState };
      return m.state === 'loaded' ? { ...m, state: 'available' as ModelState } : m;
    });
  }, []);

  // A failed load ends the wait: stop polling, and leave the card clickable --
  // selecting it again is how the user retries.
  const failedModelId = engineState?.status === 'failed' ? engineState.modelId : null;
  useEffect(() => {
    if (!failedModelId) return;
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    setModels(prev => prev.map(m =>
      (m.id === failedModelId && m.state === 'downloading' ? { ...m, state: 'loaded' as ModelState } : m)));
  }, [failedModelId]);

  const hostedModels = models.filter(m => m.group === 'gpu');
  const localAllModels = models.filter(m => m.group === 'webgpu' || m.group === 'local');
  const isLocalMode = selectedModelId.startsWith('local-') || selectedModelId.startsWith('webgpu-');

  /**
   * Reveal the endpoint fields even while a local/webgpu model is selected.
   *
   * Without this the hosted option is unreachable by construction: the fields
   * are hidden whenever a local model is active, and selecting a hosted model
   * FAILS with "Remote endpoint not configured" — so the selection never
   * changes, isLocalMode stays true, and the form you need in order to fix it
   * never appears. Clicking a hosted card now opens it.
   */
  const [showEndpointForm, setShowEndpointForm] = useState(false);
  const endpointFieldsVisible = !isLocalMode || showEndpointForm;

  // Fetch real model list from engine manager via IPC
  const fetchModels = useCallback(async () => {
    const ipc = ipcRef.current;
    if (!ipc) return;

    try {
      const serverModels: Array<{ id: string; label: string; group: string; state: string }> =
        await ipc.invoke('engine:list-models');

      if (!serverModels || serverModels.length === 0) return;

      // Map server GPU models, applying client-side display properties
      const gpuFromServer: ModelOption[] = serverModels
        .filter(m => m.group === 'gpu')
        .filter(m => GPU_MODEL_MAP[m.id])
        .map(m => {
          const info = GPU_MODEL_MAP[m.id];
          return {
            id: m.id,
            label: info.label,
            quality: info.quality,
            speed: info.speed,
            rating: info.rating,
            group: 'gpu' as const,
            state: m.state as ModelState,
            note: info.isDefault ? 'recommended' : undefined,
          };
        });

      // Map WebGPU models
      const webgpuFromServer: ModelOption[] = serverModels
        .filter(m => m.group === 'webgpu')
        .map(m => {
          const meta = WEBGPU_MODEL_META[m.id];
          return {
            id: m.id,
            label: meta?.label || m.label || 'English GPU',
            quality: meta?.quality || '98%',
            speed: meta?.speed || '<400ms',
            rating: meta?.rating || 4.5,
            group: 'webgpu' as const,
            state: m.state as ModelState,
            note: 'local',
          };
        });

      // Map local models from server
      const localFromServer: ModelOption[] = serverModels
        .filter(m => m.group === 'local')
        .map(m => {
          const staticMatch = LOCAL_MODELS.find(lm => lm.id === m.id);
          return staticMatch
            ? { ...staticMatch, state: m.state as ModelState }
            : { id: m.id, label: m.label || m.id, quality: '80%', speed: '<2s', rating: 2.5, group: 'local' as const, state: m.state as ModelState };
        });

      // Hosted fallback cards carry placeholder ids ('gpu-english') that no
      // server accepts — the real ids are the GPU_MODEL_MAP keys
      // ('parakeet-tdt-0.6b-v2-int8'). They are shown so the feature is
      // discoverable, but labelled, because selecting one can only fail until
      // an endpoint is configured and a real list is fetched.
      const gpuList = gpuFromServer.length > 0
        ? gpuFromServer
        : DEFAULT_MODELS.filter(m => m.group === 'gpu').map(m => ({ ...m, note: 'needs endpoint' }));
      const localList = localFromServer.length > 0 ? localFromServer : LOCAL_MODELS;

      setModels(reconcileLoadedState([...gpuList, ...webgpuFromServer, ...localList]));
    } catch (e) {
      console.error('Failed to fetch models:', e);
    }
  }, [reconcileLoadedState]);

  /**
   * Mark one card as failed, with the reason, then resync after a beat.
   *
   * The card has to hold the error long enough to be read — an immediate
   * fetchModels() overwrites it and reproduces the original "nothing happened"
   * behaviour that made a rejected switch indistinguishable from a dead button.
   */
  const showSwitchError = useCallback((modelId: string, message: string) => {
    setModels(prev => prev.map(m =>
      m.id === modelId ? { ...m, state: 'error' as ModelState, error: message } : m
    ));
    setTimeout(() => { fetchModels(); }, 6000);
  }, [fetchModels]);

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
            if (config?.selectedModel) setSelectedModelId(config.selectedModel);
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
    loadConfig().then(() => fetchModels());
  }, [fetchModels]);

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

  // Reconcile model "loaded" state when selectedModelId changes.
  // (fetchModels also reconciles on each fetch — this catches selection
  //  changes that don't trigger a re-fetch.)
  useEffect(() => {
    setModels(prev => {
      const next = reconcileLoadedState(prev);
      return next.some((m, i) => m !== prev[i]) ? next : prev;
    });
  }, [selectedModelId, reconcileLoadedState]);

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
      if (probe.ok) await fetchModels();
    } catch (error) {
      setEndpointProbe({ ok: false, error: error instanceof Error ? error.message : 'Test failed' });
    } finally {
      setTestingEndpoint(false);
    }
  }, [endpointUrl, apiKey, fetchModels]);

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

  const handleSelectModel = useCallback(async (model: ModelOption) => {
    if (model.state === 'switching' || model.state === 'downloading') return;

    // Cancel any in-flight WebGPU readiness poll BEFORE anything else.
    //
    // The poll closes over the model that started it, so a poll left running
    // from a previous GPU selection would later call its own completeSwitch()
    // and re-select that GPU model — silently undoing the choice just made.
    // That is why switching from English GPU back to English CPU appeared to
    // do nothing: the switch succeeded, then the orphaned poll reverted it a
    // couple of seconds later. It was previously cleared only on unmount, on
    // another WebGPU switch, and on its own completion — never when moving to
    // a non-WebGPU model.
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }

    // Clicking a hosted model always opens the endpoint fields, whether or not
    // the switch then succeeds — that failure is the most likely reason someone
    // needs them.
    setShowEndpointForm(model.group === 'gpu');

    const previousSelectedId = selectedModelId;
    const isWebGpu = model.group === 'webgpu';

    // WebGPU models: click "download" → show "Downloading..." → stays until model-ready IPC
    // Other models: click → show "Switching..." → completes on engine:switch-model success
    const pendingState: ModelState = isWebGpu ? 'downloading' : 'switching';

    setModels(prev => prev.map(m => ({
      ...m,
      state: m.id === model.id ? pendingState :
             m.id === previousSelectedId ? 'available' as ModelState :
             m.state === 'loaded' ? 'available' as ModelState :
             m.state
    })));

    const ipc = ipcRef.current;

    /**
     * Commit the click. `warning` is a problem WITH the selection, not a
     * failure OF it — the card stays selected and carries the note.
     */
    const completeSwitch = (warning?: string) => {
      setModels(prev => prev.map(m => ({
        ...m,
        state: m.id === model.id ? 'loaded' as ModelState :
               (m.state === 'switching' || m.state === 'downloading') ? 'available' as ModelState :
               m.state === 'loaded' ? 'available' as ModelState :
               m.state,
        error: m.id === model.id ? warning : undefined,
      })));
      setSelectedModelId(model.id);
    };

    if (!ipc) {
      const delay = model.group === 'local' ? 500 : model.group === 'webgpu' ? 5000 : 3000;
      setTimeout(completeSwitch, delay);
      return;
    }

    try {
      const result = await ipc.invoke('engine:switch-model', model.id);
      if (result.success) {
        if (isWebGpu) {
          // WebGPU: selection recorded, model still downloading in renderer.
          // Set selectedModelId so CaptureApp picks it up and starts the orchestrator.
          //
          // The `cloud:configure({model})` that used to follow is gone. It sent
          // a local GPU model id down the ENDPOINT config channel, which set the
          // remote adapter's selectedModel to "webgpu-parakeet-0.6b" and
          // persisted it in toolbar-endpoint-config.json — one of the three
          // config files that ended up disagreeing about the selection. Main
          // keeps each adapter in step with the record now.
          setSelectedModelId(model.id);

          // Poll until the model is ready (orchestrator loaded in hidden window).
          // Tracked in pollRef so it's cleared on unmount, and capped so a
          // model that never reports ready can't poll forever.
          if (pollRef.current) clearInterval(pollRef.current);
          let attempts = 0;
          const MAX_POLL_ATTEMPTS = 150; // 150 × 2s = 5 min ceiling
          pollRef.current = setInterval(async () => {
            attempts++;
            try {
              const status = await ipc.invoke('webgpu:model-status');
              if (status?.downloaded || attempts >= MAX_POLL_ATTEMPTS) {
                if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
                if (status?.downloaded) {
                  completeSwitch();
                } else {
                  console.warn('WebGPU model poll timed out after 5 min');
                  fetchModels(); // resync UI state instead of leaving it stuck on "Downloading..."
                }
              }
            } catch {
              if (attempts >= MAX_POLL_ATTEMPTS && pollRef.current) {
                clearInterval(pollRef.current); pollRef.current = null;
                fetchModels();
              }
            }
          }, 2000);
        } else {
          // result.warning means the selection was recorded but the engine
          // reported a problem — a server with no switch route, say. The card
          // shows selected, with the reason next to it.
          completeSwitch(result.warning);
          if (result.warning) console.warn('Selected, with a warning:', result.warning);
        }
      } else {
        // Only a structurally impossible selection reaches here now. Show WHY
        // on the card: re-fetching alone snapped it back with no explanation,
        // which is what made "clicking the model does nothing" indistinguishable
        // from a dead button.
        console.error('Model selection rejected:', result.error);
        showSwitchError(model.id, result.error || 'Selection rejected');
      }
    } catch (e) {
      console.error('Model switch error:', e);
      const reason = e instanceof DeadlineError ? NO_REPLY_MESSAGE
        : e instanceof Error ? e.message : 'Switch failed';
      showSwitchError(model.id, reason);
    }
  }, [selectedModelId, fetchModels, showSwitchError]);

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

          {/* Hosted */}
          <div className="text-[8px] font-semibold text-muted-foreground uppercase tracking-wider mt-1 mb-0.5 px-1">
            Hosted — Fastest
          </div>
          {/* Column headers */}
          <div className="flex items-center px-2 py-0.5 text-[8px] text-muted-foreground uppercase tracking-wider">
            <span className="flex-1">Model</span>
            <span className="w-[44px] text-right">Quality</span>
            <span className="w-[44px] text-right">Speed</span>
            <span className="w-[52px] text-right">Rating</span>
          </div>

          {hostedModels.map(model => (
            <ModelCard key={model.id} model={model} onSelect={handleSelectModel} downloadPct={downloadPctFor(model.id)} />
          ))}

          {/* Divider */}
          <div className="my-1 border-t border-border" />

          {/* Local */}
          <div className="text-[8px] font-semibold text-muted-foreground uppercase tracking-wider mb-0.5 px-1">
            Local — No Internet Required
          </div>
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
          {localAllModels.map(model => (
            <ModelCard
              key={model.id}
              model={model.id === failedModelId && model.state !== 'downloading'
                ? { ...model, state: 'error' as ModelState, error: 'Failed: click to retry' }
                : model}
              onSelect={handleSelectModel}
              downloadPct={downloadPctFor(model.id)}
            />
          ))}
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
