/**
 * The inference worker's console, set up before anything else runs. Its load
 * chatter is detail (DevTools hides "Verbose" unless asked for), and onnxruntime's
 * warnings are warnings.
 */
import { routeEngineWarnings } from '../engine-warnings';

console.log = console.debug.bind(console);
console.error = routeEngineWarnings(console.error.bind(console), console.warn.bind(console));
