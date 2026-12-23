/** What to call the window in front, and whether live typing may be sent there. Pure. */
const NAMES = Object.freeze({
  'notepad.exe': 'Notepad', 'notepad++.exe': 'Notepad++', 'chrome.exe': 'Chrome', 'msedge.exe': 'Edge', 'firefox.exe': 'Firefox',
  'brave.exe': 'Brave', 'opera.exe': 'Opera', 'winword.exe': 'Word', 'excel.exe': 'Excel', 'powerpnt.exe': 'PowerPoint',
  'onenote.exe': 'OneNote', 'outlook.exe': 'Outlook', 'olk.exe': 'Outlook', 'ms-teams.exe': 'Teams', 'teams.exe': 'Teams',
  'slack.exe': 'Slack', 'discord.exe': 'Discord', 'code.exe': 'VS Code', 'cursor.exe': 'Cursor', 'devenv.exe': 'Visual Studio',
  'windowsterminal.exe': 'Terminal', 'cmd.exe': 'Command Prompt', 'conhost.exe': 'Command Prompt', 'powershell.exe': 'PowerShell',
  'pwsh.exe': 'PowerShell', 'explorer.exe': 'File Explorer', 'claude.exe': 'Claude', 'chatgpt.exe': 'ChatGPT',
  'whatsapp.exe': 'WhatsApp', 'whatsapp.root.exe': 'WhatsApp', 'obsidian.exe': 'Obsidian', 'notion.exe': 'Notion',
  'searchhost.exe': 'Search',
  // Hosts of store apps: the process says nothing about the app.
  'applicationframehost.exe': 'this app',
});

/** The desktop, the taskbar and the task switcher: in front for a moment on the way to a real window. */
const SHELL_CLASSES = new Set([
  'progman', 'workerw', 'shell_traywnd', 'shell_secondarytraywnd', 'notifyiconoverflowwindow',
  'xamlexplorerhostislandwindow', 'toplevelwindowforoverflowxamlisland',
  'multitaskingviewframe', 'foregroundstaging', 'taskswitcherwnd',
]);

const MAX_NAME = 40;

/** @param {{processName?: string}|null} fg the injector's foreground() */
function appName(fg) {
  const exe = fg && typeof fg.processName === 'string' ? fg.processName.toLowerCase() : '';
  if (!exe) return 'another window';
  if (NAMES[exe]) return NAMES[exe];
  const base = exe.replace(/\.exe$/, '').slice(0, MAX_NAME);
  return base ? base[0].toUpperCase() + base.slice(1) : 'another window';
}

const isShell = (fg) => !!fg && typeof fg.className === 'string' && SHELL_CLASSES.has(fg.className.toLowerCase());

/** Known or likely to run as administrator: Windows drops what we type there. */
const isElevated = (fg) => !!fg && (fg.elevated === true || fg.probablyElevated === true);

module.exports = { appName, isShell, isElevated };
