#!/usr/bin/env node
/**
 * gen-notice: build the model section of NOTICE from the registry's `licence` blocks.
 *
 *   node scripts/gen-notice.mjs [--out <file>] [--registry <json>]
 *
 * Writes to stdout unless --out is given. Exits non-zero (and writes nothing) when any
 * row lacks a complete licence {spdx, attribution, url, notice}, or still carries a
 * "TODO" placeholder from mirror-model. Output is deterministic (sorted by id, no dates).
 * Node built-ins only.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REGISTRY = join(HERE, '..', 'app', 'stt', 'model-registry.json');
const FIELDS = ['spdx', 'attribution', 'url', 'notice'];

const bad = (v) => typeof v !== 'string' || !v.trim() || /^TODO\b/.test(v.trim());

/** @returns {{text: string|null, errors: string[]}} */
export function buildNotice(models) {
  const errors = [];
  if (!Array.isArray(models)) return { text: null, errors: ['registry has no models array'] };
  for (const row of models) {
    const l = row?.licence;
    if (!l || typeof l !== 'object') { errors.push(`${row?.id}: no licence block`); continue; }
    for (const f of FIELDS) if (bad(l[f])) errors.push(`${row.id}: licence.${f} missing or placeholder`);
  }
  if (errors.length) return { text: null, errors };

  const sorted = models.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const lines = [
    'MODEL LICENCES',
    '',
    'MVP-Echo can use the speech models listed below. Each is the work of its authors and is',
    'used under the licence shown. This section is generated from the model registry; do not edit by hand.',
    '',
  ];
  for (const row of sorted) {
    const l = row.licence;
    lines.push(
      `${row.label || row.id} (${row.id})`,
      `  Publisher:   ${row.publisher || 'unknown'}`,
      `  Licence:     ${l.spdx}`,
      `  Attribution: ${l.attribution}`,
      `  Source:      ${l.url}`,
      `  Notice:      ${l.notice}`,
      '',
    );
  }
  return { text: lines.join('\n'), errors: [] };
}

export function main(argv, deps = {}) {
  const out = deps.out || ((s) => process.stdout.write(s));
  const err = deps.err || ((s) => process.stderr.write(s));
  let outFile = null;
  let registry = DEFAULT_REGISTRY;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') outFile = argv[++i];
    else if (argv[i] === '--registry') registry = argv[++i];
    else { err(`unknown argument ${argv[i]}\nusage: gen-notice [--out file] [--registry json]\n`); return 2; }
  }
  if ((argv.includes('--out') && !outFile) || (argv.includes('--registry') && !registry)) { err('missing value\n'); return 2; }
  let doc;
  try { doc = JSON.parse(readFileSync(registry, 'utf8')); } catch (e) { err(`cannot read registry: ${e.message}\n`); return 1; }
  const { text, errors } = buildNotice(doc.models);
  if (errors.length) { err(`NOTICE not generated:\n  ${errors.join('\n  ')}\n`); return 1; }
  if (outFile) {
    try { writeFileSync(outFile, text); } catch (e) { err(`cannot write ${outFile}: ${e.message}\n`); return 1; }
  } else out(text);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
