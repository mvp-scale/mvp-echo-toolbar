/**
 * The live line: one band of subtitles for your voice, for both keys. Left to right: the toolbar's own icon (is it hearing
 * me?), the app that gets the words, the words, Stop. It draws the last view main sent and reports gestures back; main
 * decides the state and the wording. Dictated text is never logged.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { atEnd, clampLevel, createDrag, createRest, createWheel, type DragStart } from './panel-gesture';
import { CloseIcon, ICON_WORDS, IntoIcon, StateIcon, StopIcon, type LineIcon } from './icons';

export interface PanelView {
  session: 'live' | 'record' | 'notice';
  /** The microphone is on: Stop is offered and the voice line moves. */
  on: boolean;
  icon: LineIcon;
  /** Said where the words go, when there are none or something is wrong. */
  message: string;
  /** One short fact beside the words: a clock, "5 waiting", "4 words copied". */
  fact: string;
  typed: string;
  rest: string;
  retry: boolean;
  target: { name: string; icon: string | null } | null;
  front: { name: string } | null;
  hint: string | null;
  kind: 'line' | 'column';
  /** The edges that can be pulled: any of l, r, t, b. */
  edges: string;
  inBar: boolean;
  docked: boolean;
  /** Lines of text it is tall; 0 in a column. */
  lines: number;
  size: number;
  lineHeight: number;
  sizeNote: string | null;
  dark: boolean;
  stopKey: string;
}

type Action = DragStart | 'drag-move' | 'drag-end' | 'rest' | 'hover-on' | 'hover-off' | 'stop'
  | 'type-here' | 'close' | 'copy-again' | 'bigger' | 'smaller' | 'size-reset';

declare global {
  interface Window {
    livePanel?: {
      getState(): Promise<PanelView | null>;
      action(type: Action): Promise<unknown>;
      onState(cb: (view: PanelView | null) => void): () => void;
      onLevel(cb: (level: number) => void): () => void;
    };
  }
}

const send = (type: Action) => { window.livePanel?.action(type)?.catch?.(() => {}); };

/** What gives way when it is narrow, in this order (panel.css, data-drop): never the icon, the words or Stop. */
const DROPS = ['c', 'l', 'f', 'h', 'a']; // chip, the label of "Type in", the fact, "Type in", the app
const MIN_WORDS = 72;

export default function PanelApp() {
  const [view, setView] = useState<PanelView | null>(null);
  const viewRef = useRef<PanelView | null>(null);
  const meterRef = useRef<HTMLElement | null>(null);
  const bandRef = useRef<HTMLDivElement | null>(null);
  const wordsRef = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);
  const drag = useRef<ReturnType<typeof createDrag> | null>(null);
  viewRef.current = view;

  const setLevel = useCallback((level: number) => {
    meterRef.current?.style.setProperty('--lvl', String(level));
  }, []);

  /** Everything that depends on measured widths and heights. */
  const fit = useCallback(() => {
    const band = bandRef.current;
    const words = wordsRef.current;
    if (!band || !words) return;
    const inner = words.firstElementChild as HTMLElement | null;
    if (viewRef.current?.kind === 'line') {
      const needs = () => Math.min(MIN_WORDS, inner?.scrollWidth ?? 0);
      let dropped = '';
      band.dataset.drop = dropped;
      for (const drop of DROPS) {
        if (band.scrollWidth <= band.clientWidth + 1 && words.clientWidth >= needs()) break;
        dropped += drop;
        band.dataset.drop = dropped;
      }
    } else band.dataset.drop = '';
    words.classList.toggle('clip', viewRef.current?.lines === 1 && !!inner && inner.offsetWidth > words.clientWidth);
    if (follow.current) words.scrollTop = words.scrollHeight;
  }, []);

  useEffect(() => {
    let pushed = false;
    let mounted = true;
    const offState = window.livePanel?.onState((next) => { pushed = true; setView(next); });
    const offLevel = window.livePanel?.onLevel((level) => { setLevel(viewRef.current?.on ? clampLevel(level) : 0); });
    window.livePanel?.getState()
      .then((first) => { if (mounted && !pushed && first) setView(first); })
      .catch(() => {});
    return () => { mounted = false; offState?.(); offLevel?.(); };
  }, []);

  useEffect(() => {
    drag.current = createDrag(
      send,
      (fn) => window.requestAnimationFrame(fn),
      (id) => window.cancelAnimationFrame(id),
    );
    const step = createWheel();
    const rest = createRest(() => send('rest'), (fn, ms) => window.setTimeout(fn, ms), (id) => window.clearTimeout(id));
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault(); // never zoom the page
      const action = step(e.deltaY, Date.now());
      if (action) send(action);
    };
    const onMove = (e: globalThis.PointerEvent) => rest.move(e.clientX, e.clientY, e.buttons);
    const onEnter = () => send('hover-on');
    const onLeave = () => { rest.leave(); send('hover-off'); };
    const root = typeof document === 'undefined' ? null : document.documentElement;
    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('resize', fit);
    root?.addEventListener('pointermove', onMove);
    root?.addEventListener('pointerenter', onEnter);
    root?.addEventListener('pointerleave', onLeave);
    return () => {
      drag.current?.end();
      rest.leave();
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('resize', fit);
      root?.removeEventListener('pointermove', onMove);
      root?.removeEventListener('pointerenter', onEnter);
      root?.removeEventListener('pointerleave', onLeave);
    };
  }, []);

  useEffect(() => {
    if (!view) return;
    if (typeof document !== 'undefined') document.documentElement.dataset.theme = view.dark ? 'dark' : 'light';
    if (!view.on) setLevel(0);
    if (!view.typed && !view.rest) follow.current = true; // a new session
    fit();
  }, [view]);

  if (!view) return null;

  const { icon, typed, rest, message, fact, target, front, on } = view;
  const chip = view.sizeNote || view.hint;
  const state = icon === 'recording' && target ? `Typing into ${target.name}` : icon === 'paused' && target ? `Paused for ${target.name}` : ICON_WORDS[icon];
  const style = { '--fs': `${view.size}px`, '--lh': `${view.lineHeight}px`, '--lines': view.lines } as CSSProperties;

  const press = (e: PointerEvent<HTMLElement>, start: DragStart) => {
    if ((e.target as Element).closest?.('button')) return;
    if (drag.current?.down(e.button, start)) e.currentTarget.setPointerCapture(e.pointerId);
  };
  const release = () => drag.current?.end();

  return (
    <div
      id="panel"
      role="group"
      aria-label="MVP-Echo voice line"
      className={view.inBar ? 'inbar' : view.docked ? 'docked' : ''}
      data-icon={icon}
      data-kind={view.kind}
      data-lines={view.lines === 1 ? 'one' : 'more'}
      style={style}
      onPointerDown={(e: PointerEvent<HTMLElement>) => press(e, 'drag-start')}
      onPointerMove={(e: PointerEvent) => drag.current?.move(e.buttons)}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
    >
      <div className="band" ref={bandRef} data-drop="">
        <span className="p-icon" title={state}><StateIcon icon={icon} /></span>
        <span className="sr" role="status" aria-live="polite">{message || state}</span>
        {target && (
          <span className="p-app" id="p-app" title={state}>
            {target.icon
              ? <img src={target.icon} width={16} height={16} alt={target.name} draggable={false} />
              : target.name.charAt(0).toUpperCase()}
          </span>
        )}
        <div
          className="p-words"
          id="p-words"
          ref={wordsRef}
          onScroll={(e: { currentTarget: HTMLDivElement }) => { follow.current = atEnd(e.currentTarget); }}
        >
          {message
            ? <span className="p-message" title={message}>{message}</span>
            : (
              <span className="p-text">
                <span className="fin">{typed}</span>
                <span className="ten">{(typed && rest ? ' ' : '') + rest}</span>
              </span>
            )}
        </div>
        {chip && (view.sizeNote
          ? <button type="button" className="p-chip" title="Back to normal text size" onClick={() => send('size-reset')}>{chip}</button>
          : <span className="p-chip">{chip}</span>)}
        {fact && <span className="p-fact" title={fact}>{fact}</span>}
        {front && (
          <button type="button" className="btn" id="p-here" aria-label={`Type in ${front.name}`} title={`Type the waiting words in ${front.name} instead`} onClick={() => send('type-here')}>
            <IntoIcon /><span className="label">{`Type in ${front.name}`}</span>
          </button>
        )}
        {view.retry && <button type="button" className="btn" id="p-retry" onClick={() => send('copy-again')}>Try again</button>}
        {on && (
          <button type="button" className="btn square" id="p-stop" aria-label="Stop" title={`Stop (${view.stopKey})`} onClick={() => send('stop')}>
            <StopIcon />
          </button>
        )}
        {!on && icon !== 'processing' && (
          <button type="button" className="btn square quiet" id="p-close" aria-label="Close" title="Close" onClick={() => send('close')}>
            <CloseIcon />
          </button>
        )}
      </div>
      <i className="meter" aria-hidden="true"><i id="p-level" ref={meterRef} /></i>
      {[...view.edges].map((edge) => (
        <b
          key={edge}
          className="edge"
          data-edge={edge}
          onPointerDown={(e: PointerEvent<HTMLElement>) => { e.stopPropagation(); press(e, `resize-${edge}` as DragStart); }}
        />
      ))}
    </div>
  );
}
