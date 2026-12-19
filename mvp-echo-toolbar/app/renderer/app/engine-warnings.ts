/**
 * onnxruntime prints its warnings on stderr, so they arrive through console.error.
 * They are harmless: move them to console.warn. (app/main/logger.js applies the same
 * test to what reaches the log.)
 */
const ENGINE_WARNING = /\[W:onnxruntime/;

type Print = (...args: any[]) => void;

export function routeEngineWarnings(error: Print, warn: Print): Print {
  return (...args: any[]) => (ENGINE_WARNING.test(String(args[0])) ? warn : error)(...args);
}
