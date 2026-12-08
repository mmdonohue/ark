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
        capabilities: { 'example.write': { min_rank: 100 } },
        actions: {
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
