/** Platform factory for live typing. Windows is real; Linux and macOS throw a clear error from every method. */
const METHODS = ['sendUnicode', 'sendBackspace', 'sendCtrlV', 'sendKeyUp', 'keysDown', 'foreground', 'clipboardSequence'];

function unsupportedPlatform(name) {
  const fail = () => { throw new Error(`live typing is not supported on ${name} yet`); };
  const p = { name };
  for (const m of METHODS) p[m] = fail;
  return p;
}

function createPlatform({ platform = process.platform, loadKoffi, log } = {}) {
  if (platform === 'win32') {
    const { createWin32Platform } = require('./platform-win32');
    return createWin32Platform({ loadKoffi: loadKoffi || (() => require('koffi')), log });
  }
  return unsupportedPlatform(platform);
}

module.exports = { createPlatform, unsupportedPlatform, METHODS };
