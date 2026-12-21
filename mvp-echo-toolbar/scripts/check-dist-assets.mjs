#!/usr/bin/env node
/**
 * Post-build check: a relative new URL("./x", import.meta.url) that Vite could not resolve ships unchanged and fails at
 * runtime (the canary clip did). Fails when any such literal remains in dist/renderer/**\/*.js.
 * Template literals (new URL(`./${dir}/`, base)) are runtime-built on purpose and are not flagged.
 * Usage: node scripts/check-dist-assets.mjs [dir]   (default dist/renderer)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UNRESOLVED = /new URL\(\s*(["'])\.\.?\/[^"']*\1/g;

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.js')) yield p;
  }
}

/** [{ file, url }] for every unresolved relative new URL literal under dir. */
export function findUnresolvedUrls(dir) {
  const out = [];
  for (const file of walk(dir)) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(UNRESOLVED)) out.push({ file: path.relative(dir, file), url: m[0] });
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'renderer'));
  if (!fs.existsSync(dir)) { console.error(`check-dist-assets: ${dir} does not exist (build first)`); process.exit(1); }
  const bad = findUnresolvedUrls(dir);
  if (bad.length) {
    console.error('check-dist-assets: unresolved relative asset URLs in the built renderer (the file was missing at build time):');
    for (const b of bad) console.error(`  ${b.file}: ${b.url}`);
    process.exit(1);
  }
  console.log('check-dist-assets: no unresolved relative new URL(...) in dist/renderer');
}
