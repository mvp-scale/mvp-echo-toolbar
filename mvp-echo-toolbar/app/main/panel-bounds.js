/**
 * Where the live line is and how big. Pure: rectangles in, rectangles out (DIP).
 *
 * The record is `{ax, ay, x, y, w, lines, column, size}`. The line is as tall as its text: `lines` lines of text `size` px high;
 * there is no other height. `column` = `{w, h}` while it stands at a side of the screen as a text column, else null; `w` and
 * `lines` are then what it goes back to. `ax` / `ay` say what it sticks to, so it follows that spot to another screen or
 * scaling; `x` / `y` are always kept, because they also say which screen.
 *   ax: 'start' | 'end' (flush) | 'clock' (clear of notifications) | 'keep' (left of the window buttons) | 'side' (16 px in) | null
 *   ay: 'start' | 'end' (flush, on the taskbar's top line) | 'bar' (in the taskbar) | null
 *
 * A place to be is a "spot": `{area, bar, lift, limit}`: the work area; the taskbar's own strip, or null when the panel may not
 * go there; how far to stay off the bottom edge (an auto-hiding taskbar must be able to slide out); and the x where the
 * tray icons start, or null.
 */
const SLIM = 32;
const MIN_W = 200;
const MAX_LINES = 6;
const LINE_PAD = 4;
const COLUMN = Object.freeze({ w: 280, minW: 200, maxW: 480, minH: 200 });
const GROWN_W = 420;
const PULL = 14; // a drop this close to an edge lands on it
const CLOCK = 384; // notifications and Quick Settings are 360 wide, 12 in
const KEEP = 150; // minimise, maximise, close: 3 x 46, plus 12
const UNDER_TITLE = 48;
const SCROLLBAR = 16;
const BAR_PAD = 4;
const MOVE_PX = 4; // below this a press is a click, not a drag
const LINE_HEIGHT = Object.freeze({ 12: 16, 14: 20, 16: 22, 18: 24, 22: 30, 28: 36 });
const SIZES = Object.freeze(Object.keys(LINE_HEIGHT).map(Number));
const BASE_SIZE = 14;
const HOME_W = 420;

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e6 ? Math.round(v) : null);

const home = () => ({ ax: 'clock', ay: 'end', x: null, y: null, w: HOME_W, lines: 1, column: null, size: BASE_SIZE });

const heightOf = (lines, size) => Math.max(SLIM, lines * LINE_HEIGHT[size] + LINE_PAD);
/** The lines that come nearest to a height. */
const linesFor = (h, size) => {
  let best = 1;
  for (let n = 2; n <= MAX_LINES; n++) if (Math.abs(heightOf(n, size) - h) < Math.abs(heightOf(best, size) - h)) best = n;
  return best;
};

/** Anything read from disk -> a usable record. An older one keeps its place and width where it has them, as one line. */
function sanitize(r) {
  const d = home();
  if (!r || typeof r !== 'object' || Array.isArray(r)) return d;
  const size = SIZES.includes(r.size) ? r.size : BASE_SIZE;
  const w = num(r.w);
  if (w === null || w < MIN_W) return { ...d, size };
  const c = r.column && { w: num(r.column.w), h: num(r.column.h) };
  const out = {
    ax: ['start', 'end', 'clock', 'keep', 'side'].includes(r.ax) ? r.ax : null,
    ay: ['start', 'end', 'bar'].includes(r.ay) ? r.ay : null,
    x: num(r.x), y: num(r.y), w,
    lines: Number.isInteger(r.lines) ? clamp(r.lines, 1, MAX_LINES) : 1,
    column: c && c.w >= COLUMN.minW && c.h >= COLUMN.minH ? c : null, size,
  };
  if (!out.ax && out.x === null) out.ax = d.ax;
  if (!out.ay && out.y === null) out.ay = d.ay;
  return out;
}

/**
 * The strip a horizontal taskbar takes from a screen: `{x, y, width, height, edge}`, or null (at a side, hidden, or too thin
 * for the bar). Another program's reserved strip at the same edge looks the same from here.
 */
function taskbarStrip({ bounds, workArea } = {}) {
  if (!bounds || !workArea) return null;
  const below = bounds.y + bounds.height - (workArea.y + workArea.height);
  const above = workArea.y - bounds.y;
  if (below >= 28) return { x: bounds.x, y: workArea.y + workArea.height, width: bounds.width, height: below, edge: 'bottom' };
  if (above >= 28) return { x: bounds.x, y: bounds.y, width: bounds.width, height: above, edge: 'top' };
  return null;
}

/** The size a record has here. In the taskbar: as many of its lines as fit. */
function dims(r, { area, bar = null }, inTaskbar = r.ay === 'bar') {
  if (r.column) return { w: clamp(r.column.w, COLUMN.minW, Math.min(COLUMN.maxW, area.width)), h: clamp(r.column.h, SLIM, area.height), lines: 0 };
  const w = clamp(r.w, MIN_W, area.width);
  let lines = r.lines;
  const room = inTaskbar && bar ? bar.height - 2 : area.height;
  while (lines > 1 && heightOf(lines, r.size) > room) lines--;
  return { w, h: Math.min(heightOf(lines, r.size), room), lines };
}

/** x and y in the taskbar: centred in its height. */
function inBar(x, w, h, bar, limit) {
  const right = Math.min(bar.x + bar.width, limit ?? Infinity) - BAR_PAD;
  return { x: Math.round(clamp(x, bar.x + BAR_PAD, right - w)), y: bar.y + Math.round((bar.height - h) / 2) };
}

/** The window for a record: `{x, y, width, height}`, always on the screen. */
function place(r, spot) {
  const { area, bar = null, lift = 0, limit = null } = spot;
  const barred = r.ay === 'bar' && !!bar && !r.column;
  const { w, h } = dims(r, spot, barred);
  if (barred) return { ...inBar(r.x ?? area.x + area.width - CLOCK - w, w, h, bar, limit), width: w, height: h };
  const right = area.x + area.width - w;
  const bottom = area.y + area.height - h - lift;
  const ax = r.ax || (r.x === null ? 'clock' : null);
  const ay = r.ay === 'bar' ? 'end' : r.ay || (r.y === null ? 'end' : null);
  let x = ax === 'start' ? area.x : ax === 'end' ? right : ax === 'clock' ? right - CLOCK : ax === 'keep' ? right - KEEP : ax === 'side' ? right - SCROLLBAR : r.x;
  let y = ay === 'start' ? area.y : ay === 'end' ? bottom : r.y;
  x = Math.round(clamp(x, area.x, right));
  y = Math.round(clamp(y, area.y, bottom));
  if (y < area.y + 40 && x > right - KEEP) { // the window buttons of a maximised app stay free
    if (h <= SLIM) x = Math.max(area.x, right - KEEP); else y = Math.min(area.y + UNDER_TITLE, bottom);
  }
  return { x, y, width: w, height: h };
}

/** The record when `record`, as big as it is, is let go with its corner at `x`, `y`. */
function settle(record, x, y, spot) {
  const { area, bar = null } = spot;
  const big = dims(record, spot, false);
  if (bar && !record.column) {
    const over = bar.edge === 'bottom' ? y + big.h - bar.y : bar.y + bar.height - y;
    if (over > SLIM / 2) { // at least half of a line is on the taskbar
      const small = dims(record, spot, true);
      return { ...record, ax: null, ay: 'bar', ...inBar(x, small.w, small.h, bar, spot.limit) };
    }
  }
  const right = area.x + area.width - big.w;
  const bottom = area.y + area.height - big.h - (spot.lift || 0);
  const cx = clamp(Math.round(x), area.x, right);
  const cy = clamp(Math.round(y), area.y, bottom);
  let ay = cy - area.y < PULL ? 'start' : bottom - cy < PULL ? 'end' : null;
  let ax = cx - area.x < PULL ? 'start' : right - cx < PULL ? 'end' : ay === 'end' && Math.abs(right - CLOCK - cx) < PULL ? 'clock' : null;
  if (record.column && right - cx < SCROLLBAR + PULL) ax = 'side';
  if (ay === 'start' && cx > right - KEEP) { if (big.h <= SLIM) ax = 'keep'; else ay = null; }
  const next = { ...record, ax, ay, x: cx, y: cy };
  const p = place(next, spot);
  return { ...next, x: p.x, y: p.y };
}

/**
 * One step of a move. `start` = the window at the press, `p` = the pointer, `dx, dy` = how far it went.
 * -> `{rect, land}`: the rectangle to show now, and the record it would become if let go.
 */
function drag(record, start, p, dx, dy, spot) {
  const { area, bar } = spot;
  const top = bar && bar.edge === 'top' ? bar.y : area.y;
  const bottom = bar && bar.edge === 'bottom' ? bar.y + bar.height : area.y + area.height;
  const rect = {
    x: Math.round(clamp(start.x + dx, area.x, area.x + area.width - start.width)),
    y: Math.round(clamp(start.y + dy, top, bottom - start.height)),
    width: start.width, height: start.height,
  };
  const atSide = p.x <= area.x + 4 || p.x >= area.x + area.width - 4;
  const fy = (p.y - area.y) / area.height;
  if (!record.column && atSide && fy > 0.22 && fy < 0.78) { // against a side of the screen: a text column
    const h = Math.round(area.height * 0.6);
    const y = clamp(p.y - h / 2, area.y + UNDER_TITLE, area.y + area.height - h);
    return { rect, land: settle({ ...record, column: { w: COLUMN.w, h } }, p.x <= area.x + 4 ? area.x : area.x + area.width, y, spot) };
  }
  if (record.column && !atSide) return { rect, land: settle({ ...record, column: null }, p.x - record.w / 2, p.y - 16, spot) }; // pulled off it
  // A line widened by a resting pointer lands in its own size, with its right end, where Stop is, in place.
  const own = dims(record, spot, false).w;
  return { rect, land: settle(record, rect.x + rect.width - own, rect.y, spot) };
}

/** One step of a resize. `edge`: 'l' | 'r' | 't' | 'b'. -> the record it would become. */
function resize(record, start, edge, dx, dy, spot) {
  const { area, bar } = spot;
  const right = start.x + start.width;
  const bottom = start.y + start.height;
  const lo = record.column ? COLUMN.minW : MIN_W;
  const hi = record.column ? COLUMN.maxW : area.width;
  let { x, y, width, height } = start;
  if (edge === 'l') { width = clamp(start.width - dx, lo, Math.min(hi, right - area.x)); x = right - width; }
  if (edge === 'r') width = clamp(start.width + dx, lo, Math.min(hi, area.x + area.width - start.x));
  if (edge === 't') height = start.height - dy;
  if (edge === 'b') height = start.height + dy;
  if (record.column) {
    height = clamp(height, COLUMN.minH, area.height);
    if (edge === 't') y = bottom - height;
    return settle({ ...record, column: { w: width, h: height } }, x, y, spot);
  }
  const vertical = edge === 't' || edge === 'b';
  const next = { ...record, w: width, lines: vertical ? linesFor(height, record.size) : record.lines };
  if (record.ay === 'bar' && bar) return { ...next, lines: vertical ? dims(next, spot, true).lines : next.lines, ...inBar(x, width, SLIM, bar, spot.limit), y: start.y };
  if (edge === 't') y = bottom - dims(next, spot, false).h;
  return settle(next, x, y, spot);
}

/** Another text size: the line grows away from the edge it is on. */
function setSize(record, size, spot) {
  const from = place(record, spot);
  const next = { ...record, size };
  if (record.column || record.ay || dirOf(from, spot) === 'down') return next;
  return { ...next, y: from.y + from.height - dims(next, spot, false).h };
}

/** While a pointer rests on a narrow line: wider to the left, so Stop stays put. Never in the taskbar, where it would cover icons. */
function grown(record, spot) {
  const r = place(record, spot);
  if (record.column || (record.ay === 'bar' && spot.bar) || r.width >= GROWN_W) return null;
  const width = Math.min(GROWN_W, spot.area.width);
  const x = r.x + r.width - width;
  return x < spot.area.x ? null : { ...r, width, x };
}

const dirOf = (rect, { area }) => (rect.y + rect.height / 2 > area.y + area.height / 2 ? 'up' : 'down');

/** What the page needs to draw the form it is in. */
function look(record, rect, spot) {
  const { area, bar } = spot;
  const bin = record.ay === 'bar' && !!bar && !record.column;
  const t = !bin && rect.y <= area.y;
  const b = !bin && rect.y + rect.height >= area.y + area.height;
  const l = rect.x <= area.x;
  const r = rect.x + rect.width >= area.x + area.width;
  // In the taskbar there is one free edge to pull for a second line; elsewhere every edge that is not joined to something.
  const edges = (l ? '' : 'l') + (r ? '' : 'r') + (bin ? 't' : (t ? '' : 't') + (b ? '' : 'b'));
  return {
    kind: record.column ? 'column' : 'line', edges, inBar: bin, docked: !bin && (t || b || l || r),
    lines: record.column ? 0 : dims(record, spot, bin).lines,
  };
}

/** The point that says which screen a record belongs to, or null (never moved: the main screen). */
const screenPoint = (r) => (r.x === null || r.y === null ? null : { x: r.x + Math.round((r.column ? r.column.w : r.w) / 2), y: r.y + (r.column ? Math.round(r.column.h / 2) : SLIM / 2) });

const moved = (dx, dy) => Math.hypot(dx, dy) >= MOVE_PX;

/** One text size up (+1) or down (-1); the ends stay put. */
const stepSize = (size, by) => SIZES[clamp(SIZES.indexOf(size) + by, 0, SIZES.length - 1)];

module.exports = {
  home, sanitize, taskbarStrip, place, settle, drag, resize, setSize, grown, look, heightOf, screenPoint, moved, stepSize,
  SLIM, MIN_W, GROWN_W, SIZES, BASE_SIZE, LINE_HEIGHT,
};
