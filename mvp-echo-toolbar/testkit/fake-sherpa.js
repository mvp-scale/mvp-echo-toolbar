/**
 * Fake sherpa-onnx-offline: the edge for the CPU engine.
 *
 * It copies the one behaviour that sank Fluid Pro on the maintainer's machine
 * (switching-plan R1, reproduced against the real v1.12.23 binary by work item 1):
 * ONNX Runtime resolves the graph's relative `.data` sidecar against the
 * process's CURRENT WORKING DIRECTORY. So for every `--encoder/--decoder/--joiner`
 * file that has a registry `sidecarOf` sibling, the sidecar must exist at
 * `path.join(cwd, basename)`, where `cwd` is whatever the caller passed to spawn.
 * When it does not, the process aborts exactly like the log:
 *   stderr  `... cannot get file size: No such file or directory [<name>]`
 *   exit    0xC0000409
 * It also checks every model flag path exists at its registry size, that the
 * transducer flag set carries `--model-type=nemo_transducer`, and that the audio
 * is a RIFF file. Success prints a result line whose text starts with SENTINEL.
 *
 * SEAM (today's code has no `spawnImpl` on the adapter): `installSpawnPatch()`
 * replaces `child_process.spawn` BEFORE sherpa-process.js is first required, so
 * the `const { spawn } = require('child_process')` there captures the wrapper.
 * The wrapper answers only for the fake binary path and delegates everything else
 * (ffmpeg, ...) to the real spawn. Once the adapter threads a `spawnImpl` through,
 * pass `fake.spawn` there instead; the behaviour is identical.
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

/** Never appears in a log line or a broadcast (assertion A9). */
const SENTINEL = 'zq-sentinel-zebra';
const STACK_BUFFER_OVERRUN = 0xC0000409;
const ACCESS_VIOLATION = 0xC0000005;

function flagsOf(args) {
  const flags = new Map();
  for (const a of args) {
    const m = /^--([^=]+)=(.*)$/.exec(a);
    if (m) flags.set(m[1], m[2]);
  }
  return flags;
}

/**
 * @param {object} o
 * @param {object} o.registry  scaled registry (createRegistry)
 * @param {string} o.root      models root the installer writes under
 * @param {string} o.binaryPath path of the (empty) file the manager resolves as the binary
 */
function createFakeSherpa({ registry, root, binaryPath }) {
  /** absolute model-file path -> {bytes, sidecars:[{name, bytes}]} for every downloadable CPU row. */
  const known = new Map();
  for (const row of registry.forEngine('local')) {
    if (row.bundled) continue;
    const variant = row.defaultVariant || Object.keys(row.variants || {})[0];
    const files = (row.variants && row.variants[variant] && row.variants[variant].files) || [];
    for (const f of files) {
      if (!f.arg) continue;
      const rel = registry.storePath(row.id, variant, f.name);
      known.set(path.join(root, rel), {
        bytes: f.bytes,
        sidecars: files.filter((s) => s.sidecarOf === f.name).map((s) => ({ name: s.name, bytes: s.bytes })),
      });
    }
  }

  const fake = {
    binaryPath,
    /** Every spawn: {args, cwd}. */
    calls: [],
    /** null | {kind: 'crash'|'timeout'|'garbage', match?: (args) => boolean} */
    fault: null,
    setFault(kind, match = null) { fake.fault = kind ? { kind, match } : null; },
    reset() { fake.calls.length = 0; },

    /** spawn(cmd, args, opts) -> a ChildProcess look-alike. */
    spawn(_cmd, args, opts = {}) {
      const cwd = opts.cwd || process.cwd();
      fake.calls.push({ args: [...args], cwd });
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.pid = 40000 + fake.calls.length;
      let finished = false;
      const finish = (code, signal = null, stderrText = '', stdoutText = '') => {
        if (finished) return;
        finished = true;
        if (stderrText) child.stderr.write(stderrText);
        if (stdoutText) child.stdout.write(stdoutText);
        child.stdout.end();
        child.stderr.end();
        setImmediate(() => { child.emit('exit', code, signal); child.emit('close', code, signal); });
      };
      child.kill = () => { finish(null, 'SIGTERM'); return true; };

      // A null result is a process that never ends on its own (a hang): only kill() finishes it.
      setImmediate(() => { const r = fake.run(args, cwd); if (r) finish(...r); });
      return child;
    },

    /** The behaviour: [code, signal, stderr, stdout], or null for a hang. */
    run(args, cwd) {
      const flags = flagsOf(args);
      const matched = !fake.fault || !fake.fault.match || fake.fault.match(args);
      if (fake.fault && matched) {
        if (fake.fault.kind === 'crash') return [ACCESS_VIOLATION, null, 'Creating recognizer ...\nfake sherpa: injected crash\n'];
        if (fake.fault.kind === 'garbage') return [0, null, 'no result line here\n'];
        if (fake.fault.kind === 'timeout') return null;
      }

      const audio = args[args.length - 1];
      let header = '';
      try { header = fs.readFileSync(audio).subarray(0, 4).toString('latin1'); } catch (_e) { /* missing */ }
      if (header !== 'RIFF') return [1, null, `Expected chunk_id RIFF. Given: ${JSON.stringify(header)}\n`];

      const modelFlags = ['encoder', 'decoder', 'joiner', 'nemo-ctc-model', 'tokens'].filter((k) => flags.has(k));
      if (!modelFlags.length) return [1, null, 'Please provide a model\n'];
      if (flags.has('encoder') && flags.get('model-type') !== 'nemo_transducer') {
        return [1, null, 'Please specify --model-type=nemo_transducer for a NeMo transducer\n'];
      }
      for (const k of modelFlags) {
        const p = flags.get(k);
        let size;
        try { size = fs.statSync(p).size; } catch (_e) { return [1, null, `File does not exist: ${p}\n`]; }
        const want = known.get(p);
        if (want && want.bytes !== size) return [1, null, `Bad model file size for --${k}: ${size}\n`];
      }
      // The R1 rule: external data is found relative to the working directory.
      for (const k of modelFlags) {
        const want = known.get(flags.get(k));
        if (!want) continue;
        for (const sc of want.sidecars) {
          const at = path.join(cwd, path.basename(sc.name));
          let size = -1;
          try { size = fs.statSync(at).size; } catch (_e) { /* not there */ }
          if (size !== sc.bytes) {
            return [STACK_BUFFER_OVERRUN, null,
              `Creating recognizer ...\nfile_size: cannot get file size: No such file or directory [${sc.name}]\n`];
          }
        }
      }
      const text = `${SENTINEL} one two three four`;
      return [0, null, `${JSON.stringify({ lang: '', emotion: '', event: '', text, timestamps: [], tokens: [] })}\n`];
    },
  };
  return fake;
}

let active = null;
let patched = false;

/** Route `child_process.spawn` calls for the active fake's binary to it. Call BEFORE app modules load. */
function installSpawnPatch() {
  if (patched) return;
  patched = true;
  const cp = require('child_process');
  const real = cp.spawn;
  cp.spawn = function patchedSpawn(cmd, args, opts) {
    if (active && cmd === active.binaryPath) return active.spawn(cmd, args, opts);
    return real.apply(this, arguments);
  };
}

function setActiveSherpa(fake) { active = fake; }

module.exports = { createFakeSherpa, installSpawnPatch, setActiveSherpa, SENTINEL, STACK_BUFFER_OVERRUN };
