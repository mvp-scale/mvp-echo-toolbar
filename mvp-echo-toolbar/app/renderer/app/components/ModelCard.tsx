import {
  actionsFor, chipFor, detailLine, formatBytes, isUnavailable, licenceLine, sourceLine,
  type ActionId, type CardContext, type ModelEntry, type Tone,
} from '../model-catalog-view';

/** An in-page confirm: shown inside the card, never `window.confirm`. */
export interface CardConfirm {
  kind: 'experimental' | 'remove';
  /** The install the user asked for, carried through the confirm. */
  action?: ActionId;
  /** Remove only: what it frees, or null when the catalog gave no size. */
  freedBytes?: number | null;
}

interface ModelCardProps {
  entry: ModelEntry;
  ctx?: CardContext;
  /** A problem WITH a selection (selected, with a note), in amber. */
  note?: string | null;
  /** A plain fact about the last action ("Verified: ..."), in green. */
  info?: string | null;
  /** Why the last action on this card failed, verbatim, in red. */
  error?: string | null;
  confirm?: CardConfirm | null;
  onAction: (entry: ModelEntry, action: ActionId) => void;
  onConfirm: (entry: ModelEntry) => void;
  onDismiss: (entry: ModelEntry) => void;
  /** In the "Not available" list a card says which engine it was for. */
  engineTag?: string | null;
}

const CHIP_CLASS: Record<Tone, string> = {
  ok: 'bg-green-500/15 text-green-600',
  busy: 'bg-blue-500/15 text-blue-500',
  warn: 'bg-amber-500/15 text-amber-500',
  error: 'bg-red-500/15 text-red-500',
  muted: 'bg-muted text-muted-foreground',
};

const DOT_CLASS: Record<Tone, string> = {
  ok: 'bg-green-400',
  busy: 'bg-blue-400 animate-pulse',
  warn: 'bg-amber-400',
  error: 'bg-red-500',
  muted: 'border border-muted-foreground/40',
};

export default function ModelCard({
  entry, ctx = {}, note = null, info = null, error = null, confirm = null,
  onAction, onConfirm, onDismiss, engineTag = null,
}: ModelCardProps) {
  const chip = chipFor(entry, ctx);
  const actions = actionsFor(entry, ctx);
  const detail = detailLine(entry);
  const licence = licenceLine(entry.licence);
  const source = sourceLine(entry);
  const unavailable = isUnavailable(entry);
  const showReason = entry.statusReason && (unavailable || entry.status === 'experimental');

  return (
    <div
      data-model-id={entry.id}
      className={`rounded px-2 py-1 mb-0.5 ${entry.selected ? 'bg-primary/10' : 'hover:bg-muted/50'}`}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${entry.selected ? 'bg-green-400' : DOT_CLASS[chip.tone]}`} />
        <span className="text-[10px] text-foreground font-semibold truncate" title={entry.label}>{entry.label}</span>
        {engineTag && <span className="text-[7px] text-muted-foreground">{engineTag}</span>}
        <span className={`text-[7px] px-1 py-0.5 rounded font-medium shrink-0 ${CHIP_CLASS[chip.tone]}`}>{chip.label}</span>
        {entry.selected && !unavailable && (
          <span className="text-[7px] px-1 py-0.5 rounded font-medium bg-primary/10 text-primary shrink-0">Selected</span>
        )}
        {entry.status === 'experimental' && (
          <span className="text-[7px] px-1 py-0.5 rounded font-medium bg-amber-500/15 text-amber-500 shrink-0">Experimental</span>
        )}
      </div>

      {detail && <div className="text-[8px] text-muted-foreground mt-0.5">{detail}</div>}

      {licence && (
        <div className="text-[8px] text-muted-foreground">
          {licence}
          {entry.licence?.url && (
            <>
              {' · '}
              <a href={entry.licence.url} target="_blank" rel="noreferrer noopener" className="underline">licence</a>
            </>
          )}
        </div>
      )}

      {source && <div className="text-[8px] text-muted-foreground">{source}</div>}
      {entry.requiresLine && <div className="text-[8px] text-muted-foreground">{entry.requiresLine}</div>}
      {entry.measuredLine && <div className="text-[8px] text-foreground">Measured: {entry.measuredLine}</div>}
      {showReason && (
        <div className={`text-[8px] ${unavailable ? 'text-muted-foreground' : 'text-amber-500'}`}>{entry.statusReason}</div>
      )}
      {actions.some((a) => a.disabled) && <div className="text-[8px] text-muted-foreground">{actions.find((a) => a.disabled)?.disabled}</div>}
      {note && <div className="text-[8px] text-amber-500">{note}</div>}
      {info && <div className="text-[8px] text-green-600">{info}</div>}
      {(error || (!note && entry.error)) && <div className="text-[8px] text-red-500">{error ?? entry.error}</div>}

      {actions.length > 0 && !confirm && (
        <div className="flex flex-wrap items-center gap-1 mt-0.5">
          {actions.map((a) => (
            <button
              key={a.id}
              onClick={() => { if (!a.disabled) onAction(entry, a.id); }}
              disabled={!!a.disabled}
              title={a.disabled}
              className={`px-1.5 py-0.5 rounded text-[9px] transition-colors ${
                a.id === 'use' || a.id === 'install' || a.id === 'install-use' || a.id === 'retry' || a.id === 'repair'
                  ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                  : 'bg-muted/60 text-foreground hover:bg-muted'
              } ${a.disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}

      {confirm?.kind === 'experimental' && (
        <div role="alertdialog" className="mt-0.5 p-1 rounded border border-amber-500/40 bg-amber-500/10">
          <div className="text-[8px] text-foreground">
            Experimental: this model has not been tested in this app and may fail to load or give poor text.
            {entry.downloadBytes !== null && ` It will download ${formatBytes(entry.downloadBytes)}.`}
          </div>
          <div className="flex items-center gap-1 mt-0.5">
            <button onClick={() => onConfirm(entry)} className="px-1.5 py-0.5 rounded text-[9px] bg-amber-500 text-white">
              Install experimental model
            </button>
            <button onClick={() => onDismiss(entry)} className="px-1.5 py-0.5 rounded text-[9px] bg-muted/60 text-foreground">
              Not now
            </button>
          </div>
        </div>
      )}

      {confirm?.kind === 'remove' && (
        <div role="alertdialog" className="mt-0.5 p-1 rounded border border-red-500/40 bg-red-500/10">
          <div className="text-[8px] text-foreground">
            {typeof confirm.freedBytes === 'number'
              ? `Remove ${entry.label}? This frees ${formatBytes(confirm.freedBytes)}. You can install it again later.`
              : `Remove ${entry.label}? Its files are deleted. You can install it again later.`}
          </div>
          <div className="flex items-center gap-1 mt-0.5">
            <button onClick={() => onConfirm(entry)} className="px-1.5 py-0.5 rounded text-[9px] bg-red-500 text-white">
              Confirm remove
            </button>
            <button onClick={() => onDismiss(entry)} className="px-1.5 py-0.5 rounded text-[9px] bg-muted/60 text-foreground">
              Keep
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
