/** Preloaded into a test child: gives it the `process.parentPort` of an Electron utility process. */
process.parentPort = {
  on: (event, fn) => process.on(event, (data) => fn({ data })),
  postMessage: (message) => process.send(message),
};
