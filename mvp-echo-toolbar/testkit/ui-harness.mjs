/**
 * Renders REAL .tsx components under Node, with no DOM and no new dependency.
 *
 * JSX is compiled to React.createElement (the real one). `react`'s hooks are
 * replaced by a small renderer that keeps state per component instance, re-runs
 * effects when their deps change and runs cleanups on unmount. Host elements
 * become plain {tag, props, children} objects that a test can read and click.
 *
 * Set the window up with fakeWindow() BEFORE importing a component: some read
 * it as the module loads.
 */
import { register, createRequire } from 'node:module';

const React = createRequire(import.meta.url)('react');
globalThis.React = React;

const HOOK_NAMES = ['useState', 'useEffect', 'useCallback', 'useRef'];
const FACADE = HOOK_NAMES.map((n) => `export const ${n} = (...a) => globalThis.__ui.${n}(...a);`).join('')
  + 'export default globalThis.React;';
const HOOKS = `export async function resolve(s, c, next) {
  if (s === 'react') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(FACADE)}), shortCircuit: true };
  return next(s, c);
}`;
register(`data:text/javascript,${encodeURIComponent(HOOKS)}`);

export const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/**
 * @param ipc  channel -> handler for window.electron.ipcRenderer.invoke.
 * @param api  window.electronAPI.
 */
export function fakeWindow({ ipc = {}, api = {} } = {}) {
  const listeners = new Map();
  const on = (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]);
  const off = (name, fn) => listeners.set(name, (listeners.get(name) ?? []).filter((f) => f !== fn));
  const calls = [];
  const window = {
    electronAPI: api,
    electron: {
      ipcRenderer: {
        invoke: async (channel, ...args) => {
          calls.push([channel, ...args]);
          return ipc[channel]?.(...args);
        },
        on: (c, fn) => on(`ipc:${c}`, fn),
        removeListener: (c, fn) => off(`ipc:${c}`, fn),
      },
    },
    addEventListener: on,
    removeEventListener: off,
  };
  globalThis.window = window;
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'test electron' }, configurable: true });
  return {
    window,
    ipc,
    calls,
    /** Arguments of every invoke on one channel. */
    asked: (channel) => calls.filter(([c]) => c === channel).map(([, ...a]) => a),
    listeners: (name) => listeners.get(name) ?? [],
    emit: (name, ...args) => { for (const fn of listeners.get(name) ?? []) fn(...args); },
  };
}

const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

export function mount(Component, initialProps = {}) {
  const instances = new Map();
  const typeIds = new Map();
  let props = initialProps;
  let root = null;
  let current = null;
  let dirty = false;
  let scheduled = false;
  let alive = true;
  let pending = [];

  const schedule = () => {
    dirty = true;
    if (scheduled || !alive) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; flush(); });
  };

  const slot = (create) => {
    const i = current.next++;
    if (i === current.hooks.length) current.hooks.push(create());
    return current.hooks[i];
  };

  globalThis.__ui = {
    useState(initial) {
      const s = slot(() => {
        const state = { value: typeof initial === 'function' ? initial() : initial };
        state.set = (v) => {
          const value = typeof v === 'function' ? v(state.value) : v;
          if (Object.is(value, state.value)) return;
          state.value = value;
          schedule();
        };
        return state;
      });
      return [s.value, s.set];
    },
    useRef: (initial) => slot(() => ({ current: initial })),
    useCallback(fn, deps) {
      const s = slot(() => ({ fn, deps }));
      if (!sameDeps(s.deps, deps)) Object.assign(s, { fn, deps });
      return s.fn;
    },
    useEffect(fn, deps) {
      const s = slot(() => ({ effect: true, ran: false, deps: undefined, cleanup: undefined }));
      if (s.ran && sameDeps(s.deps, deps)) return;
      s.ran = true;
      s.deps = deps;
      pending.push(() => {
        s.cleanup?.();
        const out = fn();
        s.cleanup = typeof out === 'function' ? out : undefined;
      });
    },
  };

  const typeId = (type) => {
    if (!typeIds.has(type)) typeIds.set(type, `${type.name}~${typeIds.size}`);
    return typeIds.get(type);
  };

  const build = (el, path, seen) => {
    if (el === null || el === undefined || typeof el === 'boolean') return null;
    if (typeof el === 'string' || typeof el === 'number') return String(el);
    if (Array.isArray(el)) return el.map((child, i) => build(child, `${path}.${child?.key ?? i}`, seen));
    if (el.type === React.Fragment) return build(el.props.children, `${path}.f`, seen);
    if (typeof el.type === 'function') {
      const id = `${path}/${typeId(el.type)}${el.key === null ? '' : `#${el.key}`}`;
      if (!instances.has(id)) instances.set(id, { hooks: [], next: 0 });
      seen.add(id);
      const instance = instances.get(id);
      instance.next = 0;
      current = instance;
      return build(el.type(el.props), id, seen);
    }
    return { tag: el.type, props: el.props, children: build(el.props.children, `${path}/${el.type}`, seen) };
  };

  const runCleanups = (instance) => {
    for (const h of instance.hooks) if (h.effect) h.cleanup?.();
  };

  function flush() {
    for (let pass = 0; dirty && alive; pass++) {
      if (pass > 50) throw new Error('render did not settle');
      dirty = false;
      const seen = new Set();
      root = build(React.createElement(Component, props), 'root', seen);
      for (const [id, instance] of instances) {
        if (!seen.has(id)) { runCleanups(instance); instances.delete(id); }
      }
      const effects = pending;
      pending = [];
      for (const run of effects) run();
    }
  }

  const all = (match, node = root, out = []) => {
    if (Array.isArray(node)) for (const child of node) all(match, child, out);
    else if (node && typeof node === 'object') {
      if (match(node)) out.push(node);
      all(match, node.children, out);
    }
    return out;
  };
  const text = (node = root) => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map((n) => text(n)).join('');
    return node ? text(node.children) : '';
  };
  const one = (match, what) => {
    const found = all(match);
    if (found.length !== 1) throw new Error(`expected one ${what}, found ${found.length} in: ${text()}`);
    return found[0];
  };

  dirty = true;
  flush();

  return {
    all,
    text,
    one,
    /** The one button whose text includes `label`. */
    button: (label) => one((n) => n.tag === 'button' && text(n).includes(label), `button "${label}"`),
    input: (match) => one((n) => n.tag === 'input' && match(n.props), 'input'),
    async click(node) { await node.props.onClick?.({}); await settle(); },
    async type(node, value) { node.props.onChange({ target: { value } }); await settle(); },
    async update(next) { props = next; schedule(); await settle(); },
    settle,
    unmount() {
      alive = false;
      for (const instance of instances.values()) runCleanups(instance);
      instances.clear();
    },
  };
}
