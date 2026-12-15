/** cactus: stub. The Cactus engine is not part of this build. */
const { makeUnavailableLoader } = require('./unavailable');

module.exports = makeUnavailableLoader(
  'cactus',
  'Needs the Cactus engine, which this version does not include.',
);
