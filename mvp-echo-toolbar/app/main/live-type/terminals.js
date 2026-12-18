/**
 * Which windows are terminals or command lines. Typed text there cannot be corrected, so live typing releases
 * whole sentences. Data, not code: add a class or process name here.
 */
const TERMINALS = Object.freeze({
  classes: Object.freeze([
    'CASCADIA_HOSTING_WINDOW_CLASS', 'ConsoleWindowClass', 'VirtualConsoleClass', 'mintty', 'PuTTY',
    'org.wezfurlong.wezterm',
  ]),
  processes: Object.freeze([
    'windowsterminal.exe', 'conhost.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'mintty.exe', 'putty.exe',
    'wezterm-gui.exe', 'alacritty.exe', 'conemu64.exe', 'conemu.exe',
  ]),
});

const lower = (list) => new Set(list.map((v) => v.toLowerCase()));
const CLASSES = lower(TERMINALS.classes);
const PROCESSES = lower(TERMINALS.processes);
const has = (set, value) => typeof value === 'string' && set.has(value.toLowerCase());

/** @param {{className?: string, focusClassName?: string, processName?: string}|null} fg the injector's foreground() */
function isTerminal(fg) {
  return !!fg && (has(CLASSES, fg.className) || has(CLASSES, fg.focusClassName) || has(PROCESSES, fg.processName));
}

/** The live emitter preset for the window the words will be typed into. */
const emitFor = (fg) => (isTerminal(fg) ? 'sentence' : 'balanced');

module.exports = { TERMINALS, isTerminal, emitFor };
