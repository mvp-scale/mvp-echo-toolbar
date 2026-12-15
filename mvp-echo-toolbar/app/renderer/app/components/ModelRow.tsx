import { displayName, type ModelEntry, type RowStatus } from '../model-catalog-view';

interface ModelRowProps {
  entry: ModelEntry;
  status: RowStatus;
  /** Downloaded, not selected, not bundled: gets the hover-only menu. */
  manageable?: boolean;
  menuOpen?: boolean;
  onSelect: (entry: ModelEntry) => void;
  onToggleMenu?: (entry: ModelEntry) => void;
  onCloseMenu?: (entry: ModelEntry) => void;
  onRedownload?: (entry: ModelEntry) => void;
  onRemove?: (entry: ModelEntry) => void;
}

const TONE_CLASS = {
  error: 'text-red-500',
  busy: 'text-primary',
  muted: 'text-muted-foreground',
  none: 'text-muted-foreground',
} as const;

const stop = (e: any) => e?.stopPropagation?.();

/**
 * One model, one 26px line: radio dot (filled only for the ACTIVE model, a ring
 * while main works on it), compact name, then one short status on the right
 * (size, phase, percent or a red reason). A thin bar runs under the row while it
 * downloads. No buttons, tags or prose; the only control is the hover-only menu.
 */
export default function ModelRow({
  entry, status, manageable = false, menuOpen = false,
  onSelect, onToggleMenu, onCloseMenu, onRedownload, onRemove,
}: ModelRowProps) {
  return (
    <div
      data-model-id={entry.id}
      role="radio"
      aria-checked={entry.selected}
      aria-busy={status.pending || undefined}
      data-pending={status.pending ? 'true' : undefined}
      onClick={() => onSelect(entry)}
      onMouseLeave={() => { if (menuOpen) onCloseMenu?.(entry); }}
      className="group relative flex items-center gap-2.5 h-[26px] px-3 cursor-pointer hover:bg-muted/50"
    >
      <span
        className={`w-3 h-3 rounded-full shrink-0 border ${
          entry.selected
            ? 'border-primary bg-primary ring-2 ring-inset ring-background'
            : status.pending ? 'border-primary border-2 animate-pulse' : 'border-muted-foreground/50'
        }`}
      />
      <span className="flex-1 min-w-0 truncate text-[12px] text-foreground">{displayName(entry)}</span>
      {manageable && (
        <button
          aria-label="More"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(e) => { stop(e); onToggleMenu?.(entry); }}
          className={`px-1 text-[11px] leading-none text-muted-foreground hover:text-foreground ${
            menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
        >
          ⋯
        </button>
      )}
      {status.text && (
        <span className={`shrink-0 max-w-[55%] truncate text-[10px] ${TONE_CLASS[status.tone]}`} title={status.title ?? status.text}>
          {status.text}
        </span>
      )}
      {status.bar !== null && (
        <div
          role="progressbar"
          aria-valuenow={Math.round(status.bar)}
          aria-valuemin={0}
          aria-valuemax={100}
          className="absolute left-3 bottom-0 h-[2px] rounded bg-primary transition-[width]"
          style={{ width: `calc((100% - 1.5rem) * ${Math.max(0, Math.min(100, status.bar)) / 100})` }}
        />
      )}
      {manageable && menuOpen && (
        <div
          role="menu"
          onClick={stop}
          className="absolute right-3 top-6 z-10 w-24 py-0.5 rounded-md border border-border bg-background shadow-lg"
        >
          <button
            role="menuitem"
            onClick={(e) => { stop(e); onRedownload?.(entry); }}
            className="block w-full text-left px-2 py-0.5 text-[11px] text-foreground hover:bg-muted"
          >
            Re-download
          </button>
          <button
            role="menuitem"
            onClick={(e) => { stop(e); onRemove?.(entry); }}
            className="block w-full text-left px-2 py-0.5 text-[11px] text-foreground hover:bg-muted"
          >
            Remove
          </button>
        </div>
      )}
    </div>
  );
}
