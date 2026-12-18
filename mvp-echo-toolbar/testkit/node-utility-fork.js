/**
 * Test adapter for the `fork` port of the CPU engine host: stands in for Electron's
 * utilityProcess.fork with a real Node child process, so kill, exit and native crashes
 * are real. Values travel by structured clone, as with utilityProcess.
 */
const path = require('path');
const { fork } = require('child_process');

const SHIM = path.join(__dirname, 'parent-port-shim.js');

/** @returns a child with the parts of UtilityProcess the host uses. */
function nodeUtilityFork(modulePath, args = []) {
  const child = fork(modulePath, args, { serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: ['--require', SHIM] });
  child.postMessage = (message) => { child.send(message, () => {}); };
  return child;
}

module.exports = { nodeUtilityFork };
