'use strict';

// A public Ark shows a viewer below rank 100 only its public artifacts:
// members, their children, published_to targets, graph neighbors, list
// counts, and likes. Run through dispatch() on a throwaway sqlite vessel.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { bootstrap, _reset } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');

const TMP    = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-visibility-test-'));
const ADMIN  = { ark_actor_id: 'actor-admin', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
const READER = { ark_actor_id: 'actor-reader', user_id: 2, store_id: 1, role: 'USER', rank: 10, source: 'test' };
const GUEST  = { ark_actor_id: 'actor-guest', store_id: 1, role: 'GUEST', rank: 0, source: 'test' };
const run = (action, payload = {}, ctx = ADMIN) => dispatch({ action, payload }, ctx);

const ids = {};
before(async () => {
  _reset();
  await bootstrap({ db: { driver: 'sqlite', path: path.join(TMP, 'visibility.sqlite') } });
  const note = async (title, visibility) =>
    (await run('artifact.create', { artifact_type: 'note', title, body: title, visibility, skip_default_placement: true })).data.artifact.id;

  ids.ark       = (await run('ark.create', { title: 'Gallery', visibility: 'public' })).data.ark.id;
  ids.privArk   = (await run('ark.create', { title: 'Private copy', visibility: 'private' })).data.ark.id;
  ids.pubArk    = (await run('ark.create', { title: 'Public copy', visibility: 'public' })).data.ark.id;
  ids.shown     = await note('Shown', 'public');
  ids.hidden    = await note('Hidden', 'private');
  ids.childPub  = await note('Child public', 'public');
  ids.childPriv = await note('Child private', 'private');

  for (const id of [ids.shown, ids.hidden]) await run('ark.add_artifact', { ark_id: ids.ark, artifact_id: id });
  await run('artifact.relate', { source_id: ids.shown, target_id: ids.childPub, relation_type: 'contains', order_index: 0 });
  await run('artifact.relate', { source_id: ids.shown, target_id: ids.childPriv, relation_type: 'contains', order_index: 1 });
  for (const target of [ids.privArk, ids.pubArk]) await run('artifact.relate', { source_id: ids.ark, target_id: target, relation_type: 'published_to' });
});

test('ark.get: below rank 100, private members, children and published copies are left out', async () => {
  for (const ctx of [READER, GUEST]) {
    const { data } = await run('ark.get', { ark_id: ids.ark }, ctx);
    assert.deepEqual(data.artifacts.map(a => a.id), [ids.shown], ctx.role);
    assert.deepEqual(data.artifacts[0].children.map(c => c.id), [ids.childPub], ctx.role);
    assert.deepEqual(data.published.map(p => p.id), [ids.pubArk], ctx.role);
  }
  const { data } = await run('ark.get', { ark_id: ids.ark }, ADMIN);
  assert.deepEqual(data.artifacts.map(a => a.id).sort(), [ids.shown, ids.hidden].sort(), 'rank 100 sees every member');
  assert.equal(data.artifacts.find(a => a.id === ids.shown).children.length, 2);
  assert.equal(data.published.length, 2);
});

test('ark.list counts only the members the viewer can see', async () => {
  const count = async ctx => (await run('ark.list', {}, ctx)).data.arks.find(a => a.id === ids.ark).artifact_count;
  assert.equal(await count(READER), 1);
  assert.equal(await count(ADMIN), 2);
});

test('ark.graph: a hidden neighbor and its edges are left out', async () => {
  const { data } = await run('ark.graph', { ark_id: ids.ark }, READER);
  const nodeIds = new Set(data.nodes.map(n => n.id));
  for (const id of [ids.hidden, ids.childPriv, ids.privArk]) assert.ok(!nodeIds.has(id), 'hidden node');
  for (const e of data.edges) assert.ok(nodeIds.has(e.source) && nodeIds.has(e.target), 'edge between shown nodes');
  const all = await run('ark.graph', { ark_id: ids.ark }, ADMIN);
  assert.ok(all.data.nodes.some(n => n.id === ids.hidden));
});

test('artifact.like: a private artifact answers 404 below rank 100', async () => {
  await assert.rejects(run('artifact.like', { artifact_id: ids.hidden, client_id: 'c1', liked: true }, GUEST), { status: 404 });
  const ok = await run('artifact.like', { artifact_id: ids.shown, client_id: 'c1', liked: true }, GUEST);
  assert.equal(ok.ok, true);
});

test('ark.set_member_visibility: one call opens a gallery, members and their children', async () => {
  const ark = (await run('ark.create', { title: 'Opening', visibility: 'public' })).data.ark.id;
  const note = async (title, ctx = ADMIN) =>
    (await run('artifact.create', { artifact_type: 'note', title, body: title, skip_default_placement: true }, ctx)).data.artifact.id;
  const member = await note('Member');
  const child = await note('Child');
  await run('ark.add_artifact', { ark_id: ark, artifact_id: member });
  await run('artifact.relate', { source_id: member, target_id: child, relation_type: 'contains' });
  assert.equal((await run('ark.get', { ark_id: ark }, GUEST)).data.artifacts.length, 0, 'private by default');

  const r = await run('ark.set_member_visibility', { ark_id: ark, visibility: 'public' });
  assert.deepEqual(r.data.changed.sort(), [member, child].sort());
  const seen = (await run('ark.get', { ark_id: ark }, GUEST)).data.artifacts;
  assert.deepEqual(seen.map(a => a.id), [member]);
  assert.deepEqual(seen[0].children.map(c => c.id), [child]);

  assert.deepEqual((await run('ark.set_member_visibility', { ark_id: ark, visibility: 'public' })).data.changed, [], 'nothing left to change');
  await run('ark.set_member_visibility', { ark_id: ark, visibility: 'private' });
  assert.equal((await run('ark.get', { ark_id: ark }, GUEST)).data.artifacts.length, 0, 'and back');

  await assert.rejects(run('ark.set_member_visibility', { ark_id: ark, visibility: 'public' }, READER), { status: 403, code: 'NOT_OWNER' });
  await assert.rejects(run('ark.set_member_visibility', { ark_id: ark, visibility: 'open' }), { status: 400 });
});

test("ark.set_member_visibility: below rank 100, someone else's items are skipped", async () => {
  const ark = (await run('ark.create', { title: "Reader's", visibility: 'public' }, READER)).data.ark.id;
  const mine = (await run('artifact.create', { artifact_type: 'note', title: 'Mine', body: 'm', skip_default_placement: true }, READER)).data.artifact.id;
  const theirs = (await run('artifact.create', { artifact_type: 'note', title: 'Theirs', body: 't', skip_default_placement: true })).data.artifact.id;
  for (const id of [mine, theirs]) await run('ark.add_artifact', { ark_id: ark, artifact_id: id }, READER);
  const r = await run('ark.set_member_visibility', { ark_id: ark, visibility: 'public' }, READER);
  assert.deepEqual(r.data.changed, [mine]);
  assert.deepEqual(r.data.skipped, [theirs]);
});

test('ark.set_member_visibility: a protected member is skipped before anything is written', async () => {
  const Artifact = require('../domain/Artifact');
  const ark = (await run('ark.create', { title: 'With a workspace', visibility: 'public' })).data.ark.id;
  const note = (await run('artifact.create', { artifact_type: 'note', title: 'Note', body: 'n', skip_default_placement: true })).data.artifact.id;
  const ins = await Artifact.db.from('artifacts').insert([{ store_id: 1, artifact_type: 'workspace', title: 'ws', owner_id: 1, created_by: 1, context: { visibility: 'private' } }]).select('id');
  const workspace = ins.data[0].id;
  for (const id of [workspace, note]) await run('ark.add_artifact', { ark_id: ark, artifact_id: id });

  const r = await run('ark.set_member_visibility', { ark_id: ark, visibility: 'public' });
  assert.deepEqual(r.data.changed, [note]);
  assert.deepEqual(r.data.skipped, [workspace]);
  const { data } = await Artifact.db.from('artifacts').select('context').eq('id', workspace).single();
  assert.equal(data.context.visibility, 'private', 'the workspace is untouched');
});

test("below rank 100, an Ark's owner still sees their own private items in it", async () => {
  const ark = (await run('ark.create', { title: 'Mine, public', visibility: 'public' }, READER)).data.ark.id;
  const mine = (await run('artifact.create', { artifact_type: 'note', title: 'My draft', body: 'd', skip_default_placement: true }, READER)).data.artifact.id;
  const theirs = (await run('artifact.create', { artifact_type: 'note', title: 'Admin draft', body: 'a', skip_default_placement: true })).data.artifact.id;
  for (const id of [mine, theirs]) await run('ark.add_artifact', { ark_id: ark, artifact_id: id }, READER);

  assert.deepEqual((await run('ark.get', { ark_id: ark }, READER)).data.artifacts.map(a => a.id), [mine], 'their own, not the admin\'s');
  assert.equal((await run('ark.list', {}, READER)).data.arks.find(a => a.id === ark).artifact_count, 1);
  const nodes = (await run('ark.graph', { ark_id: ark }, READER)).data.nodes.map(n => n.id);
  assert.ok(nodes.includes(mine) && !nodes.includes(theirs));
  assert.equal((await run('artifact.like', { artifact_id: mine, client_id: 'c2', liked: true }, READER)).ok, true);

  assert.deepEqual((await run('ark.get', { ark_id: ark }, GUEST)).data.artifacts, [], 'a visitor sees neither');
  const other = { ...READER, ark_actor_id: 'actor-other', user_id: 3 };
  assert.deepEqual((await run('ark.get', { ark_id: ark }, other)).data.artifacts, [], 'nor does another user');
});

test('below rank 100, a user opens, lists, finds and manages their own private Ark', async () => {
  const other = { ...READER, ark_actor_id: 'actor-other', user_id: 3 };
  const ark = (await run('ark.create', { title: 'Reader private ark', visibility: 'private' }, READER)).data.ark.id;
  const item = (await run('artifact.create', { artifact_type: 'note', title: 'Zebrafinch notes', body: 'z', skip_default_placement: true }, READER)).data.artifact.id;
  await run('ark.add_artifact', { ark_id: ark, artifact_id: item }, READER);

  const got = (await run('ark.get', { ark_id: ark }, READER)).data;
  assert.equal(got.ark.id, ark);
  assert.notEqual(got.restricted, true);
  assert.deepEqual(got.artifacts.map(a => a.id), [item]);
  const listed = (await run('ark.list', {}, READER)).data.arks.find(a => a.id === ark);
  assert.ok(listed && listed.restricted === false && listed.artifact_count === 1, 'listed as theirs, not a locked card');
  assert.equal((await run('artifact.get', { artifact_id: item }, READER)).data.artifact.id, item);
  assert.ok((await run('artifact.search', { q: 'Zebrafinch' }, READER)).data.artifacts.some(a => a.id === item));
  assert.equal((await run('ark.update', { ark_id: ark, title: 'Renamed' }, READER)).ok, true);
  assert.equal((await run('ark.set_member_visibility', { ark_id: ark, visibility: 'public' }, READER)).data.changed[0], item);

  await assert.rejects(run('ark.get', { ark_id: ark }, other), { status: 404 }, 'another user gets nothing');
  await assert.rejects(run('ark.get', { ark_id: ark }, GUEST), { status: 404 });
  assert.ok(!(await run('ark.list', {}, other)).data.arks.some(a => a.id === ark));
  assert.ok(!(await run('artifact.search', { q: 'Renamed' }, other)).data.artifacts.some(a => a.id === ark));
});

test("artifact.get: a public artifact's links, children and events don't disclose private ones", async () => {
  const privArk = (await run('ark.create', { title: 'Private home', visibility: 'private' })).data.ark.id;
  const pub = (await run('artifact.create', { artifact_type: 'note', title: 'Public', body: 'p', visibility: 'public', ark_id: privArk })).data.artifact.id;
  const shownChild = (await run('artifact.create', { artifact_type: 'note', title: 'Shown child', body: 's', visibility: 'public', skip_default_placement: true })).data.artifact.id;
  const hiddenChild = (await run('artifact.create', { artifact_type: 'note', title: 'Hidden child', body: 'h', skip_default_placement: true })).data.artifact.id;
  await run('artifact.relate', { source_id: pub, target_id: shownChild, relation_type: 'contains' });
  await run('artifact.relate', { source_id: pub, target_id: hiddenChild, relation_type: 'contains' });
  await run('artifact.relate', { source_id: pub, target_id: hiddenChild, relation_type: 'derived_from' });

  for (const ctx of [GUEST, READER]) {
    const { data } = await run('artifact.get', { artifact_id: pub }, ctx);
    const text = JSON.stringify(data);
    assert.ok(!text.includes(hiddenChild), `${ctx.role}: the hidden child's id appears nowhere`);
    assert.ok(!text.includes(privArk), `${ctx.role}: nor the private Ark it was placed in`);
    assert.deepEqual(data.children.map(c => c.id), [shownChild]);
    assert.deepEqual(data.relations.map(r => r.target_artifact_id), [shownChild]);
    const placed = data.events.find(e => e.event_type === 'artifact.created');
    assert.ok(placed, 'the event stays in the history');
    const listed = (await run('artifact.events.list', { artifact_id: pub }, ctx)).data.events;
    assert.ok(!JSON.stringify(listed).includes(privArk), `${ctx.role}: events.list too`);
  }
  const { data } = await run('artifact.get', { artifact_id: pub }, ADMIN);
  assert.equal(data.relations.length, 3);
  assert.equal(data.children.length, 2);
  assert.ok(JSON.stringify(data.events).includes(privArk), 'rank 100 sees the placement');
});
