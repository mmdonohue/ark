'use strict';

// Public entry point for the ark/ package. Everything Seravanna's own
// backend needs from ARK — HTTP bridge (routes/action.js), startup
// (index.js) — comes through here, not by reaching into ark/'s internals
// directly. See ark/arks/*/ark.yaml for what "self-contained" buys: this
// package has no require() pointing outside its own tree except where an
// ark instance is explicitly documented as non-portable (cli/ark-dev.js).

const { bootstrap, getManifest } = require('./core/bootstrap');
const { dispatch, ACTION_REGISTRY, PCER_REGISTRY, _shapeEgress, _assertCapability } = require('./core/dispatch');
const ChainExecutor = require('./core/ChainExecutor');
const { _internals: bundleInternals } = require('./actions/ArkBundleActions');

// The ark-bundle/1 hashing rules, for a consumer that builds or checks
// bundles itself (MemTown serves collections as bundles): one definition,
// so a bundle made outside ARK verifies on ark.import unchanged.
const bundle = Object.freeze({
  FORMAT: bundleInternals.FORMAT,
  canonical: bundleInternals.canonical,
  contentHash: bundleInternals.contentHash,
  bundleHash: bundleInternals.bundleHash,
});

module.exports = {
  bootstrap,
  getManifest,
  dispatch,
  ACTION_REGISTRY,
  PCER_REGISTRY,
  _shapeEgress,
  _assertCapability,
  ChainExecutor,
  bundle,
};
