/** The live panel's pointer and wheel rules, free of the DOM. */

/** A press on the panel moves it; a press on an edge resizes it. */
export type DragStart = 'drag-start' | 'resize-l' | 'resize-r' | 'resize-t' | 'resize-b';
export type DragAction = DragStart | 'drag-move' | 'drag-end';

/** No coordinates: main reads the cursor itself and applies the drag threshold. */
export function createDrag(
  send: (type: DragAction) => void,
  requestFrame: (fn: () => void) => number,
  cancelFrame: (id: number) => void,
) {
  let dragging = false;
  let pending: number | null = null;

  const end = () => {
    if (!dragging) return;
    dragging = false;
    // The last move goes out before the end, not after it.
    if (pending !== null) {
      cancelFrame(pending);
      pending = null;
      send('drag-move');
    }
    send('drag-end');
  };

  return {
    /** True when this press started a drag. */
    down(button: number, start: DragStart = 'drag-start'): boolean {
      if (dragging || button !== 0) return false;
      dragging = true;
      send(start);
      return true;
    },
    move(buttons: number): void {
      if (!dragging) return;
      if (buttons === 0) end();
      else if (buttons & 1 && pending === null) {
        pending = requestFrame(() => {
          pending = null;
          send('drag-move');
        });
      }
    },
    end,
  };
}

/** One step per mouse notch; small touchpad deltas add up, and expire after 300 ms. */
export function createWheel() {
  let sum = 0;
  let last = 0;
  return (deltaY: number, now: number): 'bigger' | 'smaller' | null => {
    if (now - last > 300) sum = 0;
    last = now;
    sum = Math.abs(deltaY) >= 100 ? deltaY : sum + deltaY;
    if (Math.abs(sum) < 100) return null;
    const step = sum < 0 ? 'bigger' : 'smaller';
    sum = 0;
    return step;
  };
}

export const atEnd = (el: { scrollHeight: number; clientHeight: number; scrollTop: number }): boolean =>
  el.scrollHeight - el.clientHeight - el.scrollTop <= 8;

export const clampLevel = (value: number): number => (value > 0 ? Math.min(value, 1) : 0);

/** Fires once when the pointer has stayed within 3 px for half a second with no button down: resting, not passing by. */
export function createRest(fire: () => void, setTimer: (fn: () => void, ms: number) => number, clearTimer: (id: number) => void, ms = 500) {
  let at: { x: number; y: number } | null = null;
  let timer: number | null = null;
  const stop = () => { if (timer !== null) clearTimer(timer); timer = null; };
  return {
    move(x: number, y: number, buttons: number): void {
      if (buttons) { stop(); at = null; return; }
      if (at && Math.hypot(x - at.x, y - at.y) < 3) return;
      at = { x, y };
      stop();
      timer = setTimer(() => { timer = null; fire(); }, ms);
    },
    leave(): void { stop(); at = null; },
  };
}
