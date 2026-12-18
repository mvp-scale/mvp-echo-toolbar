/**
 * Error notices: one port for everything the user must be told.
 *
 * The state goes to the tray first, because Windows can suppress a toast without
 * a word (no Start Menu shortcut, notifications off, focus assist). Then a toast
 * is tried; if there is none, or it reports `failed`, the tray shows a balloon.
 * Events per Electron's Notification docs ('failed': Windows and macOS).
 * Never throws and only carries the app's own messages, never dictated text.
 *
 * @param {object} d
 * @param {() => any} d.getNotification  Electron's Notification class
 * @param {(body: string) => void} d.showState
 * @param {(b: {title: string, content: string}) => void} d.balloon
 * @param {(line: string) => void} d.log
 */
const KEPT = 5;

function createNotices({ getNotification, showState, balloon, log }) {
  /** A collected Notification emits nothing, so the latest few are held. */
  const held = [];
  const safely = (what, fn) => { try { fn(); } catch (e) { log(`Notice: ${what} failed: ${e && e.message}`); } };

  function notify(title, body) {
    safely('tray state', () => showState(body));
    let fellBack = false;
    const fallBack = (why) => {
      if (fellBack) return;
      fellBack = true;
      log(`Notification failed (${why}); using a tray balloon`);
      safely('balloon', () => balloon({ title, content: body }));
    };
    try {
      const Notification = getNotification();
      if (!Notification || !Notification.isSupported()) { fallBack('not supported'); return; }
      const toast = new Notification({ title, body });
      if (typeof toast.on === 'function') toast.on('failed', (_event, error) => fallBack(error));
      held.push(toast);
      if (held.length > KEPT) held.shift();
      toast.show();
    } catch (e) { fallBack(e && e.message); }
  }

  return { notify };
}

module.exports = { createNotices };
