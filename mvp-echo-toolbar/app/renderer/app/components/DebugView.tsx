import { useEffect, useState } from 'react';
import { askAppPaths } from '../app-paths';
import PathRow from './PathRow';

export default function DebugView() {
  const [log, setLog] = useState('');
  useEffect(() => {
    let alive = true;
    void askAppPaths().then((p) => { if (alive) setLog(p.log); });
    return () => { alive = false; };
  }, []);

  const openConsole = () => {
    Promise.resolve()
      .then(() => (window as any).electron?.ipcRenderer?.invoke('debug:open-devtools'))
      .catch(() => {});
  };

  return (
    <div className="set" data-testid="debug-view">
      <div className="lb">Console output</div>
      <div className="ln"><button type="button" className="btn" onClick={openConsole}>Open console</button></div>
      <PathRow label="Log file (on)" value={log} />
    </div>
  );
}
