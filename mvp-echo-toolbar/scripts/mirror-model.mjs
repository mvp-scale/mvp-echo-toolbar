#!/usr/bin/env node
/**
 * mirror-model: step 1 of the "one-row test" (model-integration-plan §2).
 *
 *   node scripts/mirror-model.mjs <repo>@<rev> --key <storeKey> [options]
 *
 * Reads the file list, sizes and sha256 from the Hugging Face API (LFS metadata),
 * computes sha256 itself for small non-LFS files (HF publishes no hash for them),
 * and prints a registry row skeleton as JSON on stdout. It uploads NOTHING unless
 * `--upload` is given; then it downloads each file, checks it against the published
 * hash, splits files over the GitHub asset limit into `.partN` pieces, and runs
 * `gh release upload` for the release tag.
 *
 * Options
 *   --key <k>            store key + id suffix (required)
 *   --engine <local|webgpu>   id prefix, default local
 *   --loader <name>      registry loader, default TODO (the validator then rejects it until set)
 *   --variant <name>     variant name, default "default"
 *   --model-version <v>  row version and tag suffix, default first 7 of the resolved commit
 *   --tag <tag>          release tag, default models-<key>-<model-version>
 *   --include <a,b,*.x>  only these files (exact names or * globs); default: all but docs/dotfiles
 *   --dry-run            explicit print-only (the default)
 *   --upload             actually upload to the release tag with gh
 *   --workdir <dir>      scratch dir for --upload downloads (default: a fresh temp dir)
 *
 * Network and process access are injected (`deps.fetch`, `deps.run`) so tests use fakes.
 * Node built-ins only. No secrets are read or printed; gh uses its own auth.
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const HF = 'https://huggingface.co';
/** GitHub rejects release assets of 2 GiB and up; stay under with a round number. */
export const DEFAULT_PART_BYTES = 2_000_000_000;

const SPDX = {
  'apache-2.0': 'Apache-2.0',
  mit: 'MIT',
  'cc-by-4.0': 'CC-BY-4.0',
  'cc-by-nc-4.0': 'CC-BY-NC-4.0',
  'cc-by-sa-4.0': 'CC-BY-SA-4.0',
  'bsd-3-clause': 'BSD-3-Clause',
  'bsd-2-clause': 'BSD-2-Clause',
};

/** `owner/name@rev` -> {repo, rev}. rev defaults to main. */
export function parseSpec(spec) {
  if (typeof spec !== 'string') return null;
  const at = spec.lastIndexOf('@');
  const repo = at === -1 ? spec : spec.slice(0, at);
  const rev = at === -1 ? 'main' : spec.slice(at + 1);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !rev) return null;
  return { repo, rev };
}

export function parseArgs(argv) {
  const out = { _: [], flags: {} };
  const valued = new Set(['key', 'engine', 'loader', 'variant', 'model-version', 'tag', 'include', 'workdir']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (valued.has(name)) {
        const v = argv[++i];
        if (v === undefined || v.startsWith('--')) { out.error = `--${name} needs a value`; return out; }
        out.flags[name] = v;
      } else if (['dry-run', 'upload'].includes(name)) out.flags[name] = true;
      else { out.error = `unknown option --${name}`; return out; }
    } else out._.push(a);
  }
  return out;
}

function globToRegExp(g) {
  return new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
}

/** Default selection leaves out dotfiles, markdown and licence text; --include replaces it. */
export function selectFiles(siblings, include) {
  if (include) {
    const res = include.split(',').map((s) => s.trim()).filter(Boolean).map(globToRegExp);
    return siblings.filter((s) => res.some((re) => re.test(s.rfilename)));
  }
  return siblings.filter((s) => {
    const base = basename(s.rfilename);
    return !base.startsWith('.') && !/\.md$/i.test(base) && !/^licen[cs]e/i.test(base);
  });
}

function hashBuffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** Fetch repo metadata at a revision. Returns {sha, license, siblings}. */
export async function fetchRepoInfo({ fetch, repo, rev }) {
  const url = `${HF}/api/models/${repo}/revision/${encodeURIComponent(rev)}?blobs=true`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HF API ${res.status} for ${repo}@${rev}`);
  const j = await res.json();
  if (!Array.isArray(j.siblings)) throw new Error(`HF API returned no file list for ${repo}@${rev}`);
  return { sha: j.sha || null, license: j.cardData?.license || null, siblings: j.siblings };
}

/**
 * Per-file facts: {name, bytes, sha256, source: 'lfs'|'computed'}.
 * LFS files carry the hash in the API; others are downloaded once and hashed here.
 */
export async function describeFiles({ fetch, repo, sha, files }) {
  const out = [];
  for (const f of files) {
    if (f.lfs?.sha256) {
      out.push({ name: f.rfilename, bytes: f.lfs.size ?? f.size, sha256: f.lfs.sha256, source: 'lfs' });
      continue;
    }
    const res = await fetch(`${HF}/${repo}/resolve/${sha}/${f.rfilename}`);
    if (!res.ok) throw new Error(`download ${res.status} for ${f.rfilename}`);
    const buf = Buffer.from(await res.arrayBuffer());
    out.push({ name: f.rfilename, bytes: buf.length, sha256: hashBuffer(buf), source: 'computed' });
  }
  return out;
}

export function partNames(name, bytes, partBytes = DEFAULT_PART_BYTES) {
  if (bytes <= partBytes) return null;
  const n = Math.ceil(bytes / partBytes);
  return Array.from({ length: n }, (_, i) => `${name}.part${i}`);
}

/** The registry row skeleton. Fields a human must fill are the string "TODO". */
export function buildRow({ spec, info, described, opts }) {
  const key = opts.key;
  const engine = opts.engine || 'local';
  const version = opts['model-version'] || (info.sha || spec.rev).slice(0, 7);
  const tag = opts.tag || `models-${key}-${version}`;
  const partBytes = opts.partBytes || DEFAULT_PART_BYTES;
  const spdx = SPDX[String(info.license || '').toLowerCase()] || info.license || 'TODO';
  const variant = opts.variant || 'default';
  return {
    id: `${engine}-${key}`,
    engine,
    loader: opts.loader || 'TODO',
    status: 'experimental',
    statusReason: 'Experimental: not yet tested in this app.',
    label: 'TODO',
    short: 'TODO',
    publisher: spec.repo.split('/')[0],
    languages: ['en'],
    version,
    storeKey: key,
    defaultVariant: variant,
    variants: {
      [variant]: {
        files: described.map((d) => {
          const parts = partNames(d.name, d.bytes, partBytes);
          return { name: d.name, key: 'TODO', bytes: d.bytes, sha256: d.sha256, ...(parts ? { parts } : {}) };
        }),
      },
    },
    loaderOptions: {},
    requires: { backend: engine === 'local' ? 'cpu' : 'webgpu', shaderF16: null, minVramMB: null, ramMB: null, sherpaMin: null },
    licence: {
      spdx,
      attribution: 'TODO',
      url: `${HF}/${spec.repo}`,
      notice: 'TODO',
    },
    upstream: { repo: spec.repo, revision: info.sha || spec.rev },
    mirror: { tag },
    measured: null,
    notes: [],
  };
}

/** Stream a URL to a file, returning {bytes, sha256}. */
export async function downloadTo({ fetch, url, dest }) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download ${res.status} for ${basename(dest)}`);
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = async function* (src) {
    for await (const chunk of src) { hash.update(chunk); bytes += chunk.length; yield chunk; }
  };
  await mkdir(dirname(dest), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), tap, createWriteStream(dest));
  return { bytes, sha256: hash.digest('hex') };
}

/** Split a file into `<file>.partN` pieces of at most partBytes. Returns the piece paths. */
export async function splitFile(path, partBytes) {
  const total = (await stat(path)).size;
  const paths = [];
  for (let i = 0, start = 0; start < total; i++, start += partBytes) {
    const p = `${path}.part${i}`;
    await pipeline(createReadStream(path, { start, end: Math.min(start + partBytes, total) - 1 }), createWriteStream(p));
    paths.push(p);
  }
  return paths;
}

function ghRun(args) {
  return new Promise((resolve) => {
    execFile('gh', args, { maxBuffer: 1 << 24 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

/**
 * Download, verify and upload every described file to the release tag.
 * Never deletes anything on the release; --clobber only replaces a same-named asset.
 */
export async function uploadAll({ fetch, run, repo, sha, described, tag, partBytes, workdir, log }) {
  const dir = workdir || await mkdtemp(join(tmpdir(), 'mirror-model-'));
  try {
    const view = await run(['release', 'view', tag]);
    if (view.code !== 0) {
      const made = await run(['release', 'create', tag, '--title', tag, '--notes', `Model mirror ${repo}@${sha}`]);
      if (made.code !== 0) throw new Error(`gh release create failed: ${String(made.stderr).trim().slice(0, 200)}`);
    }
    for (const d of described) {
      const dest = join(dir, d.name);
      const got = await downloadTo({ fetch, url: `${HF}/${repo}/resolve/${sha}/${d.name}`, dest });
      if (got.sha256 !== d.sha256 || got.bytes !== d.bytes) {
        throw new Error(`${d.name}: downloaded file does not match the published sha256/size; nothing uploaded for it`);
      }
      const assets = d.bytes > partBytes ? await splitFile(dest, partBytes) : [dest];
      const up = await run(['release', 'upload', tag, ...assets, '--clobber']);
      if (up.code !== 0) throw new Error(`gh release upload failed for ${d.name}: ${String(up.stderr).trim().slice(0, 200)}`);
      log(`uploaded ${d.name} (${assets.length} asset${assets.length === 1 ? '' : 's'})`);
    }
  } finally {
    if (!workdir) await rm(dir, { recursive: true, force: true });
  }
}

/**
 * CLI body. Returns {code, row?} and writes via deps.out / deps.err; never throws.
 * deps: {fetch, run, out, err}
 */
export async function main(argv, deps = {}) {
  const fetchFn = deps.fetch || globalThis.fetch;
  const run = deps.run || ghRun;
  const out = deps.out || ((s) => process.stdout.write(s));
  const err = deps.err || ((s) => process.stderr.write(s));
  const args = parseArgs(argv);
  const usage = 'usage: mirror-model <repo>@<rev> --key <storeKey> [--engine local|webgpu] [--loader x] [--include a,b] [--upload]\n';
  if (args.error) { err(`${args.error}\n${usage}`); return { code: 2 }; }
  const spec = parseSpec(args._[0]);
  if (!spec) { err(`need <owner/name>@<rev>\n${usage}`); return { code: 2 }; }
  const key = args.flags.key;
  if (!key || !/^[a-z0-9][a-z0-9.-]*$/.test(key)) { err(`--key is required (lowercase letters, digits, . and -)\n${usage}`); return { code: 2 }; }
  if (args.flags.engine && !['local', 'webgpu'].includes(args.flags.engine)) { err('--engine must be local or webgpu\n'); return { code: 2 }; }
  if (args.flags.upload && args.flags['dry-run']) { err('--upload and --dry-run contradict each other\n'); return { code: 2 }; }

  try {
    const info = await fetchRepoInfo({ fetch: fetchFn, repo: spec.repo, rev: spec.rev });
    if (!info.sha) throw new Error('HF API did not return a commit sha; refusing to pin an unresolved revision');
    const files = selectFiles(info.siblings, args.flags.include);
    if (!files.length) throw new Error('no files selected');
    const described = await describeFiles({ fetch: fetchFn, repo: spec.repo, sha: info.sha, files });
    const opts = { ...args.flags, partBytes: deps.partBytes };
    const row = buildRow({ spec, info, described, opts });
    out(`${JSON.stringify(row, null, 2)}\n`);
    const todo = JSON.stringify(row).match(/"TODO"/g)?.length || 0;
    if (todo) err(`note: ${todo} field(s) marked "TODO" must be filled by hand (loader, label, short name, per-file key/arg, licence attribution + notice).\n`);
    if (args.flags.upload) {
      await uploadAll({
        fetch: fetchFn, run, repo: spec.repo, sha: info.sha, described, tag: row.mirror.tag,
        partBytes: deps.partBytes || DEFAULT_PART_BYTES, workdir: args.flags.workdir, log: (s) => err(`${s}\n`),
      });
    } else {
      err('print-only: nothing uploaded (pass --upload to publish to the release tag).\n');
    }
    return { code: 0, row };
  } catch (e) {
    err(`mirror-model failed: ${e.message}\n`);
    return { code: 1 };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((r) => { process.exitCode = r.code; });
}
