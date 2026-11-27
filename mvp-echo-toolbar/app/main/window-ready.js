/**
 * Wait for a BrowserWindow's first 'ready-to-show', or for proof it never will.
 *
 * @returns {Promise<{ok: true} | {ok: false, reason: 'closed'|'load-failed'|'renderer-gone'|'timeout'}>}
 */
function waitForWindowReady(win, timeoutMs) {
  return new Promise((resolve) => {
    const listeners = [];
    let timer = null;
    const finish = (result) => {
      clearTimeout(timer);
      for (const [target, event, fn] of listeners) target.removeListener(event, fn);
      resolve(result);
    };
    const listen = (target, event, fn) => {
      listeners.push([target, event, fn]);
      target.on(event, fn);
    };

    listen(win, 'ready-to-show', () => finish({ ok: true }));
    listen(win, 'closed', () => finish({ ok: false, reason: 'closed' }));
    listen(win.webContents, 'did-fail-load', (_e, _code, _desc, _url, isMainFrame) => {
      if (isMainFrame !== false) finish({ ok: false, reason: 'load-failed' });
    });
    listen(win.webContents, 'render-process-gone', () => finish({ ok: false, reason: 'renderer-gone' }));
    timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
  });
}

module.exports = { waitForWindowReady };
