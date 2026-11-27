/** The release must ship the commit the gate tested, not wherever dev is by then. */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
// Transitive dependency of electron-builder, so no new package.
const yaml = require('js-yaml');

const load = (name) => yaml.load(fs.readFileSync(path.join(__dirname, '../../.github/workflows', name), 'utf8'));

test('the gate publishes the commit it checked out', () => {
  const wf = load('test.yml');
  // YAML 1.2 keeps `on` a string key.
  assert.strictEqual(wf.on.workflow_call.outputs?.sha.value, '${{ jobs.gate.outputs.sha }}');
  assert.strictEqual(wf.jobs.gate.outputs?.sha, '${{ steps.tested.outputs.sha }}');
  const { steps } = wf.jobs.gate;
  const at = steps.findIndex((s) => s.id === 'tested');
  assert.ok(at > steps.findIndex((s) => s.uses?.startsWith('actions/checkout')), 'recorded after checkout');
  assert.match(steps[at].run, /git rev-parse HEAD[\s\S]*sha=[\s\S]*GITHUB_OUTPUT/);
});

test('the release job checks out exactly that commit', () => {
  const { release } = load('clean-release.yml').jobs;
  assert.strictEqual(release.needs, 'gate');
  const checkout = release.steps.find((s) => s.uses?.startsWith('actions/checkout'));
  assert.strictEqual(checkout.with.ref, '${{ needs.gate.outputs.sha }}');
  assert.strictEqual(checkout.with['fetch-depth'], 0);
});
