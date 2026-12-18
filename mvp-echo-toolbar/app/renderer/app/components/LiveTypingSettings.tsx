import { useEffect, useState } from 'react';

type MarkerMode = 'off' | 'ascii' | 'braille';
type InjectMode = 'auto' | 'type' | 'paste';

interface LiveSettings {
  liveShortcut: string;
  label: string;
  enabled: boolean;
  markerMode: MarkerMode;
  injectMode: InjectMode;
}

export const MARKER_LABELS: Record<MarkerMode, string> = {
  off: 'Off (type only your words)',
  ascii: 'Dot meter ( .:!| ) while listening',
  braille: 'Braille dots while listening',
};

export const INJECT_LABELS: Record<InjectMode, string> = {
  auto: 'Auto (paste in Windows Terminal and Notepad, type elsewhere)',
  type: 'Always type keystrokes',
  paste: 'Always paste (uses the clipboard, then restores it)',
};

/** Live typing: the live hotkey, the marker style, and the on/off switch. Saves each change at once. */
export default function LiveTypingSettings() {
  const [settings, setSettings] = useState<LiveSettings | null>(null);
  const [hotkey, setHotkey] = useState('');
  const [error, setError] = useState<string | null>(null);

  const call = (channel: string, updates?: object): Promise<any> => {
    const api = (window as any).electronAPI;
    const direct = channel === 'live:get-settings' ? api?.getLiveSettings : api?.setLiveSettings;
    if (direct) return Promise.resolve(updates === undefined ? direct() : direct(updates));
    return Promise.resolve((window as any).electron?.ipcRenderer?.invoke(channel, updates));
  };

  useEffect(() => {
    let alive = true;
    call('live:get-settings')
      .then((s: any) => {
        if (!alive || !s || s.success === false) return;
        setSettings(s);
        setHotkey(s.label ?? '');
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const save = (updates: object) => {
    setError(null);
    call('live:set-settings', updates)
      .then((s: any) => {
        if (s && s.success) { setSettings(s); setHotkey(s.label ?? ''); return; }
        setError((s && s.error) || 'Not saved.');
        if (settings) setHotkey(settings.label);
      })
      .catch((e: any) => setError(String((e && e.message) || e)));
  };

  if (!settings) return null;

  return (
    <div data-testid="live-typing-settings">
      <label className="text-[9px] font-medium text-muted-foreground block mb-0.5">Live typing</label>
      <label className="flex items-center gap-1.5 px-2 py-0.5 text-[10px] text-foreground">
        <input
          type="checkbox"
          data-field="enabled"
          checked={settings.enabled}
          onChange={(e) => save({ enabled: e.target.checked })}
        />
        Type into the focused app
      </label>
      <div className="flex items-center gap-1.5 px-2 py-0.5">
        <span className="text-[10px] text-foreground shrink-0">Live key</span>
        <input
          type="text"
          data-field="liveShortcut"
          value={hotkey}
          onChange={(e) => setHotkey(e.target.value)}
          onBlur={() => { if (hotkey.trim() && hotkey.trim() !== settings.label) save({ liveShortcut: hotkey.trim() }); }}
          placeholder="Ctrl+Alt+X"
          className="w-28 px-1 py-0.5 text-[10px] bg-background border border-border rounded font-mono"
        />
      </div>
      <div className="flex items-center gap-1.5 px-2 py-0.5">
        <span className="text-[10px] text-foreground shrink-0">Marker</span>
        <select
          data-field="markerMode"
          value={settings.markerMode}
          onChange={(e) => save({ markerMode: e.target.value })}
          className="px-1 py-0.5 text-[10px] bg-background border border-border rounded"
        >
          {(Object.keys(MARKER_LABELS) as MarkerMode[]).map((m) => (
            <option key={m} value={m}>{MARKER_LABELS[m]}</option>
          ))}
        </select>
      </div>
      <div className="flex items-center gap-1.5 px-2 py-0.5">
        <span className="text-[10px] text-foreground shrink-0">Insert</span>
        <select
          data-field="injectMode"
          value={settings.injectMode ?? 'auto'}
          onChange={(e) => save({ injectMode: e.target.value })}
          className="px-1 py-0.5 text-[10px] bg-background border border-border rounded"
        >
          {(Object.keys(INJECT_LABELS) as InjectMode[]).map((m) => (
            <option key={m} value={m}>{INJECT_LABELS[m]}</option>
          ))}
        </select>
      </div>
      {error && <p className="text-[9px] text-red-500 px-2">Not saved. {error}</p>}
    </div>
  );
}
