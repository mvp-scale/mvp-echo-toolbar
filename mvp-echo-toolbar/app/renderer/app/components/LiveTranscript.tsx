/**
 * The popup's view while a live session runs: text already settled, then text
 * that may still change (grey). Shown without taking focus; it only renders.
 */
export interface LivePartial {
  active: boolean;
  committed: string;
  tentative: string;
}

export default function LiveTranscript({ partial }: { partial: LivePartial }) {
  const empty = !partial.committed && !partial.tentative;
  return (
    <div className="px-3 py-2" data-testid="live-transcript">
      <div className="flex items-center gap-1.5 mb-1">
        <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
        <span className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
          Live transcribe
        </span>
      </div>
      <p role="status" aria-live="polite" className="text-xs leading-relaxed whitespace-pre-wrap select-text">
        {empty && <span className="text-muted-foreground">Listening… speak now</span>}
        {partial.committed}
        {partial.committed && partial.tentative ? ' ' : ''}
        {partial.tentative && <span className="text-muted-foreground">{partial.tentative}</span>}
      </p>
    </div>
  );
}
