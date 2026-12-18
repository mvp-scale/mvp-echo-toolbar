import { useEffect, useState } from 'react';
import { askAppPaths, type AppPaths } from '../app-paths';
import { playStartSound } from '../audio/start-sound';
import { playCompletionSound } from '../audio/completion-sound';
import { playNothingHeardSound, playRefusedSound } from '../audio/notice-sounds';
import { playWarningSound } from '../audio/warning-sound';
import PathRow from './PathRow';

/** The tray's own icons, by the state they show. */
const ICONS = {
  ready: new URL('../../../main/icons/tray-ready.png', import.meta.url).href,
  recording: new URL('../../../main/icons/tray-recording.png', import.meta.url).href,
  processing: new URL('../../../main/icons/tray-processing.png', import.meta.url).href,
  done: new URL('../../../main/icons/tray-done.png', import.meta.url).href,
  error: new URL('../../../main/icons/tray-error.png', import.meta.url).href,
};

/** Tray icon, what it means, and the cue that goes with it (the real cue definitions). */
export const SIGNAL_ROWS: ReadonlyArray<{ icon: keyof typeof ICONS; label: string; sound?: [string, () => void] }> = [
  { icon: 'ready', label: 'Ready' },
  { icon: 'recording', label: 'Listening (start talking)', sound: ['Start chirp', playStartSound] },
  { icon: 'processing', label: 'Working' },
  { icon: 'done', label: 'Done', sound: ['Ding', playCompletionSound] },
  { icon: 'processing', label: 'No speech heard', sound: ['Two low notes', playNothingHeardSound] },
  { icon: 'processing', label: 'Not ready yet', sound: ['Blip', playRefusedSound] },
  { icon: 'recording', label: 'Time almost up', sound: ['Warble', playWarningSound] },
  { icon: 'error', label: 'Problem', sound: ['Warble', playWarningSound] },
];

export interface KeyStatus {
  label: string;
  registered: boolean;
  /** Set when the key is off on purpose (for example, same as the dictation hotkey). */
  reason?: string | null;
}

type Chip = { text: string; tone: 'ok' | 'bad' | 'off' };

/** Working / Not working / Off, from what main reports. Nothing known yet: no chip. */
export function chipFor(status: KeyStatus | null): Chip | null {
  if (!status) return null;
  if (status.registered) return { text: 'Working', tone: 'ok' };
  if (status.reason) return { text: status.reason.replace(/^Off:?\s*/i, 'Off: '), tone: 'off' };
  return { text: 'Not working (another app may be using it)', tone: 'bad' };
}

const asStatus = (s: any): KeyStatus | null => (s && typeof s.label === 'string' ? s : null);

/** Help: what the tray shows and sounds, the two shortcuts, and the files. */
export default function HelpView() {
  const [dictate, setDictate] = useState<KeyStatus | null>(null);
  const [live, setLive] = useState<KeyStatus | null>(null);
  const [paths, setPaths] = useState<AppPaths>({ config: '', log: '' });

  useEffect(() => {
    let alive = true;
    const ipc = (window as any).electron?.ipcRenderer;
    const api = (window as any).electronAPI;
    const ask = (call: () => unknown, set: (s: KeyStatus | null) => void) => {
      Promise.resolve().then(call).then((s) => { if (alive) set(asStatus(s)); }).catch(() => {});
    };
    ask(() => ipc?.invoke('hotkey:get-status'), setDictate);
    ask(() => (api?.getLiveHotkeyStatus ? api.getLiveHotkeyStatus() : ipc?.invoke('hotkey:get-live-status')), setLive);
    void askAppPaths().then((p) => { if (alive) setPaths(p); });
    return () => { alive = false; };
  }, []);

  const shortcut = (name: string, status: KeyStatus | null) => {
    const chip = chipFor(status);
    return (
      <div className="ln" data-shortcut={name}>
        {name} <span className="mono">{status?.label ?? '…'}</span>
        {chip && <span className={`dot${chip.tone === 'ok' ? '' : ` ${chip.tone}`}`} />}
        {chip && <span className="tiny">{chip.text}</span>}
      </div>
    );
  };

  return (
    <div className="set" data-testid="help-view">
      <div className="lb">Tray icon and sound</div>
      {SIGNAL_ROWS.map(({ icon, label, sound }) => (
        <div className="sig" key={label} data-signal={label}>
          <img src={ICONS[icon]} alt={icon} />
          <span className="nm">{label}</span>
          {sound
            ? <button type="button" className="btn" onClick={sound[1]}>▶ {sound[0]}</button>
            : <span className="tiny">silent</span>}
        </div>
      ))}
      <div className="lb">Shortcuts</div>
      {shortcut('Dictate', dictate)}
      {shortcut('Live', live)}
      <PathRow label="Config file (restart to apply)" value={paths.config} />
      <PathRow label="Log file" value={paths.log} />
    </div>
  );
}
