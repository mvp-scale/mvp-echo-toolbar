import type { ReactNode } from 'react';
import {
  canManage, displayName, type Mode, type ModelEntry, type PickerSection, type RowStatus,
} from '../model-catalog-view';
import ModelRow from './ModelRow';
import { ChevronIcon, EyeIcon, EyeOffIcon, TrashIcon } from './icons';

interface ModelSectionProps {
  group: string;
  title: ReactNode;
  mode: Mode;
  section: PickerSection;
  statusOf: (entry: ModelEntry) => RowStatus;
  chosenId: string;
  inUse: ReadonlySet<string>;
  open: boolean;
  onToggle: () => void;
  onSelect: (entry: ModelEntry) => void;
  onHide: (entry: ModelEntry) => void;
  onShow: (entry: ModelEntry) => void;
  onRemove: (entry: ModelEntry) => void;
}

/** One group of the card: column titles, rows, and what is tucked away. */
export default function ModelSection(p: ModelSectionProps) {
  const { visible, hidden, top } = p.section;
  if (!visible.length && !hidden.length) return null;
  return (
    <div data-section={p.group}>
      <div className="hd" title="One model for both Recorded and Live">
        <span className="sp">{p.title}</span>
        <span className="c">Accuracy</span>
        <span className="c">{p.mode === 'recorded' ? 'Speed' : 'Live'}</span>
        <span className="s">Size</span>
        <span className="x" />
      </div>
      {visible.map((e) => (
        <ModelRow
          key={e.id}
          entry={e}
          mode={p.mode}
          status={p.statusOf(e)}
          chosen={e.id === p.chosenId}
          inUse={p.inUse.has(e.id)}
          top={e.id === top}
          onSelect={p.onSelect}
          onHide={p.onHide}
        />
      ))}
      {hidden.length > 0 && (
        <div className="hidden-bar" role="button" aria-expanded={p.open} data-hidden-bar={p.group} onClick={p.onToggle}>
          <span><EyeOffIcon /></span>&nbsp;{`${hidden.length} hidden`}
          <span className="sp" />
          <ChevronIcon open={p.open} />
        </div>
      )}
      {p.open && hidden.map((e) => {
        const status = p.statusOf(e);
        const tone = status.tone === 'error' ? ' error' : status.tone === 'busy' ? ' busy' : '';
        return (
          <div className="hrow" key={e.id} data-hidden-id={e.id}>
            <span className="nm"><span className="t">{displayName(e)}</span></span>
            <span className={`s${tone}`} data-status="" title={status.title ?? status.text}>{status.text}</span>
            <span className="x">
              <button type="button" className="ic" aria-label="Show" title="Show" onClick={() => p.onShow(e)}><EyeIcon /></button>
              {canManage(e) && !status.pending && status.tone !== 'busy' && (
                <button
                  type="button"
                  className="ic"
                  aria-label="Remove download"
                  title={`Remove download (frees ${status.text})`}
                  onClick={() => p.onRemove(e)}
                >
                  <TrashIcon />
                </button>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}
