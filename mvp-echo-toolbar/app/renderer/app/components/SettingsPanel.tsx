import { useState, useEffect, useCallback, useRef } from 'react';
import { endpointStatusLabel, type EndpointProbe } from '../engine-status-label';
import { saveEndpoint, saveAndTestEndpoint, testEndpoint, saveAppSetting } from '../endpoint-save';
import type { EngineStateRecord } from '../capture-plan';
import { withDeadline } from '../deadlines';
import {
  boundedIpc, ipcDeadlineMs, settleOrLate, gpuInfoAfterCheckError, IPC_REPLY_DEADLINE_MS,
} from '../ipc-deadlines';
import { ilog } from '../diag';
import { callModel, callSelect, getModelBridge, type InstallProgressEvent } from '../model-api';
import {
  GROUP_TITLES, blockedReason, detailLogLines, displayName, hiddenIds, jobFailed, needsDownload,
  normalizeCatalog, normalizeSelection, pickerSection, replyError, rowStatus, settledJobs,
  type Mode, type ModelEntry, type Selection,
} from '../model-catalog-view';
import ModelSection from './ModelSection';

/** What a row says about the last click or removal on it (cleared by the next one). */
interface CardUi {
  removing?: boolean;
  /** Why the last action on this row was refused, as main wrote it. */
  error?: string;
}

type MicReadinessMode = 'keep-ready' | 'release-each';

const MODES: ReadonlyArray<[Mode, string]> = [['recorded', 'Recorded'], ['live', 'Live']];

/** The "Microphone standby" choices: how long the stream is held, or not at all. */
const HOLDS_MS = [30000, 60000, 120000, 300000, 600000, 1800000, 3600000];
const RELEASE = 'release';
export function holdLabel(ms: number): string {
  if (ms >= 3600000 && ms % 3600000 === 0) return `Keep ready · ${ms / 3600000} hour`;
  if (ms >= 60000 && ms % 60000 === 0) return `Keep ready · ${ms / 60000} min`;
  return `Keep ready · ${Math.round(ms / 1000)} sec`;
}

/** The one model main says is selected in this push (empty before it has said). */
const chosenIds = (s: Selection): string[] => (s.active?.modelId ? [s.active.modelId] : []);

/** Long enough to cover normal typing, short enough to feel like autosave. */
const SAVE_DEBOUNCE_MS = 700;

type State = EngineStateRecord;

/**
 * The toolbar card: the model picker, the external server and the options.
 *
 * The picker is a PURE VIEW of main's selection controller. One click is one
 * `model:select(id)`; main downloads, verifies and loads, and pushes
 * `model:selection` {rev, active, pending, jobs}. There is ONE selected model for
 * Recorded and Live: the radio is the same in both views, and the Recorded | Live
 * switch only changes which ratings are shown. A row's phase, percent or red
 * reason is its job. The job lives in main, so closing and reopening this panel
 * mid-download shows it again. `engineState` carries the selection until the first push.
 */
export default function SettingsPanel({ engineState = null }: {
  engineState?: State | null;
} = {}) {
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
  /** Which ratings the rows show (Accuracy and Speed, or Accuracy and Live). It never changes the selection. */
  const [mode, setMode] = useState<Mode>('recorded');
  /** The user's own hidden list (app-config); null: the registry's default. */
  const [savedHidden, setSavedHidden] = useState<string[] | null>(null);
  const [showHidden, setShowHidden] = useState<Record<string, boolean>>({});
  const [livePreview, setLivePreview] = useState(true);
  /** app-config has answered: only then may the hidden list be written. */
  const appConfigRef = useRef(false);
  /** Only a fallback for which model is chosen, before main has said. */
  const [configModelId, setConfigModelId] = useState('');
  const [cardUi, setCardUi] = useState<Record<string, CardUi>>({});
  /** Download percent per model, from `model:install-progress`. */
  const [progress, setProgress] = useState<Record<string, number>>({});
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
  /** Newest endpoint check wins; an edit drops the one in flight. */
  const probeSeqRef = useRef(0);
  const urlFocusedRef = useRef(false);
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
   * never appears. Clicking a server card, or "Server settings", opens it.
   */
  const [showEndpointForm, setShowEndpointForm] = useState(false);
  // main's resident model; before it has said, the catalog's, then the saved config's.
  const activeId = selection?.active?.modelId
    || engineState?.modelId
    || catalog?.find((e) => e.selected)?.id
    || configModelId;
  /** The one model both hotkeys use. */
  const chosenId = activeId;
  const inUse = new Set([chosenId].filter(Boolean));
  // The catalog knows which group the chosen model is in; the id prefix is only the
  // fallback for the moment before it has answered.
  const isServer = (id: string) => {
    const group = catalog?.find((e) => e.id === id)?.group;
    return group ? group === 'server' : !!id && !id.startsWith('local-') && !id.startsWith('webgpu-');
  };
  const endpointFieldsVisible = [...inUse].some(isServer) || showEndpointForm;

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
    // What was chosen before: the last selection, or (first one) the catalog's choice.
    const was = prev ? chosenIds(prev)
      : catalogRef.current.length ? catalogRef.current.filter((e) => e.selected).map((e) => e.id) : null;
    const fresh = was ? chosenIds(next).filter((id) => !was.includes(id)) : [];
    for (const id of fresh) {
      const entry = catalogRef.current.find((e) => e.id === id);
      if (entry) logDetails(entry, 'selected');
    }
    // The files on disk or a chosen row changed: ask the catalog again.
    if (fresh.length || settled.length) void refreshCatalog();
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

  /**
   * One click is one `model:select`. Main does the rest (download, verify, load,
   * switch) and a newer select supersedes an older one. A click does nothing only
   * when it would say nothing new: a row that cannot run, the row main is already
   * bringing up, or the selected model with nothing wrong.
   */
  const handleSelect = async (entry: ModelEntry) => {
    // Clicking a server model always opens the endpoint fields, whether or not
    // the selection then works: a refusal is the most likely reason someone needs them.
    if (entry.group === 'server') setShowEndpointForm(true);
    if (blockedReason(entry)) return;
    const sel = selectionRef.current;
    if (sel?.pending?.modelId === entry.id) return;
    const job = sel ? sel.jobs[entry.id] ?? null : entry.job;
    if (entry.group !== 'server' && chosenId === entry.id && !jobFailed(job) && !needsDownload(entry)) return;
    const bridge = getModelBridge();
    if (!bridge) return;
    patchUi(entry.id, { error: undefined });
    const reply = await callSelect(() => withDeadline(bridge.select(entry.id), IPC_REPLY_DEADLINE_MS, 'model:select'));
    if (!aliveRef.current || reply.accepted) return;
    patchUi(entry.id, { error: reply.reason || 'Selection rejected' });
  };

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

  // The options and the hidden list live in app-config.
  useEffect(() => {
    const bridge = (window as any).electron?.ipcRenderer;
    if (!bridge) return;
    boundedIpc(bridge).invoke('app-config:get').then((cfg: any) => {
      if (!aliveRef.current || !cfg) return;
      appConfigRef.current = true;
      if (cfg.micReadinessMode) setMicReadinessMode(cfg.micReadinessMode as MicReadinessMode);
      if (typeof cfg.micIdleReleaseMs === 'number') setMicIdleReleaseMs(cfg.micIdleReleaseMs);
      if (typeof cfg.livePreviewWindow === 'boolean') setLivePreview(cfg.livePreviewWindow);
      if (Array.isArray(cfg.hiddenModels)) setSavedHidden(cfg.hiddenModels.filter((x: unknown) => typeof x === 'string'));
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
        .then((refused) => {
          setEndpointSaveError(refused);
          // A saved key is not sent to an address still being typed: leaving the field checks it.
          if (!refused && !(urlFocusedRef.current && apiKey)) void checkEndpointRef.current(false);
        });
    }, SAVE_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [configLoaded, endpointUrl, apiKey]);

  /** `save: false` only looks: the address on screen is the saved one. */
  const checkEndpoint = useCallback(async (save: boolean) => {
    if (!endpointUrl) return;
    const seq = ++probeSeqRef.current;
    const current = () => aliveRef.current && seq === probeSeqRef.current;
    setTestingEndpoint(true);

    try {
      const ipc = ipcRef.current;
      if (!ipc) { setEndpointProbe({ ok: false, error: 'No IPC bridge' }); return; }

      // Save first — testing a URL the adapter has not been given tests the
      // previous one. The debounced autosave may not have fired yet.
      const invoke = (channel: string, ...args: unknown[]) => ipc.invoke(channel, ...args);
      const probe = save ? await saveAndTestEndpoint(invoke, { endpointUrl, apiKey }) : await testEndpoint(invoke);
      if (!current()) return;
      setEndpointProbe(probe);
      if (probe.ok) await refreshCatalog();
    } catch (error) {
      if (current()) setEndpointProbe({ ok: false, error: error instanceof Error ? error.message : 'Test failed' });
    } finally {
      if (current()) setTestingEndpoint(false);
    }
  }, [endpointUrl, apiKey, refreshCatalog]);
  const checkEndpointRef = useRef(checkEndpoint);
  checkEndpointRef.current = checkEndpoint;

  // A saved server is checked when its fields come up, so nobody has to ask.
  useEffect(() => {
    if (configLoaded && endpointFieldsVisible && !dirtyRef.current) void checkEndpointRef.current(false);
  }, [configLoaded, endpointFieldsVisible]);

  /** What the last test proved, or is about to, is not about this address any more. */
  const endpointEdited = () => {
    dirtyRef.current = true;
    probeSeqRef.current++;
    setEndpointProbe(null);
    setTestingEndpoint(false);
    setEndpointSaveError(null);
  };

  const endpointStatus = endpointStatusLabel({
    url: endpointUrl,
    testing: testingEndpoint,
    probe: endpointProbe,
    hasKey: !!apiKey,
  });

  const saveSetting = useCallback(async (updates: Record<string, unknown>) => {
    const ipc = ipcRef.current;
    if (!ipc) return;
    const refused = await saveAppSetting(ipc.invoke, updates);
    if (refused) console.warn(`Failed to save ${Object.keys(updates).join(', ')}: ${refused}`);
    setSettingSaveError(refused);
  }, []);

  const setStandby = (value: string) => {
    const release = value === RELEASE;
    const readiness: MicReadinessMode = release ? 'release-each' : 'keep-ready';
    setMicReadinessMode(readiness);
    if (!release) setMicIdleReleaseMs(Number(value));
    void saveSetting({ micReadinessMode: readiness, ...(release ? {} : { micIdleReleaseMs: Number(value) }) });
  };

  const toggleLivePreview = () => {
    setLivePreview(!livePreview);
    void saveSetting({ livePreviewWindow: !livePreview });
  };

  // --- the card's view of the catalog ---
  const viewEntry = (e: ModelEntry): ModelEntry => {
    const pct = progress[e.id];
    const live = (e.state === 'queued' || e.state === 'downloading') && Number.isFinite(pct);
    return { ...e, state: live ? 'downloading' : e.state, pct: live ? pct : e.pct };
  };
  const entries = (catalog ?? []).map(viewEntry);
  const hidden = hiddenIds(entries, savedHidden);
  const statusOf = (e: ModelEntry) => {
    const ui = cardUi[e.id] ?? {};
    return rowStatus(e, { job: jobOf(e), removing: ui.removing, error: ui.error ?? null });
  };
  const setHidden = (next: string[]) => {
    setSavedHidden(next);
    if (appConfigRef.current) void saveSetting({ hiddenModels: next });
  };
  const hide = (e: ModelEntry) => setHidden([...hidden, e.id]);
  const show = (e: ModelEntry) => setHidden([...hidden].filter((id) => id !== e.id));

  const gpuMissing = gpuInfo && !gpuInfo.available && !gpuInfo.indeterminate;
  const section = (group: 'cpu' | 'webgpu', suffix: string | null = null) => (
    <ModelSection
      group={group}
      title={<>{GROUP_TITLES[group]}{suffix && <span className="suffix"> · {suffix}</span>}</>}
      mode={mode}
      section={pickerSection(entries, group, mode, hidden, inUse)}
      statusOf={statusOf}
      chosenId={chosenId}
      inUse={inUse}
      open={!!showHidden[group]}
      onToggle={() => setShowHidden({ ...showHidden, [group]: !showHidden[group] })}
      onSelect={handleSelect}
      onHide={hide}
      onShow={show}
      onRemove={runRemove}
    />
  );
  const serverRow = (e: ModelEntry) => {
    const status = statusOf(e);
    const picked = e.id === chosenId;
    return (
      <div
        key={e.id}
        className={`sv${picked ? ' sel' : ''}${status.pending ? ' pending' : ''}`}
        role="radio"
        aria-checked={picked}
        data-model-id={e.id}
        data-pending={status.pending ? 'true' : 'false'}
        onClick={() => handleSelect(e)}
      >
        <span className="rad" />
        <span className="nm"><span className="t">{displayName(e)}</span></span>
        {status.text && (
          <span className={`sst ${status.tone}`} data-status="" title={status.title ?? status.text}>{status.text}</span>
        )}
      </div>
    );
  };
  const holds = HOLDS_MS.includes(micIdleReleaseMs) ? HOLDS_MS : [...HOLDS_MS, micIdleReleaseMs].sort((a, b) => a - b);

  return (
    <div>
      <div className="top">
        <b>Model</b>
        <div className="seg">
          {MODES.map(([m, name]) => (
            <button type="button" key={m} data-mode={m} className={mode === m ? 'on' : ''} aria-pressed={mode === m} onClick={() => setMode(m)}>{name}</button>
          ))}
        </div>
      </div>

      <div role="radiogroup" aria-label="Engine and model">
        {catalog === null && !catalogError && <div className="hd">Loading models...</div>}
        {catalogError && <p className="note or-note">{catalogError}</p>}
        {section('cpu')}
        {section('webgpu', gpuMissing ? 'not available' : null)}

        <div className="hd">External server</div>
        {entries.filter((e) => e.group === 'server').map(serverRow)}
        <div
          className="sv"
          data-model-id="server-url"
          role="button"
          aria-expanded={endpointFieldsVisible}
          onClick={() => setShowEndpointForm((open) => !open)}
        >
          <span className="nm">Server settings</span>
          {serverState === 'checking' && <span className="sst">checking…</span>}
        </div>
      </div>

      {endpointFieldsVisible && (
        <div className="form">
          <label>
            Server address
            <input
              type="text"
              className="mono"
              value={endpointUrl}
              onFocus={() => { urlFocusedRef.current = true; }}
              onBlur={() => { urlFocusedRef.current = false; if (dirtyRef.current && !endpointProbe) void checkEndpoint(true); }}
              onChange={(e) => { endpointEdited(); setEndpointUrl(e.target.value); }}
              placeholder="192.168.1.10:20300"
              title="Address and port. A full http:// or https:// URL also works."
            />
          </label>
          {endpointSaveError && <p className="note">Not saved. {endpointSaveError}</p>}
          <label>
            API Key
            <input
              type="password"
              value={apiKey}
              onChange={(e) => { endpointEdited(); setApiKey(e.target.value); }}
              placeholder="sk-..."
            />
          </label>
          <div className="test">
            <span className={`dot${endpointStatus.tone === 'ok' ? '' : endpointStatus.tone === 'idle' ? ' off' : ` ${endpointStatus.tone}`}`} />
            <span className={`tiny ${endpointStatus.tone}`} title={endpointStatus.label}>{endpointStatus.label}</span>
            {endpointStatus.detail && <span className="tiny">{endpointStatus.detail}</span>}
            <button type="button" className="primary" onClick={() => void checkEndpoint(true)} disabled={testingEndpoint}>Test Connection</button>
          </div>
        </div>
      )}

      <div className="hd">Options</div>
      <div className="or">
        <span>Show my words on screen</span>
        <button
          type="button"
          className="reset"
          title="Put the line back beside the clock"
          onClick={() => { void (window as any).electronAPI?.resetLivePanel?.(); }}
        >
          Reset position
        </button>
        <button
          type="button"
          className={`sw${livePreview ? ' on' : ''}`}
          role="switch"
          aria-checked={livePreview}
          aria-label="Show my words on screen"
          onClick={toggleLivePreview}
        />
      </div>
      <div className="or">
        <span>Microphone standby</span>
        <select
          className="field"
          data-field="standby"
          value={micReadinessMode === 'release-each' ? RELEASE : String(micIdleReleaseMs)}
          onChange={(e) => setStandby(e.target.value)}
        >
          {holds.map((ms) => <option key={ms} value={String(ms)}>{holdLabel(ms)}</option>)}
          <option value={RELEASE}>Release after each use</option>
        </select>
      </div>
      {settingSaveError && <p className="note or-note">Not saved. {settingSaveError}</p>}
    </div>
  );
}
