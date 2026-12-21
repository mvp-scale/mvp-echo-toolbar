// Every relative new URL('...', import.meta.url) under app/renderer must point at a file that exists AND is tracked by git.
// A file that exists only on this machine (git-ignored, e.g. *.wav) works here and is missing from a clean CI build.
import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RENDERER = path.join(ROOT, 'app', 'renderer');
const REF = /new URL\(\s*(['"`])(\.{1,2}\/[^'"`$]*)\1\s*,\s*import\.meta\.url\s*\)/g;

function* sources(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') yield* sources(p); }
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(e.name)) yield p;
  }
}
const refs = [];
for (const file of sources(RENDERER)) {
  for (const m of fs.readFileSync(file, 'utf8').matchAll(REF)) refs.push({ from: path.relative(ROOT, file), rel: m[2], abs: path.resolve(path.dirname(file), m[2]) });
}

function trackedSet() {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--full-name', '--', '.'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return new Set(out.split('\0').filter(Boolean).map((f) => path.resolve(top, f)));
  } catch { return null; }
}

describe('bundled assets', () => {
  test('the scan finds the references it is meant to guard', () => {
    assert.ok(refs.some((r) => r.rel === './canary/canary.wav'), 'canary.wav reference not found: the scan is broken');
    assert.ok(refs.length >= 5, `only ${refs.length} references found`);
  });
  test('every new URL(..., import.meta.url) points at an existing file', () => {
    const missing = refs.filter((r) => !fs.existsSync(r.abs)).map((r) => `${r.from}: ${r.rel}`);
    assert.deepEqual(missing, [], 'referenced assets missing on disk');
  });
  test('every one of them is tracked by git (a clean checkout must build with it)', (t) => {
    const tracked = trackedSet();
    if (!tracked) { t.skip('not a git checkout (git ls-files unavailable): tracked-ness cannot be checked here'); return; }
    const untracked = refs.filter((r) => fs.existsSync(r.abs) && !tracked.has(r.abs)).map((r) => `${r.from}: ${r.rel} (${path.relative(ROOT, r.abs)} is not tracked: git-ignored or never added)`);
    assert.deepEqual(untracked, [], 'assets a clean build would not have');
  });
});

describe('check-dist-assets', () => {
  test('flags an unresolved relative new URL literal and ignores resolved or runtime-built ones', async () => {
    const { findUnresolvedUrls } = await import('../scripts/check-dist-assets.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-assets-'));
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'ok.js'), 'const a=new URL("/assets/canary-abc.wav",import.meta.url);const b=new URL(`./${d}/`,base);const c=new URL(x?"./ort/":y,u);');
    assert.deepEqual(findUnresolvedUrls(dir), []);
    fs.writeFileSync(path.join(dir, 'assets', 'bad.js'), 'fetch(new URL("./canary/canary.wav",import.meta.url));new URL("../x.bin",import.meta.url)');
    const bad = findUnresolvedUrls(dir);
    assert.equal(bad.length, 2); assert.match(bad[0].url, /canary\.wav/);
  });
});
