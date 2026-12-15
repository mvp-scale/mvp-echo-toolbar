#!/usr/bin/env node
// Fetch the pinned third-party engine binaries listed in engines.lock.json from
// their official public URLs, verify size + sha256, and write only the mapped
// files. Idempotent (skips when every destination already matches), never runs
// a downloaded binary, never uploads anything.
//
//   node scripts/fetch-engines.mjs              fetch what is missing/stale
//   node scripts/fetch-engines.mjs --check      verify on disk only, no network
//   --root <dir>   app dir to write into (default: the dir above scripts/)
//   --lock <file>  lock file (default: <root>/engines.lock.json)
//   --only <name>  one engine only
//
// Exit code 1 on any mismatch, missing file or download problem.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');

export async function sha256File(file) {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

export async function loadLock(file) {
  const lock = JSON.parse(await readFile(file, 'utf8'));
  if (lock.schema !== 1 || !Array.isArray(lock.engines)) throw new Error(`${file}: unsupported lock file`);
  for (const e of lock.engines) {
    for (const k of ['name', 'version', 'url', 'sha256', 'size', 'archive', 'extract']) {
      if (e[k] === undefined) throw new Error(`${file}: engine ${e.name || '?'} lacks "${k}"`);
    }
    if (!/^[0-9a-f]{64}$/.test(e.sha256)) throw new Error(`${e.name}: bad sha256`);
    if (!/^https:\/\//.test(e.url)) throw new Error(`${e.name}: url must be https`);
    if (!['tar.bz2', 'none'].includes(e.archive)) throw new Error(`${e.name}: unsupported archive "${e.archive}"`);
    for (const x of e.extract) {
      if (!x.to || !/^[0-9a-f]{64}$/.test(x.sha256 || '') || !Number.isInteger(x.size)) throw new Error(`${e.name}: extract entry needs to/sha256/size`);
      if (e.archive !== 'none' && !x.from) throw new Error(`${e.name}: extract entry needs "from"`);
      if (path.isAbsolute(x.to) || x.to.split(/[\\/]/).includes('..')) throw new Error(`${e.name}: unsafe destination ${x.to}`);
    }
  }
  return lock;
}

// 'ok' | 'missing' | 'wrong-size' | 'wrong-sha'
export async function checkDest(root, entry) {
  const dest = path.join(root, entry.to);
  let st;
  try { st = await stat(dest); } catch { return 'missing'; }
  if (!st.isFile()) return 'missing';
  if (st.size !== entry.size) return 'wrong-size';
  return (await sha256File(dest)) === entry.sha256 ? 'ok' : 'wrong-sha';
}

export async function checkEngine(root, engine) {
  const files = [];
  for (const x of engine.extract) files.push({ to: x.to, status: await checkDest(root, x), size: x.size });
  return { name: engine.name, version: engine.version, ok: files.every((f) => f.status === 'ok'), files };
}

// Download to destFile, verifying size and sha256 as the bytes arrive.
export async function download(url, destFile, expect, fetchImpl = fetch) {
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  const h = createHash('sha256');
  let n = 0;
  const src = Readable.fromWeb(res.body);
  src.on('data', (c) => { h.update(c); n += c.length; });
  await pipeline(src, createWriteStream(destFile));
  const sha = h.digest('hex');
  if (n !== expect.size) throw new Error(`size mismatch for ${url}: got ${n}, expected ${expect.size}`);
  if (sha !== expect.sha256) throw new Error(`sha256 mismatch for ${url}: got ${sha}, expected ${expect.sha256}`);
}

// Windows runners ship bsdtar as %SystemRoot%\System32\tar.exe, which reads
// .tar.bz2. Use it by full path: Git-for-Windows' GNU tar can come first on
// PATH, misreads "C:" as a remote host and needs an external bzip2.
export function tarCommand(platform = process.platform, env = process.env) {
  if (platform === 'win32') return path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'tar.exe');
  return 'tar';
}

// Extract only the named members of an archive into an empty directory.
export function extractMembers(archive, outDir, members, { command = tarCommand(), run = execFile } = {}) {
  return new Promise((resolve, reject) => {
    run(command, ['-xjf', archive, '-C', outDir, ...members], { windowsHide: true, maxBuffer: 1 << 24 }, (err, _out, stderr) => {
      if (err) {
        const why = err.code === 'ENOENT' ? `${command} not found` : String(stderr || err.message).trim();
        reject(new Error(`cannot extract .tar.bz2 with "${command}" (${why}). Windows needs System32\\tar.exe (bsdtar); Linux/macOS need tar with bzip2.`));
      } else resolve();
    });
  });
}

async function placeFile(src, dest) {
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  await copyFile(src, tmp);
  await rename(tmp, dest);
}

export async function fetchEngine(root, engine, { fetchImpl = fetch, extract = extractMembers, log = console.log, force = false } = {}) {
  const before = await checkEngine(root, engine);
  if (before.ok && !force) {
    log(`[engines] ${engine.name} ${engine.version}: up to date (${engine.extract.length} file(s))`);
    return { name: engine.name, status: 'skipped' };
  }
  const work = await mkdtemp(path.join(tmpdir(), 'mvp-fetch-engine-'));
  try {
    const dl = path.join(work, 'download');
    log(`[engines] ${engine.name} ${engine.version}: downloading ${engine.url} (${engine.size} bytes)`);
    await download(engine.url, dl, engine, fetchImpl);
    log(`[engines] ${engine.name}: size + sha256 verified`);
    let srcOf;
    if (engine.archive === 'none') {
      srcOf = () => dl;
    } else {
      const out = path.join(work, 'out');
      await mkdir(out);
      await extract(dl, out, engine.extract.map((x) => x.from));
      srcOf = (x) => path.join(out, ...x.from.split('/'));
    }
    // Verify every member BEFORE writing any destination.
    for (const x of engine.extract) {
      const src = srcOf(x);
      if (!existsSync(src)) throw new Error(`${engine.name}: archive has no ${x.from}`);
      const st = await stat(src);
      if (st.size !== x.size) throw new Error(`${engine.name}: ${x.from} is ${st.size} bytes, expected ${x.size}`);
      const sha = await sha256File(src);
      if (sha !== x.sha256) throw new Error(`${engine.name}: sha256 mismatch for ${x.from}: got ${sha}, expected ${x.sha256}`);
    }
    for (const x of engine.extract) {
      await placeFile(srcOf(x), path.join(root, x.to));
      log(`[engines]   wrote ${x.to}`);
    }
    return { name: engine.name, status: 'fetched' };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function run({ root = DEFAULT_ROOT, lockFile, check = false, only, fetchImpl = fetch, extract = extractMembers, log = console.log, force = false } = {}) {
  const lock = await loadLock(lockFile || path.join(root, 'engines.lock.json'));
  const engines = lock.engines.filter((e) => !only || e.name === only);
  if (only && !engines.length) throw new Error(`no engine named "${only}" in the lock file`);
  const results = [];
  let ok = true;
  for (const e of engines) {
    if (check) {
      const r = await checkEngine(root, e);
      for (const f of r.files) log(`[engines] ${f.status === 'ok' ? 'OK  ' : 'FAIL'} ${e.name} ${e.version}  ${f.to}  (${f.size} B)${f.status === 'ok' ? '' : ' ' + f.status}`);
      if (!r.ok) ok = false;
      results.push(r);
    } else {
      results.push(await fetchEngine(root, e, { fetchImpl, extract, log, force }));
    }
  }
  if (!check) {
    const after = [];
    for (const e of engines) after.push(await checkEngine(root, e));
    ok = after.every((r) => r.ok);
    for (const r of after) log(`[engines] ${r.ok ? 'verified' : 'FAILED  '} ${r.name} ${r.version}`);
  }
  return { ok, results };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') o.check = true;
    else if (a === '--force') o.force = true;
    else if (a === '--root') o.root = path.resolve(argv[++i]);
    else if (a === '--lock') o.lockFile = path.resolve(argv[++i]);
    else if (a === '--only') o.only = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(parseArgs(process.argv.slice(2))).then(
    ({ ok }) => process.exit(ok ? 0 : 1),
    (err) => { console.error(`[engines] ERROR: ${err.message}`); process.exit(1); },
  );
}
