import type { FooterLine } from '../engine-status-label';

/**
 * One status line (state, model, CPU or GPU), then Debug and Settings. Nothing
 * here is assumed: it all comes from the engine record.
 */
export default function Footer({ line, view, onDebug, onSettings }: {
  line: FooterLine;
  view: string;
  onDebug: () => void;
  onSettings: () => void;
}) {
  return (
    <div className="foot">
      <span className={`l ${line.tone}`} title={line.text}>
        <span className="dot" />
        <span className="lines">{line.text}</span>
      </span>
      <span className="r">
        <button type="button" className={view === 'debug' ? 'on' : ''} onClick={onDebug}>Debug</button>
        <button type="button" className={view === 'settings' ? 'on' : ''} onClick={onSettings}>Settings</button>
      </span>
    </div>
  );
}
