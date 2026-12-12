'use strict';

// artifact.search: a context value may be a list (any of), still under the
// caller's visibility rules, and one search returns up to 500 rows.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { bootstrap, _reset } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');

const TMP   = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-search-test-'));
const ADMIN = { ark_actor_id: 'actor-admin', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
const GUEST = { ark_actor_id: 'anonymous', store_id: 1, role: 'GUEST', rank: 0, source: 'test' };
const run = (action, payload, ctx = ADMIN) => dispatch({ action, payload }, ctx);
const titles = r => r.data.artifacts.map(a => a.title).sort();

before(async () => {
  _reset();
  await bootstrap({ db: { driver: 'sqlite', path: path.join(TMP, 'search.sqlite') } });
  const make = (title, group, visibility = 'public') =>
    run('artifact.create', { artifact_type: 'note', title, visibility, context: { group }, skip_default_placement: true });
  await make('A1', 'a'); await make('A2', 'a'); await make('B1', 'b'); await make('C1', 'c');
  await make('B secret', 'b', 'private');
});

test('a context list matches any of its values; a single value matches exactly', async () => {
  assert.deepEqual(titles(await run('artifact.search', { artifact_type: 'note', context: { group: ['a', 'b'] }, limit: 50 })), ['A1', 'A2', 'B secret', 'B1']);
  assert.deepEqual(titles(await run('artifact.search', { artifact_type: 'note', context: { group: 'c' } })), ['C1']);
  assert.deepEqual(titles(await run('artifact.search', { artifact_type: 'note', context: { group: ['a', 'a'] } })), ['A1', 'A2'], 'repeats are one value');
});

test('a list still goes through the caller visibility rules', async () => {
  assert.deepEqual(titles(await run('artifact.search', { artifact_type: 'note', context: { group: ['b', 'c'] } }, GUEST)), ['B1', 'C1']);
});

test('a list is 1 to 200 plain values', async () => {
  // From review on #109: postgrest-js doesn't escape " or \ in a listed value.
  for (const group of [[], Array.from({ length: 201 }, (_, i) => `g${i}`), [{ x: 1 }], [null], ['a"b'], ['a\\b'], ['ok', '"),or(x.eq.1']]) {
    await assert.rejects(run('artifact.search', { context: { group } }), { status: 400 }, JSON.stringify(group).slice(0, 40));
  }
  assert.equal((await run('artifact.search', { context: { group: Array.from({ length: 200 }, (_, i) => `g${i}`) } })).ok, true);
  assert.equal((await run('artifact.search', { context: { group: ['a,b', 'c(d)', 'b'] } })).ok, true, 'commas and parentheses are quoted, so they stay allowed');
});

test('one search returns up to 500 rows', async () => {
  const Artifact = require('../domain/Artifact');
  await Artifact.db.from('artifacts').insert(Array.from({ length: 520 }, (_, i) => ({
    store_id: 1, artifact_type: 'bulk', title: `bulk ${i}`, owner_id: 1, created_by: 1, context: { visibility: 'public' },
  })));
  assert.equal((await run('artifact.search', { artifact_type: 'bulk', limit: 1000 })).data.artifacts.length, 500);
  assert.equal((await run('artifact.search', { artifact_type: 'bulk' })).data.artifacts.length, 25, 'the default is unchanged');
});
