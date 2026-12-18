import type { FooterLines } from '../engine-status-label';

/**
 * Two status lines (the state and each hotkey's model and where it runs), then
 * Debug and Settings. Nothing here is assumed: it all comes from the engine record.
 */
export default function Footer({ lines, view, onDebug, onSettings }: {
  lines: FooterLines;
  view: string;
  onDebug: () => void;
  onSettings: () => void;
}) {
  return (
    <div className="foot">
      <span className={`l ${lines.tone}`} title={`${lines.state} · Recorded: ${lines.recorded}\nLive: ${lines.live}`}>
        <span className="dot" />
        <span className="lines">
          <b>{lines.state}</b> · Recorded: {lines.recorded}
          <br />
          Live: {lines.live}
        </span>
      </span>
      <span className="r">
        <button type="button" className={view === 'debug' ? 'on' : ''} onClick={onDebug}>Debug</button>
        <button type="button" className={view === 'settings' ? 'on' : ''} onClick={onSettings}>Settings</button>
      </span>
    </div>
  );
}
