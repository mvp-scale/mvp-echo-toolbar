// fetch-engines: pinned engine fetcher. No network: fetch and extraction are faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLock, run, tarCommand, extractMembers, checkEngine } from '../scripts/fetch-engines.mjs';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const quiet = () => {};

async function tmp() { return mkdtemp(path.join(tmpdir(), 'fe-test-')); }

// A fake world: one tar.bz2 engine (2 members -> 2 renamed dests) and one raw engine.
function world() {
  const exe = Buffer.from('fake-sherpa-exe');
  const dll = Buffer.from('fake-c-api-dll');
  const raw = Buffer.from('fake-cactus-runner');
  const archiveBytes = Buffer.from('pretend-this-is-a-tar-bz2');
  const lock = {
    schema: 1,
    engines: [
      {
        name: 'arch', version: '1.0', url: 'https://example.test/a.tar.bz2', sha256: sha(archiveBytes), size: archiveBytes.length,
        archive: 'tar.bz2',
        extract: [
          { from: 'top/bin/tool.exe', to: 'arch-bin/Renamed Tool.exe', sha256: sha(exe), size: exe.length },
          { from: 'top/lib/c-api.dll', to: 'arch-bin/c-api.dll', sha256: sha(dll), size: dll.length },
        ],
      },
      {
        name: 'raw', version: '2.0', url: 'https://example.test/raw.exe', sha256: sha(raw), size: raw.length, archive: 'none',
        extract: [{ to: 'raw-bin/raw.exe', sha256: sha(raw), size: raw.length }],
      },
    ],
  };
  const bodies = { 'https://example.test/a.tar.bz2': archiveBytes, 'https://example.test/raw.exe': raw };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const b = bodies[url];
    return b ? new Response(b, { status: 200 }) : new Response('nope', { status: 404 });
  };
  const members = { 'top/bin/tool.exe': exe, 'top/lib/c-api.dll': dll, 'top/bin/extra-junk.exe': Buffer.from('junk') };
  const extractCalls = [];
  const extract = async (archive, out, wanted) => {
    extractCalls.push(wanted);
    for (const m of wanted) {
      await mkdir(path.dirname(path.join(out, m)), { recursive: true });
      await writeFile(path.join(out, m), members[m]);
    }
  };
  return { lock, fetchImpl, calls, extract, extractCalls, bodies, members };
}

async function writeLock(dir, lock) {
  const f = path.join(dir, 'engines.lock.json');
  await writeFile(f, JSON.stringify(lock));
  return f;
}

test('the real engines.lock.json is well formed and pins sherpa 2.0.4 + cactus 4.0.0', async () => {
  const lock = await loadLock(path.join(APP, 'engines.lock.json'));
  const by = Object.fromEntries(lock.engines.map((e) => [e.name, e]));
  assert.equal(by['sherpa-onnx'].version, '2.0.4');
  assert.equal(by['sherpa-onnx'].sha256, '5a1ad01f99cc4ccb4dfd2078d55bd96a3b22b369e9c55d293202f5851919a84a');
  assert.ok(by['sherpa-onnx'].extract.some((x) => x.to === 'sherpa-onnx-bin/MVP-Echo CPU Engine (sherpa-onnx).exe' && x.from.endsWith('/bin/sherpa-onnx-offline.exe')));
  assert.equal(by.cactus.version, '4.0.0');
  assert.equal(by.cactus.sha256, '3727bc70f4ad4f5dcf3719b90ec01a3a5cbf7a79da9db8424b8ea64c7c4db1b2');
  assert.equal(by.cactus.size, 1618944);
  for (const e of lock.engines) assert.ok(e.license && e.license.spdx, `${e.name} has a licence`);
});

test('fetch downloads, verifies, extracts only mapped members, renames', async () => {
  const root = await tmp();
  const w = world();
  const r = await run({ root, lockFile: await writeLock(root, w.lock), fetchImpl: w.fetchImpl, extract: w.extract, log: quiet });
  assert.equal(r.ok, true);
  assert.equal(await readFile(path.join(root, 'arch-bin', 'Renamed Tool.exe'), 'utf8'), 'fake-sherpa-exe');
  assert.equal(await readFile(path.join(root, 'arch-bin', 'c-api.dll'), 'utf8'), 'fake-c-api-dll');
  assert.equal(await readFile(path.join(root, 'raw-bin', 'raw.exe'), 'utf8'), 'fake-cactus-runner');
  assert.deepEqual(w.extractCalls[0], ['top/bin/tool.exe', 'top/lib/c-api.dll']);
  assert.deepEqual((await readdir(path.join(root, 'arch-bin'))).sort(), ['Renamed Tool.exe', 'c-api.dll']);
  await rm(root, { recursive: true, force: true });
});

test('idempotent: second run skips the network when every sha matches', async () => {
  const root = await tmp();
  const w = world();
  const lockFile = await writeLock(root, w.lock);
  await run({ root, lockFile, fetchImpl: w.fetchImpl, extract: w.extract, log: quiet });
  const n = w.calls.length;
  const r = await run({ root, lockFile, fetchImpl: w.fetchImpl, extract: w.extract, log: quiet });
  assert.equal(r.ok, true);
  assert.equal(w.calls.length, n, 'no second download');
  assert.deepEqual(r.results.map((x) => x.status), ['skipped', 'skipped']);
  await rm(root, { recursive: true, force: true });
});

test('a stale or tampered destination is re-fetched', async () => {
  const root = await tmp();
  const w = world();
  const lockFile = await writeLock(root, w.lock);
  await run({ root, lockFile, fetchImpl: w.fetchImpl, extract: w.extract, log: quiet });
  await writeFile(path.join(root, 'raw-bin', 'raw.exe'), 'OLD sherpa-like stale file');
  const r = await run({ root, lockFile, fetchImpl: w.fetchImpl, extract: w.extract, log: quiet });
  assert.equal(r.ok, true);
  assert.equal(await readFile(path.join(root, 'raw-bin', 'raw.exe'), 'utf8'), 'fake-cactus-runner');
  await rm(root, { recursive: true, force: true });
});

test('--check verifies without any download and fails on missing/wrong files', async () => {
  const root = await tmp();
  const w = world();
  const lockFile = await writeLock(root, w.lock);
  const noNet = async () => { throw new Error('network used in --check'); };
  let r = await run({ root, lockFile, check: true, fetchImpl: noNet, log: quiet });
  assert.equal(r.ok, false, 'nothing on disk yet');
  await run({ root, lockFile, fetchImpl: w.fetchImpl, extract: w.extract, log: quiet });
  r = await run({ root, lockFile, check: true, fetchImpl: noNet, log: quiet });
  assert.equal(r.ok, true);
  await writeFile(path.join(root, 'arch-bin', 'c-api.dll'), 'fake-c-api-dlX'); // same size, different bytes
  r = await run({ root, lockFile, check: true, fetchImpl: noNet, log: quiet });
  assert.equal(r.ok, false);
  const eng = (await loadLock(lockFile)).engines[0];
  assert.deepEqual((await checkEngine(root, eng)).files.map((f) => f.status), ['ok', 'wrong-sha']);
  await rm(root, { recursive: true, force: true });
});

test('sha mismatch of the download fails the run and writes nothing', async () => {
  const root = await tmp();
  const w = world();
  w.bodies['https://example.test/raw.exe'] = Buffer.from('fake-cactus-runneX'); // same size, wrong content
  await assert.rejects(
    run({ root, lockFile: await writeLock(root, w.lock), only: 'raw', fetchImpl: w.fetchImpl, extract: w.extract, log: quiet }),
    /sha256 mismatch/,
  );
  assert.equal(existsSync(path.join(root, 'raw-bin')), false);
  await rm(root, { recursive: true, force: true });
});

test('size mismatch and HTTP errors fail', async () => {
  const root = await tmp();
  const w = world();
  w.bodies['https://example.test/raw.exe'] = Buffer.from('short');
  await assert.rejects(run({ root, lockFile: await writeLock(root, w.lock), only: 'raw', fetchImpl: w.fetchImpl, log: quiet }), /size mismatch/);
  delete w.bodies['https://example.test/raw.exe'];
  await assert.rejects(run({ root, lockFile: await writeLock(root, w.lock), only: 'raw', fetchImpl: w.fetchImpl, log: quiet }), /HTTP 404/);
  await rm(root, { recursive: true, force: true });
});

test('a member whose sha differs from the lock is rejected before anything is written', async () => {
  const root = await tmp();
  const w = world();
  w.members['top/lib/c-api.dll'] = Buffer.from('fake-c-api-dlX');
  await assert.rejects(
    run({ root, lockFile: await writeLock(root, w.lock), only: 'arch', fetchImpl: w.fetchImpl, extract: w.extract, log: quiet }),
    /sha256 mismatch for top\/lib\/c-api.dll/,
  );
  assert.equal(existsSync(path.join(root, 'arch-bin')), false, 'no partial install');
  await rm(root, { recursive: true, force: true });
});

test('lock validation rejects unsafe destinations and non-https urls', async () => {
  const root = await tmp();
  const w = world();
  w.lock.engines[1].extract[0].to = '../escape.exe';
  await assert.rejects(loadLock(await writeLock(root, w.lock)), /unsafe destination/);
  const w2 = world();
  w2.lock.engines[1].url = 'http://example.test/raw.exe';
  await assert.rejects(loadLock(await writeLock(root, w2.lock)), /https/);
  await rm(root, { recursive: true, force: true });
});

test('tarCommand uses System32 bsdtar on Windows and tar elsewhere', () => {
  assert.equal(tarCommand('win32', { SystemRoot: 'C:\\Windows' }), 'C:\\Windows\\System32\\tar.exe');
  assert.equal(tarCommand('linux', {}), 'tar');
});

test('extractMembers gives a clear error when tar is missing or fails', async () => {
  const run = (cmd, args, opts, cb) => { const e = new Error('spawn'); e.code = 'ENOENT'; cb(e, '', ''); };
  await assert.rejects(extractMembers('a', 'b', ['x'], { command: 'nope-tar', run }), /nope-tar not found/);
  const bad = (cmd, args, opts, cb) => cb(new Error('boom'), '', 'bzip2: not found');
  await assert.rejects(extractMembers('a', 'b', ['x'], { command: 'tar', run: bad }), /bzip2: not found/);
});

test('real tar.bz2 round trip (skipped if this machine cannot build bz2 archives)', async (t) => {
  const dir = await tmp();
  try {
    await mkdir(path.join(dir, 'src', 'top', 'bin'), { recursive: true });
    await writeFile(path.join(dir, 'src', 'top', 'bin', 'tool.exe'), 'real-bytes');
    await writeFile(path.join(dir, 'src', 'top', 'bin', 'other.exe'), 'other');
    execFileSync(tarCommand(), ['-cjf', path.join(dir, 'a.tar.bz2'), 'top'], { cwd: path.join(dir, 'src'), stdio: 'pipe' });
  } catch {
    t.skip('no tar with bzip2 here');
    await rm(dir, { recursive: true, force: true });
    return;
  }
  const out = path.join(dir, 'out');
  await mkdir(out);
  await extractMembers(path.join(dir, 'a.tar.bz2'), out, ['top/bin/tool.exe']);
  assert.equal(await readFile(path.join(out, 'top', 'bin', 'tool.exe'), 'utf8'), 'real-bytes');
  assert.equal(existsSync(path.join(out, 'top', 'bin', 'other.exe')), false, 'only the named member is extracted');
  await rm(dir, { recursive: true, force: true });
});
