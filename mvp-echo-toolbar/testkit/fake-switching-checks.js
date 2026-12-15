/**
 * The switching matrix and assertions A1-A9 (switching-plan section 3a).
 *
 * `runCell(S, T, fault)` drives the REAL modules through one click (via the
 * harness) from a fresh world with S installed and active, then a simulated
 * restart, and returns plain facts. Each `checkAn(r)` turns those facts into a
 * list of violations (empty = pass). The test files define one node test per
 * (assertion, cell) and wrap it with the KNOWN-RED mechanism below.
 *
 * KNOWN RED: `test/fixtures/e2e-known-red.json` lists the (assertion, from, to,
 * fault) cells that are expected to FAIL today and why. A listed cell's test
 * passes only while the assertion still fails; the day it passes the test fails
 * with "delete the entry", so progress is visible and nothing is skipped.
 * `E2E_IGNORE_KNOWN_RED=1` runs everything as a plain gate (used to record the
 * red list), `E2E_SHOW_RED=1` prints each violation.
 */

const path = require('path');
const { createHarness, REGISTRY, REMOTE_ID, SENTINEL, engineOf, clone } = require('./fake-switching-harness');

const KNOWN_RED = require('../test/fixtures/e2e-known-red.json');

// ── The matrix ──────────────────────────────────────────────────────────────

const STARTS = ['local-fast', 'webgpu-parakeet-0.6b', REMOTE_ID];
const ROWS = REGISTRY.list();
const TARGETS = [...ROWS.map((r) => r.id), REMOTE_ID];
const isUnavailable = (id) => { const r = REGISTRY.get(id); return Boolean(r) && ['unavailable', 'retired'].includes(r.status); };
const isDownloadable = (id) => { const r = REGISTRY.get(id); return Boolean(r) && !r.bundled && ['ready', 'experimental'].includes(r.status); };
const isGpu = (id) => engineOf(id) === 'webgpu';

/** [from, to, fault] cells. */
function cells() {
  const out = [];
  for (const S of STARTS) for (const T of TARGETS) if (S !== T) out.push([S, T, 'none']);
  const faultRows = {
    drop: TARGETS.filter((t) => isDownloadable(t)),
    sha: TARGETS.filter((t) => isDownloadable(t)),
    'load-fail': TARGETS.filter((t) => isGpu(t) && !isUnavailable(t)),
    // A GPU without shader-f16 asks for the fp32 files (switching-plan R9).
    'no-f16': ['webgpu-phonon-2.5-en', 'webgpu-parakeet-0.6b'],
    crash: TARGETS.filter((t) => engineOf(t) === 'local' && !isUnavailable(t)),
    'srv-down': [REMOTE_ID],
    'srv-refuses': [REMOTE_ID],
  };
  for (const [fault, targets] of Object.entries(faultRows)) {
    for (const T of targets) for (const S of STARTS) if (S !== T) out.push([S, T, fault]);
  }
  return out;
}

async function applyFault(h, T, fault) {
  if (fault === 'drop' || fault === 'sha') h.host.setFault(T, { kind: fault });
  else if (fault === 'load-fail') h.windowFaults.set(T, 'capability');
  else if (fault === 'no-f16') { h.gpuF16 = false; h.window.f16 = false; }
  else if (fault === 'crash') {
    const row = REGISTRY.get(T);
    h.sherpa.setFault('crash', (args) => args.some((a) => (row.bundled
      ? a.includes('sherpa_onnx_models')
      : a.includes(`${path.sep}${row.storeKey}${path.sep}`))));
  } else if (fault === 'srv-down') await h.remoteServer.setDown(true);
  else if (fault === 'srv-refuses') h.remoteServer.setSwitchMode('refused');
  else if (fault !== 'none') throw new Error(`unknown fault ${fault}`);
}

// ── Running one cell ────────────────────────────────────────────────────────

async function runCell(S, T, fault = 'none') {
  const h = await createHarness({ selected: S });
  try {
    const row = REGISTRY.get(T) || null;
    await applyFault(h, T, fault);
    const pre = h.snapshot();
    const outcome = await h.select(T);
    await h.settle();
    const post = h.snapshot();
    const r = {
      S, T, fault, row, unavailable: isUnavailable(T), pre, outcome, post,
      selection: h.broadcasts.filter((b) => b.channel === 'model:selection').map((b) => b.payload),
      broadcasts: clone(h.broadcasts),
      stateBroadcasts: clone(h.stateBroadcasts),
      events: clone(h.events),
      specErrors: h.window.specErrors.filter((e) => e.modelId === T),
      logs: h.logs().slice(),
      fetchesDuringSelect: h.host.count(),
      windowLoadsFor: (id) => h.window.received.filter(([c, a]) => c === 'webgpu:load' && a[0] && a[0].modelId === id).length,
    };
    r.runT = await h.dictate(T);
    r.runS = await h.dictate(S);
    r.effectiveReady = outcome.kind === 'ready' && post.state.modelId === T && r.runT.ok;

    // Simulated restart: every module rebuilt from the same directories.
    h.host.reset();
    await h.restart();
    const active = h.engine.state.modelId;
    r.restart = {
      active,
      persisted: h.snapshot().persisted,
      marks: [...h.modelIpc.marks.keys()],
      run: await h.dictate(active),
      fetches: h.host.count(),
    };
    if (r.effectiveReady) {
      h.host.reset();
      const again = await h.select(T);
      await h.settle();
      r.reselect = { kind: again.kind, fetches: h.host.count(), active: h.engine.state.modelId, run: await h.dictate(T) };
    }
    r.restartLogs = h.logs().slice();
    return r;
  } finally {
    await h.dispose();
  }
}

// ── Assertions ──────────────────────────────────────────────────────────────

const PHASES = ['downloading', 'verifying', 'loading', 'first-use'];
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const brief = (x) => String(x == null ? '' : x).replace(/\s+/g, ' ').slice(0, 160);

/** A1 Outcome: ready (active===T and it runs), failed (reason + phase), or refused (the row's own reason, nothing touched). */
function checkA1(r) {
  const v = [];
  const o = r.outcome;
  if (r.unavailable) {
    if (o.kind !== 'refused') v.push(`an unavailable row must be refused, got ${o.kind}`);
    const ok = [r.row.shortReason, r.row.statusReason].filter(Boolean);
    if (o.kind === 'refused' && !ok.includes(o.reason)) v.push(`refusal reason "${brief(o.reason)}" is neither the row's shortReason nor its statusReason`);
    if (r.fetchesDuringSelect !== 0) v.push(`${r.fetchesDuringSelect} fetch request(s) for a refused row`);
    if (!sameJson(r.pre.state, r.post.state) && r.post.state.modelId !== r.pre.state.modelId) v.push('active changed on a refusal');
    if (!sameJson(r.pre.persisted, r.post.persisted)) v.push('engine-state.json changed on a refusal');
    return v;
  }
  if (o.kind === 'refused') v.push(`a selectable row was refused: ${brief(o.reason)}`);
  if (o.kind === 'idle') v.push(`no outcome: ${brief(o.reason)}`);
  if (o.kind === 'ready') {
    if (r.post.state.modelId !== r.T) v.push(`says ready but active is ${r.post.state.modelId}`);
    if (!r.runT.ok) v.push(`says ready but ${r.T} cannot run: ${brief(r.runT.error)}`);
  }
  if (o.kind === 'failed') {
    if (!o.reason || !String(o.reason).trim()) v.push('failed without a reason');
    if (!PHASES.includes(o.phase)) v.push(`failed without a named phase (got ${o.phase})`);
  }
  return v;
}

/** A2 No silent success: no success reply carries a warning; whatever is active really dictates. */
function checkA2(r) {
  const v = [];
  const reply = r.outcome.reply;
  if (reply && reply.success === true && reply.warning) v.push(`success reply carries a warning: ${brief(reply.warning)}`);
  for (const b of r.broadcasts) {
    const p = b.payload;
    if (p && p.success === true && p.warning) v.push(`a ${b.channel} broadcast is success with a warning`);
  }
  if ((r.outcome.kind === 'ready' || r.post.state.modelId === r.T) && !r.unavailable) {
    if (!r.runT.ok) v.push(`${r.T} is active/ready but a dictation fails: ${brief(r.runT.error)}`);
  }
  if (r.specErrors.length) v.push(`the capture window's load spec was wrong: ${brief(r.specErrors[0].problem)}`);
  return v;
}

/** A3 A failed switch keeps the previous model active and working (memory, disk, dictation). */
function checkA3(r) {
  if (r.effectiveReady) return [];
  const v = [];
  if (r.post.state.modelId !== r.S) v.push(`active is ${r.post.state.modelId}, not the previous ${r.S}`);
  if (!r.post.persisted || r.post.persisted.modelId !== r.S) v.push(`engine-state.json names ${r.post.persisted && r.post.persisted.modelId}, not ${r.S}`);
  if (!r.runS.ok) v.push(`the previous model ${r.S} no longer dictates: ${brief(r.runS.error)}`);
  if (isGpu(r.S) && isGpu(r.T) && r.runS.ok === false && r.windowLoadsFor(r.S) === 0 && r.post.state.modelId !== r.S) {
    v.push('no webgpu:load was sent to restore the previous GPU model');
  }
  return v;
}

const LEGAL_PATH = /^idle( downloading)?( verifying)?( loading)? failed$|^idle( downloading)?( verifying)? loading ready$/;

/** A4 Legal state path on `model:selection`: phases in order, pct monotonic, no ready before the load acknowledgement. */
function checkA4(r) {
  if (r.unavailable) return [];
  const v = [];
  if (!r.selection.length) return ['no model:selection broadcast was pushed'];
  const phases = [];
  const pcts = [];
  for (const p of r.selection) {
    const job = p.jobs && p.jobs[r.T];
    if (!job) continue;
    if (phases[phases.length - 1] !== job.phase) phases.push(job.phase);
    if (typeof job.pct === 'number') pcts.push(job.pct);
  }
  if (!LEGAL_PATH.test(phases.join(' '))) v.push(`phase path "${phases.join(' ')}" is not legal`);
  for (let i = 0; i < pcts.length; i++) {
    if (pcts[i] < 0 || pcts[i] > 100) v.push(`pct ${pcts[i]} out of range`);
    if (i && pcts[i] < pcts[i - 1]) v.push('pct went backwards');
  }
  if (isGpu(r.T) && r.outcome.kind === 'ready') {
    const ready = r.events.find((e) => e.kind === 'broadcast' && e.channel === 'model:selection'
      && (r.broadcasts[e.index].payload.jobs || {})[r.T] && r.broadcasts[e.index].payload.jobs[r.T].phase === 'ready');
    const ack = r.events.find((e) => e.kind === 'window-ack' && e.modelId === r.T);
    if (ready && (!ack || ack.seq > ready.seq)) v.push('ready was announced before the load acknowledgement');
  }
  return v;
}

/** A5 Restart: the right model is active, nothing is marked, the choice runs, re-selecting downloads nothing. */
function checkA5(r) {
  const v = [];
  const want = r.effectiveReady ? r.T : r.S;
  if (r.restart.active !== want) v.push(`after a restart ${r.restart.active} is active, expected ${want}`);
  if (!r.restart.persisted || r.restart.persisted.modelId !== want) v.push(`engine-state.json names ${r.restart.persisted && r.restart.persisted.modelId} after the restart`);
  if (r.restart.marks.length) v.push(`the launch check marked ${r.restart.marks.join(', ')}`);
  if (r.restart.fetches !== 0) v.push(`${r.restart.fetches} fetch request(s) during the relaunch`);
  if (r.restart.active === want && !r.restart.run.ok) v.push(`the restored ${want} cannot dictate: ${brief(r.restart.run.error)}`);
  if (r.reselect) {
    if (r.reselect.fetches !== 0) v.push(`re-selecting ${r.T} made ${r.reselect.fetches} fetch request(s): re-downloaded`);
    if (r.reselect.kind !== 'ready' || !r.reselect.run.ok) v.push(`re-selecting ${r.T} after the restart did not come back ready`);
  }
  return v;
}

/** A9 Privacy: the sentinel word never reaches a log line or a broadcast. */
function checkA9(r) {
  const v = [];
  const hay = [r.logs.join('\n'), r.restartLogs.join('\n'), JSON.stringify(r.broadcasts), JSON.stringify(r.stateBroadcasts)];
  if (hay.some((s) => s.includes(SENTINEL))) v.push('the dictated sentinel text reached a log or a broadcast');
  return v;
}

const CELL_CHECKS = { A1: checkA1, A2: checkA2, A3: checkA3, A4: checkA4, A5: checkA5, A9: checkA9 };

// ── Scenarios (A6, A7, A8) ──────────────────────────────────────────────────

/** A6 Supersede: select A, then B before A finishes. */
async function runSupersede({ S, A, B, mode }) {
  const h = await createHarness({ selected: S, preinstall: mode === 'load' ? [A, B] : [B] });
  try {
    if (mode === 'load') h.window.holdLoad(A);
    else if (mode === 'switch') h.remoteServer.holdSwitch();
    else h.host.hold(A);
    const pA = h.select(A);
    for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
    const pB = await h.select(B);
    if (mode === 'load') h.window.releaseLoad(A);
    else if (mode === 'switch') h.remoteServer.releaseSwitch();
    else h.host.release(A);
    const oA = await pA;
    await h.settle();
    const r = {
      S, A, B, mode, oA, oB: pB, post: h.snapshot(),
      stateBroadcasts: clone(h.stateBroadcasts),
      selection: h.broadcasts.filter((b) => b.channel === 'model:selection').map((b) => b.payload),
      runB: await h.dictate(B),
      installedA: await h.isInstalled(A),
    };
    return r;
  } finally { await h.dispose(); }
}

function checkA6(r) {
  const v = [];
  if (r.post.state.modelId !== r.B) v.push(`final active is ${r.post.state.modelId}, not ${r.B}`);
  if (!r.post.persisted || r.post.persisted.modelId !== r.B) v.push(`engine-state.json names ${r.post.persisted && r.post.persisted.modelId}, not ${r.B}`);
  if (r.post.radio !== r.B) v.push(`the radio shows ${r.post.radio} while the engine is on ${r.B}`);
  if (!r.runB.ok) v.push(`${r.B} does not dictate: ${brief(r.runB.error)}`);
  const lastA = [...r.selection].reverse().map((p) => p.jobs && p.jobs[r.A]).find(Boolean);
  if (r.selection.length && lastA && lastA.phase !== 'idle') v.push(`${r.A} ended ${lastA.phase}, expected idle`);
  const firstB = r.stateBroadcasts.findIndex((s) => s.modelId === r.B && (s.engine !== 'webgpu' || s.status === 'ready'));
  if (firstB >= 0 && r.stateBroadcasts.slice(firstB + 1).some((s) => s.modelId === r.A)) v.push(`a broadcast after ${r.B} was ready names ${r.A} as active`);
  return v;
}

/** A7 Survives the panel: select with no panel alive still ends ready. */
async function runPanelGone({ S, T }) {
  const h = await createHarness({ selected: S });
  try {
    const outcome = await h.select(T, { panelAlive: false });
    await h.settle();
    return { S, T, outcome, post: h.snapshot(), run: await h.dictate(T) };
  } finally { await h.dispose(); }
}

function checkA7(r) {
  const v = [];
  if (r.outcome.kind !== 'ready') v.push(`ended ${r.outcome.kind} (${brief(r.outcome.reason)}) with no panel alive`);
  if (r.post.state.modelId !== r.T) v.push(`active is ${r.post.state.modelId}, not ${r.T}`);
  if (!r.run.ok) v.push(`${r.T} does not dictate: ${brief(r.run.error)}`);
  return v;
}

/** A8 Probation: a crash on the first dictation after a commit reverts; after one success it does not. */
async function runProbation({ S, T, firstSucceeds }) {
  const h = await createHarness({ selected: S });
  try {
    const row = REGISTRY.get(T);
    const crash = () => h.sherpa.setFault('crash', (args) => args.some((a) => (row.bundled ? a.includes('sherpa_onnx_models') : a.includes(`${path.sep}${row.storeKey}${path.sep}`))));
    const outcome = await h.select(T);
    await h.settle();
    // The model loads fine (the proof passes), then crashes on its FIRST real dictation: probation.
    if (!firstSucceeds) crash();
    const first = await h.dictate(T);
    if (firstSucceeds) { crash(); await h.dictate(T); }
    await h.settle();
    const post = h.snapshot();
    const jobs = h.broadcasts.filter((b) => b.channel === 'model:selection').map((b) => b.payload);
    const lastJob = [...jobs].reverse().map((p) => p.jobs && p.jobs[T]).find(Boolean) || null;
    return { S, T, firstSucceeds, outcome, first, post, lastJob, runS: await h.dictate(S) };
  } finally { await h.dispose(); }
}

function checkA8(r) {
  const v = [];
  if (r.firstSucceeds) {
    if (r.first.ok !== true) v.push('setup: the first dictation should have succeeded');
    if (r.post.state.modelId !== r.T) v.push(`after one success a crash moved active to ${r.post.state.modelId}; the user's choice must stand`);
    return v;
  }
  if (r.first.ok) v.push('setup: the first dictation should have crashed');
  if (r.post.state.modelId !== r.S) v.push(`after a crash on the first dictation active is ${r.post.state.modelId}, expected the previous ${r.S}`);
  if (!r.post.persisted || r.post.persisted.modelId !== r.S) v.push('engine-state.json still names the crashed model');
  if (!r.lastJob || r.lastJob.phase !== 'failed') v.push(`${r.T} is not marked failed (job: ${r.lastJob ? r.lastJob.phase : 'none'})`);
  else if (!/first-use/.test(JSON.stringify(r.lastJob))) v.push('the failure does not name the first-use phase');
  return v;
}

// ── Known red ───────────────────────────────────────────────────────────────

const IGNORE_KNOWN = process.env.E2E_IGNORE_KNOWN_RED === '1';
const SHOW_RED = process.env.E2E_SHOW_RED === '1';
const hit = (pattern, value) => pattern === '*' || pattern === value;

/** The known-red entry covering this check, or null. */
function knownRed(assertion, from, to, fault = 'none') {
  if (IGNORE_KNOWN) return null;
  return KNOWN_RED.entries.find((e) => e.assertion === assertion && hit(e.from, from) && hit(e.to, to) && hit(e.fault || '*', fault)) || null;
}

/** Entries that match no check at all (a typo or a removed row): the suite asserts there are none. */
function staleEntries(allChecks) {
  return KNOWN_RED.entries.filter((e) => !allChecks.some(([a, f, t, fa]) => e.assertion === a && hit(e.from, f) && hit(e.to, t) && hit(e.fault || '*', fa)));
}

module.exports = {
  STARTS, TARGETS, ROWS, cells, isUnavailable, isGpu,
  runCell, runSupersede, runPanelGone, runProbation,
  CELL_CHECKS, checkA6, checkA7, checkA8,
  knownRed, staleEntries, SHOW_RED, IGNORE_KNOWN,
};
