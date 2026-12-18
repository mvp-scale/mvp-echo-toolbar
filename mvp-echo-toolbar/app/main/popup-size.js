/** The popup's size: fixed width, as tall as its content, capped to the screen's work area. Pure. */
const POPUP_WIDTH = 380;
const POPUP_MIN_HEIGHT = 300;

/** @returns {{width: number, height: number} | null} null for a height that is not a usable number. */
function fitPopup(height, workAreaHeight) {
  if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return null;
  const wanted = Math.max(POPUP_MIN_HEIGHT, Math.ceil(height));
  const cap = Number.isFinite(workAreaHeight) && workAreaHeight > 0 ? Math.floor(workAreaHeight) : wanted;
  return { width: POPUP_WIDTH, height: Math.min(wanted, cap) };
}

const popupWorkAreaHeight = (display) => (display && display.workArea ? display.workArea.height : null);

module.exports = { fitPopup, popupWorkAreaHeight, POPUP_WIDTH, POPUP_MIN_HEIGHT };
