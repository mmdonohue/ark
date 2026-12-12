'use strict';

// ark export --all: one bundle per Ark, plus an index. Public Arks only,
// exported as a visitor would see them, unless private is asked for; then
// every Ark the caller can see, in full. Every bundle goes through
// dispatch('ark.export'), so each has its own capability check and ledger
// entry.

const fs = require('fs');
const path = require('path');

const INDEX = 'index.json';
const MAX_ARKS = 5000;

const fileFor = ark => `${(ark.slug || 'ark').replace(/[^a-z0-9-]/gi, '-').slice(0, 60)}-${ark.id.slice(0, 8)}.ark.bundle.json`;

// A public bundle that holds anything a visitor couldn't see is a bug in
// export; nothing from it is written.
function assertPublic(bundle) {
  const leaked = bundle.artifacts.filter(a => a.context?.visibility !== 'public');
  if (bundle.history.some(e => Object.keys(e.payload || {}).length)) leaked.push('history payloads');
  if (bundle.ledger.length) leaked.push('ledger summaries');
  if (bundle.media.some(m => Object.keys(m.metadata || {}).some(k => k !== 'representation_role'))) leaked.push('media metadata');
  if (leaked.length) {
    throw Object.assign(new Error(`public export of ${bundle.source.ark_id} holds ${leaked.length} thing(s) a visitor couldn't see`), { code: 'PUBLIC_EXPORT_LEAK' });
  }
}

// out must be new, empty, or an earlier export's folder (it has an index).
function prepareOut(out) {
  if (!out) throw Object.assign(new Error('--out <dir> is required (or use --dry-run)'), { code: 'OUT_REQUIRED' });
  if (fs.existsSync(out)) {
    const entries = fs.readdirSync(out);
    if (entries.length && !entries.includes(INDEX)) {
      throw Object.assign(new Error(`${out} isn't empty and isn't an earlier export`), { code: 'OUT_NOT_EMPTY' });
    }
  }
  fs.mkdirSync(out, { recursive: true });
}

async function exportAll({ dispatch, ctx, out = null, includePrivate = false, dryRun = false, log = () => {} }) {
  if (!dryRun) prepareOut(out);
  // artifact.list, not ark.list: ark.list returns at most 50. A full page
  // means there may be more than this reads, so nothing is exported.
  const { data } = await dispatch({ action: 'artifact.list', payload: { artifact_type: 'ark', limit: MAX_ARKS + 1 } }, ctx);
  if ((data.artifacts || []).length > MAX_ARKS) {
    throw Object.assign(new Error(`More than ${MAX_ARKS} Arks; export them in parts`), { code: 'TOO_MANY_ARKS' });
  }
  let arks = (data.artifacts || [])
    .filter(a => includePrivate || a.context?.visibility === 'public')
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  // As a real user (--user), only that user's Arks. An admin sees everyone's
  // Arks, but exporting someone else's would republish their work. A local
  // vessel's owner (no user id) owns the vessel.
  if (ctx.user_id != null) {
    log(`Checking which of ${arks.length} Ark${arks.length === 1 ? '' : 's'} are yours…`);
    const mine = [];
    for (const a of arks) {
      const { data: got } = await dispatch({ action: 'artifact.get', payload: { artifact_id: a.id } }, ctx);
      const owner = got.artifact.owner_id ?? got.artifact.created_by;
      if (owner != null && String(owner) === String(ctx.user_id)) mine.push(a);
    }
    arks = mine;
  }

  const scope = includePrivate ? 'owner' : 'public';
  const rows = [];
  const errors = [];
  log(`${arks.length} ${includePrivate ? '' : 'public '}Ark${arks.length === 1 ? '' : 's'} to export`);
  for (const [n, ark] of arks.entries()) {
    const publicOnly = !includePrivate;
    const started = Date.now();
    log(`[${n + 1}/${arks.length}] ${ark.title}…`);
    try {
      const { data: { bundle } } = await dispatch({ action: 'ark.export', payload: { ark_id: ark.id, public_only: publicOnly } }, ctx);
      if (publicOnly) assertPublic(bundle);
      const row = {
        ark_id: ark.id, title: ark.title, visibility: ark.context?.visibility || 'private',
        bundle_hash: bundle.bundle_hash, artifacts: bundle.artifacts.length, media: bundle.media.length,
        omitted: bundle.omitted, bytes: Buffer.byteLength(JSON.stringify(bundle)),
      };
      if (!dryRun) {
        row.file = fileFor(ark);
        fs.writeFileSync(path.join(out, row.file), JSON.stringify(bundle, null, 2));
      }
      rows.push(row);
      log(`        ${row.artifacts} artifact${row.artifacts === 1 ? '' : 's'}, ${(row.bytes / 1e6).toFixed(1)} MB, ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (err) {
      errors.push({ ark_id: ark.id, title: ark.title, code: err.code || 'EXPORT_FAILED', message: err.message });
      log(`  !!  ${ark.title}: ${err.message}`);
    }
  }

  const index = {
    format: 'ark-bundle-index/1', scope, exported_at: new Date().toISOString(),
    totals: {
      arks: rows.length, artifacts: rows.reduce((n, r) => n + r.artifacts, 0),
      media: rows.reduce((n, r) => n + r.media, 0), bytes: rows.reduce((n, r) => n + r.bytes, 0),
      omitted_artifacts: rows.reduce((n, r) => n + r.omitted.artifacts, 0), errors: errors.length,
    },
    arks: rows, errors,
  };
  if (!dryRun) fs.writeFileSync(path.join(out, INDEX), JSON.stringify(index, null, 2));
  return index;
}

module.exports = { exportAll, fileFor, MAX_ARKS };
