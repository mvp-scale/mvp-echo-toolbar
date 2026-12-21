import { displayName, type ModelEntry, type Mode, type Rating, type RowStatus } from '../model-catalog-view';
import { EyeIcon } from './icons';

interface ModelRowProps {
  entry: ModelEntry;
  mode: Mode;
  status: RowStatus;
  /** The one selected model (both Recorded and Live use it). */
  chosen: boolean;
  /** The selected model cannot be hidden. */
  inUse: boolean;
  top: boolean;
  onSelect: (entry: ModelEntry) => void;
  onHide: (entry: ModelEntry) => void;
}

function Stars({ rating }: { rating: Rating | null }) {
  if (!rating) return <div className="c st" />;
  return (
    <div className="c st" title={rating.text}>
      {rating.stars === null
        ? <span className="e">n/a</span>
        : <>{'★'.repeat(rating.stars)}<span className="e">{'★'.repeat(3 - rating.stars)}</span></>}
    </div>
  );
}

/**
 * One model: radio, name, two star columns, size, eye. While main works on it
 * the size column says what (percent, phase, or the red reason) over a thin bar.
 */
export default function ModelRow({ entry, mode, status, chosen, inUse, top, onSelect, onHide }: ModelRowProps) {
  const rating = entry.ratings?.[mode] ?? null;
  const tone = status.tone === 'error' ? ' error' : status.tone === 'busy' ? ' busy' : '';
  return (
    <div
      className={`row${chosen ? ' sel' : ''}${status.pending ? ' pending' : ''}`}
      role="radio"
      aria-checked={chosen}
      data-model-id={entry.id}
      data-pending={status.pending ? 'true' : 'false'}
      onClick={() => onSelect(entry)}
    >
      <div className="rad" />
      <div className="nm">
        <span className="t">{displayName(entry)}</span>
        {top && <span className="badge">Top pick</span>}
      </div>
      <Stars rating={rating?.accuracy ?? null} />
      <Stars rating={rating?.speed ?? null} />
      <div className={`s${tone}`} data-status="" title={status.title ?? (status.tone === 'none' ? undefined : status.text)}>
        {status.text}
      </div>
      <div className="x">
        <button
          type="button"
          className="ic"
          disabled={inUse}
          aria-label="Hide this model"
          title={inUse ? 'In use: cannot hide' : 'Hide this model'}
          onClick={(e) => { e?.stopPropagation?.(); if (!inUse) onHide(entry); }}
        >
          <EyeIcon />
        </button>
      </div>
      {status.bar !== null && (
        <div className="bar" role="progressbar" aria-valuenow={status.bar} aria-valuemin={0} aria-valuemax={100}>
          <i style={{ width: `${status.bar}%` }} />
        </div>
      )}
    </div>
  );
}
