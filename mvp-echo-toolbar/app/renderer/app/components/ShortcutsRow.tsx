import { useEffect, useState } from 'react';

interface KeyStatus {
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

const TONE: Record<Chip['tone'], string> = {
  ok: 'bg-green-400',
  bad: 'bg-red-500',
  off: 'border border-muted-foreground/40',
};

/**
 * Read-only: both global shortcuts and whether each registered. There is no
 * rebind control today (the dictation key has none either), so the hint says
 * where the keys live.
 */
export default function ShortcutsRow() {
  const [dictate, setDictate] = useState<KeyStatus | null>(null);
  const [live, setLive] = useState<KeyStatus | null>(null);

  useEffect(() => {
    const ipc = (window as any).electron?.ipcRenderer;
    const api = (window as any).electronAPI;
    let alive = true;
    const ask = (channel: string, direct: (() => Promise<any>) | undefined, set: (s: KeyStatus | null) => void) => {
      const call = direct ? direct() : ipc?.invoke(channel);
      Promise.resolve(call)
        .then((s: any) => { if (alive) set(s && typeof s.label === 'string' ? s : null); })
        .catch(() => {});
    };
    ask('hotkey:get-status', undefined, setDictate);
    ask('hotkey:get-live-status', api?.getLiveHotkeyStatus ? () => api.getLiveHotkeyStatus() : undefined, setLive);
    return () => { alive = false; };
  }, []);

  const row = (name: string, status: KeyStatus | null) => {
    const chip = chipFor(status);
    return (
      <div className="flex items-center gap-1.5 px-2 py-0.5" data-shortcut={name}>
        <span className="text-[10px] text-foreground shrink-0">{name}</span>
        <span className="text-[10px] font-mono text-foreground">{status?.label ?? '…'}</span>
        {chip && (
          <span className="flex items-center gap-1 text-[8px] text-muted-foreground">
            <span className={`inline-block w-1.5 h-1.5 rounded-full ${TONE[chip.tone]}`} />
            {chip.text}
          </span>
        )}
      </div>
    );
  };

  return (
    <div data-testid="shortcuts-row">
      <label className="text-[9px] font-medium text-muted-foreground block mb-0.5">Shortcuts</label>
      {row('Dictate', dictate)}
      {row('Live', live)}
      <p className="text-[8px] text-muted-foreground px-2 mt-0.5">
        Change <span className="font-mono">shortcut</span> / <span className="font-mono">liveShortcut</span> in app-config.json, then restart.
      </p>
    </div>
  );
}
