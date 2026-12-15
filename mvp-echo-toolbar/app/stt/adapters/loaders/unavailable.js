/**
 * Stub factory for loaders whose runtime is not in this build.
 *
 * A stub is the second line of defence: the catalog already refuses to select
 * an unavailable row, but a saved id whose row was demoted later stays
 * selected (C3) and must fail honestly. A stub never spawns, never fetches,
 * never reads the audio and never touches the model store, and it never
 * throws.
 */

/** The message every unavailable path shows. The row's own text wins when present. */
function unavailableMessage(row, reason) {
  return `unavailable: ${(row && row.statusReason) || reason}`;
}

/**
 * @param {string} name    loader name (matches the registry `loader` field)
 * @param {string} reason  why this build cannot run it
 */
function makeUnavailableLoader(name, reason) {
  return {
    name,
    runtime: false,
    reason,
    requiredArgs: [],

    buildArgs(ctx = {}) {
      return { ok: false, code: 'loader-unavailable', error: unavailableMessage(ctx.row, reason) };
    },

    async transcribe(_audioPath, ctx = {}) {
      return { success: false, text: '', error: unavailableMessage(ctx.row, reason), code: 'loader-unavailable' };
    },

    async isAvailable() {
      return false;
    },

    async getHealth(ctx = {}) {
      return {
        gpu: null,
        model: (ctx.row && ctx.row.id) || null,
        status: 'unavailable',
        reason: (ctx.row && ctx.row.statusReason) || reason,
      };
    },
  };
}

module.exports = { makeUnavailableLoader, unavailableMessage };
