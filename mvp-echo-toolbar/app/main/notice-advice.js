/**
 * The popup says what the tray says about a problem, plus what to do where the
 * message does not already say it. The tray text (127 characters on Windows) is
 * left alone. test/notices-popup.test.mjs fails on a notice with no action.
 */
const ADVICE = [
  [/^Microphone was muted/, 'Unmute it, then press the hotkey again.'],
  [/^Microphone disconnected/, 'Reconnect it, then press the hotkey again.'],
  [/^No microphone found/, 'Plug one in, then press the hotkey again.'],
  [/^Microphone is busy/, 'Close the app that is using it, then try again.'],
  [/^Could not start the microphone/, 'Press the hotkey to try again.'],
  [/Recording kept: right-click to retry$/, 'Right-click the tray icon and choose "Retry last recording".'],
  [/^Cannot retry: GPU unavailable/, 'Choose CPU in Settings.'],
  [/^Live stopped:/, 'Press the live hotkey to try again.'],
  [/^(Live not available|GPU model not switched):/, 'Choose another model in Settings.'],
  [/^Live: part of the speech/, 'Say the missing part again.'],
  [/^Live typing stopped:/, 'Press the live hotkey to start again.'],
  [/^The recording was lost/, 'Press the hotkey to record again.'],
];

/** @returns {string|null} */
function popupNotice(message) {
  if (!message) return null;
  const hit = ADVICE.find(([pattern]) => pattern.test(message));
  if (!hit) return message;
  return `${message}${/[.!?]$/.test(message) ? ' ' : '. '}${hit[1]}`;
}

module.exports = { popupNotice };
