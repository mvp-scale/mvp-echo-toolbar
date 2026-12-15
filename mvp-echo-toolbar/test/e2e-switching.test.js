/**
 * Switching e2e, the matrix (switching-plan section 3a): from each starting
 * selection (CPU, GPU, remote) to each of the 12 registry rows and the remote
 * model, plus fault variants, through the REAL registry / installer / model-ipc /
 * engine-manager / adapters / persistence in a temp userData, with fakes only at
 * the edges (testkit/fake-*.js). One test per (assertion, cell); the cell runs once.
 *
 * Assertions A1-A5 and A9 live here; A6-A8 and the harness self-tests in
 * test/e2e-switching-scenarios.test.js. Cells expected to fail today are listed in
 * test/fixtures/e2e-known-red.json (see testkit/fake-switching-checks.js).
 */
const { describe, test } = require('node:test');
const assert = require('node:assert');

const { cells, runCell, CELL_CHECKS, knownRed, SHOW_RED } = require('../testkit/fake-switching-checks');

for (const [S, T, fault] of cells()) {
  describe(`${S} -> ${T}${fault === 'none' ? '' : ` [fault: ${fault}]`}`, () => {
    let pending;
    const result = () => { pending = pending || runCell(S, T, fault); return pending; };
    for (const [id, check] of Object.entries(CELL_CHECKS)) {
      const red = knownRed(id, S, T, fault);
      const name = `${id} ${S} -> ${T}${fault === 'none' ? '' : ` [${fault}]`}${red ? ` [known-red: needs ${red.needs}]` : ''}`;
      test(name, async () => {
        const violations = check(await result());
        if (SHOW_RED && violations.length) console.log(`RED ${name}\n   - ${violations.join('\n   - ')}`);
        if (red) {
          assert.ok(violations.length > 0, `now passing: delete the matching entry (${red.needs}) from test/fixtures/e2e-known-red.json`);
        } else {
          assert.deepStrictEqual(violations, [], violations.join('; '));
        }
      });
    }
  });
}
