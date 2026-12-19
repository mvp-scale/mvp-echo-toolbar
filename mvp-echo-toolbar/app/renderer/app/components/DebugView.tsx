import { useEffect, useState } from 'react';
import { askAppPaths } from '../app-paths';
import PathRow from './PathRow';

export default function DebugView() {
  const [log, setLog] = useState({ path: '', on: false });
  /** Where "Save log" put the file, or why it could not. */
  const [saved, setSaved] = useState<{ path?: string; error?: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void askAppPaths().then((p) => { if (alive) setLog({ path: p.log, on: p.logging === true }); });
    return () => { alive = false; };
  }, []);

  const invoke = (channel: string) => Promise.resolve()
    .then(() => (window as any).electron?.ipcRenderer?.invoke(channel));
  const openConsole = () => { invoke('debug:open-devtools').catch(() => {}); };
  const saveLog = () => {
    invoke('debug:save-log')
      .then((r: any) => setSaved(r?.success ? { path: r.path } : { error: r?.error || 'no reply' }))
      .catch((e: any) => setSaved({ error: String(e?.message || e) }));
  };

  return (
    <div className="set" data-testid="debug-view">
      <div className="lb">Console output</div>
      <div className="ln">
        <button type="button" className="btn" onClick={openConsole}>Open console</button>
        <button type="button" className="btn" onClick={saveLog}>Save log</button>
      </div>
      {saved?.path && <PathRow label="Saved to" value={saved.path} />}
      {saved?.error && <div className="ln">Could not save the log ({saved.error}). Try again.</div>}
      <PathRow label={`Log file (${log.on ? 'on' : 'off'})`} value={log.path} />
    </div>
  );
}
