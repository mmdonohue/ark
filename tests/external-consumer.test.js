'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('an external package consumer runs a governed host action', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-consumer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const modules = path.join(directory, 'node_modules');
  fs.mkdirSync(modules);
  fs.symlinkSync(path.resolve(__dirname, '..'), path.join(modules, 'ark'), 'junction');

  const app = path.join(directory, 'app.cjs');
  fs.writeFileSync(app, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const { bootstrap, dispatch } = require('ark');

    async function main() {
      assert.equal(fs.existsSync('consumer.sqlite'), false);
      await bootstrap({
        db: { driver: 'sqlite', path: 'consumer.sqlite' },
        capabilities: { 'example.write': { min_rank: 100 }, 'example.read': { min_rank: 10 } },
        actions: {
          // Three-part name, read by a non-owner: ARK's visibility filter
          // for them runs on SQLite.
          'example.records.list': {
            capability: 'example.read',
            async handler(ctx) {
              const result = await dispatch({ action: 'ark.list', payload: {} }, ctx);
              assert.equal(result.ok, true, JSON.stringify(result));
              return { data: { arks: result.data.arks.map(a => a.title) } };
            },
          },
          'example.record': {
            capability: 'example.write',
            async handler(ctx, payload) {
              const result = await dispatch({
                action: 'artifact.create',
                payload: { artifact_type: 'note', title: payload.title, skip_default_placement: true },
              }, ctx);
              assert.equal(result.ok, true, JSON.stringify(result));
              return { data: { artifact_id: result.data.artifact.id } };
            },
          },
        },
      });
      const owner = { ark_actor_id: 'consumer-owner', store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
      const input = { action: 'example.record', payload: { title: 'Outside ARK' } };
      await assert.rejects(
        dispatch(input, { ...owner, role: 'PARTNER', rank: 80 }),
        { status: 403 },
      );
      const recorded = await dispatch(input, owner);
      assert.equal(recorded.ok, true, JSON.stringify(recorded));
      const artifact = await dispatch({
        action: 'artifact.get', payload: { artifact_id: recorded.data.artifact_id },
      }, owner);
      assert.equal(artifact.data.artifact.title, 'Outside ARK');
      const ledger = await dispatch({
        action: 'ledger.get', payload: { ledger_id: recorded.meta.ledger_id },
      }, owner);
      assert.equal(ledger.data.ledger.action, 'example.record');

      await dispatch({ action: 'ark.create', payload: { title: 'Shared', visibility: 'public' } }, owner);
      await dispatch({ action: 'ark.create', payload: { title: 'Mine', visibility: 'private' } }, owner);
      const reader = { ...owner, ark_actor_id: 'consumer-reader', role: 'USER', rank: 10 };
      const listed = await dispatch({ action: 'example.records.list', payload: {} }, reader);
      assert.deepEqual(listed.data.arks, ['Shared'], 'a non-owner sees only public Arks');
      await assert.rejects(
        dispatch({ action: 'example.records.list', payload: {} }, { ...reader, role: 'GUEST', rank: 0 }),
        { status: 403 },
      );
    }

    main().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  `);
  assert.doesNotThrow(() => execFileSync(process.execPath, [app], {
    cwd: directory,
    stdio: 'pipe',
    timeout: 15_000,
  }));
});

test('an external consumer hashes a bundle with the same rules ark.import checks', () => {
  const { bundle } = require('..');
  const { _internals: B } = require('../actions/ArkBundleActions');
  assert.equal(bundle.FORMAT, 'ark-bundle/1');
  for (const k of ['canonical', 'contentHash', 'bundleHash']) assert.equal(bundle[k], B[k], k);
  assert.equal(bundle.canonical({ b: 1, a: [2, { d: 3, c: 4 }] }), bundle.canonical({ a: [2, { c: 4, d: 3 }], b: 1 }), 'key order does not matter');
  assert.throws(() => { bundle.bundleHash = null; }, TypeError, 'frozen');
});
