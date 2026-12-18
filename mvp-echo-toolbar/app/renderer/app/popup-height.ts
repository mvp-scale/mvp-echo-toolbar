/**
 * How tall the popup wants to be. The renderer says it (`popup:set-height`); main
 * caps it to the screen's work area, and the card scrolls inside what it gets.
 */
export const POPUP_MIN_HEIGHT = 300;

export interface PopupMeasure {
  /** The whole popup, the scroll area, and the content inside the scroll area (px). */
  rootHeight: number;
  bodyHeight: number;
  contentHeight: number;
}

/** null: nothing to size to (a view that fills the popup): the minimum. */
export function popupHeight(m: PopupMeasure | null): number {
  if (!m) return POPUP_MIN_HEIGHT;
  return Math.max(POPUP_MIN_HEIGHT, Math.ceil(m.rootHeight - m.bodyHeight + m.contentHeight));
}
