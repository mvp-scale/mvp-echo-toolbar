import { useState, useEffect, useCallback, useRef } from 'react';
import TranscriptionDisplay from './components/TranscriptionDisplay';
import SettingsPanel from './components/SettingsPanel';
import Footer from './components/Footer';
import TitleBar from './components/TitleBar';
import HelpView from './components/HelpView';
import DebugView from './components/DebugView';
import LiveTranscript, { type LivePartial } from './components/LiveTranscript';
import type { EngineStateRecord } from './capture-plan';
import { footerLine, type FooterName } from './engine-status-label';
import { popupHeight, POPUP_MIN_HEIGHT } from './popup-height';
import { getModelBridge, callModel } from './model-api';
import { normalizeCatalog, displayName } from './model-catalog-view';
import { formatCountdown, hotkeyBanner, liveHotkeyBanner } from './state-signal';
import { withDeadline } from './deadlines';
import { CLIPBOARD_DEADLINE_MS } from './ipc-deadlines';

interface TranscriptionData {
  text: string;
  processingTime?: number;
  engine?: string;
  language?: string;
  model?: string;
}

interface CountdownData {
  active: boolean;
  remaining: number;
  total: number;
}

type View = 'main' | 'settings' | 'debug' | 'help';

/** The views that are cards: the popup grows to show all of one. */
const CARDS: ReadonlySet<string> = new Set(['settings', 'debug', 'help']);

/** Detect if running inside Electron */
const isElectron = typeof (window as any).electronAPI !== 'undefined' &&
  navigator.userAgent.toLowerCase().includes('electron');

/**
 * CountdownDisplay - Large countdown timer shown when recording approaches the limit
 */
function CountdownDisplay({ remaining }: { remaining: number }) {
  const timeStr = formatCountdown(remaining);

  // Intensity ramps from 0.5 → 1.0 as remaining goes 60 → 0
  const intensity = Math.max(0, Math.min(1, 1 - remaining / 60));
  // Opacity for the text: starts at 60% red, ends at 100%
  const textOpacity = 0.6 + intensity * 0.4;
  // Glow gets stronger as time runs out
  const glowSize = Math.round(4 + intensity * 16);

  return (
    <div className="flex flex-col items-center justify-center h-full px-6 gap-3">
      {/* Countdown timer — red, brightening */}
      <div
        className="text-6xl font-mono font-bold tabular-nums transition-all duration-1000"
        style={{
          color: `rgba(239, 68, 68, ${textOpacity})`,
          textShadow: `0 0 ${glowSize}px rgba(239, 68, 68, ${intensity * 0.5})`,
        }}
      >
        {timeStr}
      </div>

      {/* Label */}
      <div
        className="text-sm font-medium transition-all duration-1000"
        style={{ color: `rgba(239, 68, 68, ${textOpacity * 0.8})` }}
      >
        {remaining <= 10 ? 'Recording will auto-stop!' : 'Recording time remaining'}
      </div>

      {/* Progress bar — red, filling up */}
      <div className="w-full h-2 bg-muted rounded-full overflow-hidden mt-2">
        <div
          className="h-full rounded-full bg-red-500 transition-all duration-1000 ease-linear"
          style={{ width: `${intensity * 100}%`, opacity: 0.6 + intensity * 0.4 }}
        />
      </div>
    </div>
  );
}

export default function PopupApp() {
  const [transcription, setTranscription] = useState<TranscriptionData>({ text: '' });
  const [view, setView] = useState<View>('main');
  /** Where the ? icon goes back to. */
  const [beforeHelp, setBeforeHelp] = useState<View>('main');
  const [version, setVersion] = useState<string | null>(null);
  const [countdown, setCountdown] = useState<CountdownData | null>(null);
  const [engineState, setEngineState] = useState<EngineStateRecord | null>(null);

  // The popup had NO state channel from main and fabricated everything it
  // displayed. It now syncs once and follows every change.
  useEffect(() => {
    const ipc = (window as any).electron?.ipcRenderer;
    if (!ipc) return;
    const onState = (_e: unknown, s: EngineStateRecord) => setEngineState(s);
    ipc.on?.('engine:state', onState);
    ipc.invoke('engine:get-state').then(setEngineState).catch(() => {});
    return () => ipc.removeListener?.('engine:state', onState);
  }, []);

  // What the tray says about a problem is said here too, with what to do (main: notice-advice.js).
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    const ipc = (window as any).electron?.ipcRenderer;
    if (!ipc) return;
    let alive = true;
    const onNotice = (_e: unknown, text: unknown) => { setNotice(typeof text === 'string' && text ? text : null); };
    ipc.on?.('notice:changed', onNotice);
    Promise.resolve()
      .then(() => ipc.invoke('notice:get'))
      .then((text: unknown) => { if (alive) onNotice(null, text); })
      .catch(() => {});
    return () => { alive = false; ipc.removeListener?.('notice:changed', onNotice); };
  }, []);

  /** The view the picker shows, while it is open. */
  const [pickerMode, setPickerMode] = useState<'recorded' | 'live'>('recorded');

  // The footer names the model by its compact catalog name, never its id.
  const [modelNames, setModelNames] = useState<FooterName[]>([]);
  const choices = engineState as (EngineStateRecord & { recordedModelId?: string; liveModelId?: string }) | null;
  useEffect(() => {
    const bridge = getModelBridge();
    if (!bridge) return;
    let alive = true;
    const load = async () => {
      const reply = await callModel(() => bridge.catalog());
      if (!alive || !reply.success) return;
      setModelNames(normalizeCatalog(reply.data).map((e) => ({ id: e.id, short: displayName(e), group: e.group })));
    };
    void load();
    const off = bridge.onCatalogChanged?.(() => { void load(); });
    return () => { alive = false; if (typeof off === 'function') off(); };
  }, [engineState?.modelId, choices?.recordedModelId, choices?.liveModelId]);

  useEffect(() => {
    Promise.resolve()
      .then(() => (window as any).electron?.ipcRenderer?.invoke('app:get-version'))
      .then((v: unknown) => { if (typeof v === 'string' && v) setVersion(v); })
      .catch(() => {});
  }, []);

  // A hotkey that is not registered is said where the user looks (UX-05). Asked
  // again whenever the popup comes forward: main re-registers on resume, unlock
  // and a second launch.
  const [hotkeyStatus, setHotkeyStatus] = useState<{ label: string; registered: boolean } | null>(null);
  useEffect(() => {
    const ipc = (window as any).electron?.ipcRenderer;
    if (!ipc) return;
    const check = () => { ipc.invoke('hotkey:get-status').then(setHotkeyStatus).catch(() => {}); };
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, []);
  const banner = hotkeyBanner(hotkeyStatus);

  // The live hotkey has its own status and its own banner; dictation is unaffected.
  const [liveHotkey, setLiveHotkey] = useState<{ label: string; registered: boolean; reason?: string | null } | null>(null);
  useEffect(() => {
    const api = (window as any).electronAPI;
    const ipc = (window as any).electron?.ipcRenderer;
    const check = () => {
      const ask = api?.getLiveHotkeyStatus ? api.getLiveHotkeyStatus() : ipc?.invoke('hotkey:get-live-status');
      Promise.resolve(ask).then((s: any) => setLiveHotkey(s && typeof s.label === 'string' ? s : null)).catch(() => {});
    };
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, []);
  const liveBanner = liveHotkeyBanner(liveHotkey);

  // A live session's partial text, pushed from main. Shown without taking focus.
  const [livePartial, setLivePartial] = useState<LivePartial | null>(null);
  useEffect(() => {
    const api = (window as any).electronAPI;
    if (!api?.onLivePartial) return;
    const unsubscribe = api.onLivePartial((v: LivePartial) => setLivePartial(v?.active ? v : null));
    return () => { if (typeof unsubscribe === 'function') unsubscribe(); };
  }, []);

  // Load last transcription on mount
  useEffect(() => {
    const api = (window as any).electronAPI;
    if (!api) return;

    api.getLastTranscription().then((data: TranscriptionData) => {
      if (data) {
        setTranscription(data);
      }
    });

    // Listen for live updates
    const unsubscribe = api.onTranscriptionUpdated((data: TranscriptionData) => {
      setTranscription(data);
    });

    return () => {
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, []);

  // Listen for countdown updates (Electron only)
  useEffect(() => {
    const api = (window as any).electronAPI;
    if (!api || !api.onCountdownUpdate) return;

    const unsubscribe = api.onCountdownUpdate((data: CountdownData) => {
      if (data.active) {
        setCountdown(data);
      } else {
        setCountdown(null);
      }
    });

    return () => {
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, []);

  // Browser auto-simulation: cycle through countdown for styling preview
  useEffect(() => {
    if (isElectron) return;

    let remaining = 60;
    setCountdown({ active: true, remaining, total: 600 });

    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining < 0) {
        remaining = 60;
      }
      setCountdown({ active: true, remaining, total: 600 });
    }, 1000);

    return () => clearInterval(timer);
  }, []);

  const handleCopy = useCallback(async () => {
    const api = (window as any).electronAPI;
    if (!api || !transcription.text) return { success: false };
    // Propagate the real answer. main verifies the write by reading the
    // clipboard back; discarding that is what let the badge lie.
    // No answer is "not copied": the badge must never claim an unverified copy.
    const result: any = await withDeadline(
      api.copyToClipboard(transcription.text), CLIPBOARD_DEADLINE_MS, 'copyToClipboard',
    ).catch(() => ({ success: false }));
    return { success: result?.success !== false };
  }, [transcription.text]);

  const handleClose = useCallback(() => {
    const api = (window as any).electronAPI;
    if (api) {
      api.hidePopup();
    }
  }, []);

  const toggle = (next: View) => setView(view === next ? 'main' : next);
  const toggleHelp = () => {
    if (view === 'help') { setView(beforeHelp); return; }
    setBeforeHelp(view);
    setView('help');
  };

  // Countdown and live text take the body over, whatever view was open.
  const shown: string = countdown?.active ? 'countdown' : livePartial?.active ? 'live' : view;
  const card = CARDS.has(shown);

  // Tell main how tall the popup wants to be (it caps to the screen; the body scrolls).
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const sentHeight = useRef<number | null>(null);
  const cardRef = useRef(card);
  cardRef.current = card;
  const [reportHeight] = useState(() => () => {
    let height = POPUP_MIN_HEIGHT;
    if (cardRef.current) {
      const root = rootRef.current;
      const body = bodyRef.current;
      const content = contentRef.current;
      if (!root || !body || !content) return;
      height = popupHeight({ rootHeight: root.offsetHeight, bodyHeight: body.clientHeight, contentHeight: content.offsetHeight });
    }
    if (height === sentHeight.current) return;
    sentHeight.current = height;
    Promise.resolve()
      .then(() => (window as any).electron?.ipcRenderer?.invoke('popup:set-height', height))
      .catch(() => {});
  });
  useEffect(() => { reportHeight(); });
  // The card grows by itself too (the catalog arrives, a group is unfolded).
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const watcher = new ResizeObserver(() => reportHeight());
    watcher.observe(content);
    return () => watcher.disconnect();
  }, [card]);

  return (
    <div className="tb panel" ref={rootRef}>
      <TitleBar version={version} helpOpen={view === 'help'} onHelp={toggleHelp} onClose={handleClose} />

      {banner && (
        <div role="alert" className="flex-shrink-0 px-3 py-1.5 text-[10px] bg-red-500/10 text-red-500 border-b border-border">
          {banner}
        </div>
      )}

      {liveBanner && (
        <div role="alert" className="flex-shrink-0 px-3 py-1.5 text-[10px] bg-red-500/10 text-red-500 border-b border-border">
          {liveBanner}
        </div>
      )}

      {notice && (
        <div role="alert" className="flex-shrink-0 px-3 py-1.5 text-[10px] bg-red-500/10 text-red-500 border-b border-border">
          {notice}
        </div>
      )}

      {/* Title and footer stay pinned; the body scrolls when the screen is too short for the card. */}
      <div className="body" ref={bodyRef}>
        <div ref={contentRef} className={card ? '' : 'h-full'}>
          {shown === 'countdown' ? (
            <CountdownDisplay remaining={countdown!.remaining} />
          ) : shown === 'live' ? (
            <LiveTranscript partial={livePartial!} />
          ) : shown === 'settings' ? (
            <SettingsPanel engineState={engineState} onModeChange={setPickerMode} />
          ) : shown === 'help' ? (
            <HelpView />
          ) : shown === 'debug' ? (
            <DebugView />
          ) : (
            <TranscriptionDisplay
              text={transcription.text}
              processingTime={transcription.processingTime}
              onCopy={handleCopy}
              dictateKey={hotkeyStatus?.label}
              liveKey={liveHotkey?.label}
            />
          )}
        </div>
      </div>

      <Footer
        line={footerLine(engineState, modelNames, shown === 'settings' ? pickerMode : 'recorded')}
        view={view}
        onDebug={() => toggle('debug')}
        onSettings={() => toggle('settings')}
      />
    </div>
  );
}
