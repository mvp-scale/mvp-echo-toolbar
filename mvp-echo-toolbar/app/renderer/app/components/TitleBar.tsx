/** The card's title bar (draggable): name, version, Help, close. */
export default function TitleBar({ version, helpOpen, onHelp, onClose }: {
  version: string | null;
  helpOpen: boolean;
  onHelp: () => void;
  onClose: () => void;
}) {
  return (
    <div className="title draggable">
      <span className="logo">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 2a2 2 0 0 0-2 2v8a2 2 0 0 0 4 0V4a2 2 0 0 0-2-2zM18 12a6 6 0 0 1-12 0H4a8 8 0 0 0 16 0z" />
        </svg>
      </span>
      MVP-Echo Toolbar
      {version && <span className="ver">{version}</span>}
      <button type="button" className="help non-draggable" title="Help" aria-label="Help" aria-pressed={helpOpen} onClick={onHelp}>?</button>
      <button type="button" className="close non-draggable" aria-label="Close" onClick={onClose}>✕</button>
    </div>
  );
}
