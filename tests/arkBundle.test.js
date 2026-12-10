'use strict';

// ark.export / ark.import: an Ark leaves one sqlite vessel as a bundle and
// arrives in another as a private copy with new ids, its history kept and
// nothing from outside it named.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { bootstrap, _reset } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');
const { _internals: B } = require('../actions/ArkBundleActions');

const TMP    = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-bundle-test-'));
const ADMIN  = { ark_actor_id: 'actor-admin', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
const READER = { ark_actor_id: 'actor-reader', user_id: 2, store_id: 1, role: 'USER', rank: 10, source: 'test' };
const GUEST  = { ark_actor_id: 'actor-guest', store_id: 1, role: 'GUEST', rank: 0, source: 'test' };
const run = (action, payload = {}, ctx = ADMIN) => dispatch({ action, payload }, ctx);
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const open = async name => { _reset(); await bootstrap({ db: { driver: 'sqlite', path: path.join(TMP, `${name}.sqlite`) } }); };
const rehash = b => { b.bundle_hash = B.bundleHash(b); return b; };
const copy = b => JSON.parse(JSON.stringify(b));

const src = {};
let bundle;
before(async () => {
  await open('source');
  const note = async (title, visibility, ctx = ADMIN) =>
    (await run('artifact.create', { artifact_type: 'note', title, body: `${title} body`, visibility, skip_default_placement: true }, ctx)).data.artifact.id;

  src.ark     = (await run('ark.create', { title: 'Gallery', visibility: 'public' })).data.ark.id;
  src.outside = (await run('ark.create', { title: 'Somewhere else', visibility: 'private' })).data.ark.id;
  src.first   = await note('First', 'public');
  src.second  = await note('Second', 'private');
  src.child   = await note('Child', 'public');
  src.stray   = await note('Stray', 'private');
  for (const id of [src.first, src.second]) await run('ark.add_artifact', { ark_id: src.ark, artifact_id: id });
  await run('artifact.relate', { source_id: src.first, target_id: src.child, relation_type: 'contains', order_index: 0 });
  await run('artifact.relate', { source_id: src.second, target_id: src.first, relation_type: 'derived_from' });
  await run('artifact.relate', { source_id: src.first, target_id: src.stray, relation_type: 'derived_from' });
  await run('artifact.relate', { source_id: src.ark, target_id: src.outside, relation_type: 'published_to' });
  await run('artifact.update', { artifact_id: src.first, body: 'First, revised', metadata: { note: `see ${src.stray}` } });
  // artifact.add_media uploads to storage, which a test vessel doesn't have;
  // an inline data_url row is what unmigrated media looks like.
  const Artifact = require('../domain/Artifact');
  await Artifact.db.from('artifact_media').insert([{ artifact_id: src.first, media_type: 'image', data_url: PIXEL, mime_type: 'image/png', status: 'active', sort_order: 0 }]);
  await run('artifact.like', { artifact_id: src.first, client_id: 'someone', liked: true }, GUEST);

  bundle = (await run('ark.export', { ark_id: src.ark })).data.bundle;
});

test('ark.export: the Ark, its members and their children, and nothing else', () => {
  assert.equal(bundle.format, 'ark-bundle/1');
  assert.deepEqual(bundle.artifacts.map(a => a.id).sort(), [src.ark, src.first, src.second, src.child].sort());
  const text = JSON.stringify(bundle);
  for (const id of [src.outside, src.stray]) assert.ok(!text.includes(id), 'an outside id appears nowhere');
  assert.ok(bundle.omitted.relations >= 2, 'the published_to and outside derived_from links are counted');
  assert.ok(bundle.omitted.references >= 1, 'the id in metadata is replaced and counted');
  assert.equal(bundle.artifacts.find(a => a.id === src.first).metadata.note, 'see [outside]');
  assert.ok(bundle.relations.some(r => r.source === src.second && r.target === src.first && r.relation_type === 'derived_from'));
});

test('ark.export: history keeps the change log, not likes, and no real actor ids', () => {
  const firstEvents = bundle.history.filter(e => e.artifact_id === src.first).map(e => e.event_type);
  assert.ok(firstEvents.includes('artifact.created') && firstEvents.includes('artifact.updated'));
  assert.ok(!firstEvents.includes('artifact.liked'), "someone else's like isn't the Ark's history");
  const updated = bundle.history.find(e => e.artifact_id === src.first && e.event_type === 'artifact.updated');
  assert.equal(updated.payload.values.body, 'First, revised');
  for (const e of bundle.history) assert.ok(e.actor === null || /^actor-\d+$/.test(e.actor));
});

test('ark.export: the ledger is summaries of writes only', () => {
  assert.ok(bundle.ledger.length > 0);
  for (const l of bundle.ledger) {
    assert.deepEqual(Object.keys(l).sort(), ['action', 'closed_at', 'id', 'opened_at', 'status']);
    assert.ok(!/\.(get|list|graph|export)$/.test(l.action), `${l.action} is a write`);
  }
  for (const action of ['ark.add_artifact', 'artifact.relate', 'artifact.update']) {
    assert.ok(bundle.ledger.some(l => l.action === action), action);
  }
});

test('ark.export: the same state gives the same hash', async () => {
  const again = (await run('ark.export', { ark_id: src.ark })).data.bundle;
  assert.equal(again.bundle_hash, bundle.bundle_hash);
});

test('ark.export: only the owner or an admin; never a guest', async () => {
  await assert.rejects(run('ark.export', { ark_id: src.ark }, READER), { status: 403, code: 'NOT_OWNER' });
  await assert.rejects(run('ark.export', { ark_id: src.ark }, GUEST), { status: 403, code: 'CAPABILITY_DENIED' });
});

test("ark.export below rank 100: the owner's bundle leaves out what they can't see", async () => {
  const ark = (await run('ark.create', { title: 'Reader shelf', visibility: 'private' }, READER)).data.ark.id;
  const mine = (await run('artifact.create', { artifact_type: 'note', title: 'Mine', body: 'm', skip_default_placement: true }, READER)).data.artifact.id;
  for (const id of [mine, src.second]) await run('ark.add_artifact', { ark_id: ark, artifact_id: id }, READER);
  const b = (await run('ark.export', { ark_id: ark }, READER)).data.bundle;
  assert.deepEqual(b.artifacts.map(a => a.id).sort(), [ark, mine].sort());
  assert.ok(!JSON.stringify(b).includes(src.second));
  assert.equal(b.omitted.artifacts, 1);
});

test('ark.import: a private copy with new ids, structure and history intact', async () => {
  await open('target');
  const r = (await run('ark.import', { bundle })).data;
  assert.equal(r.imported.artifacts, 4);
  const sourceIds = new Set(bundle.artifacts.map(a => a.id));
  assert.ok(!sourceIds.has(r.ark_id), 'new ids');

  const got = (await run('ark.get', { ark_id: r.ark_id })).data;
  assert.equal(got.ark.title, 'Gallery');
  assert.equal(got.ark.context.visibility, 'private');
  assert.deepEqual(got.artifacts.map(a => a.title), ['First', 'Second']);
  const first = got.artifacts.find(a => a.title === 'First');
  assert.equal(first.body, 'First, revised');
  assert.deepEqual(first.children.map(c => c.title), ['Child']);
  for (const a of got.artifacts) {
    assert.ok(!sourceIds.has(a.id));
    assert.equal(a.context.visibility, 'private', 'even what was public');
    assert.equal(a.metadata.provenance.import.bundle_hash, bundle.bundle_hash);
  }
  assert.equal(first.metadata.provenance.import.source_artifact_id, src.first);

  const full = (await run('artifact.get', { artifact_id: first.id })).data;
  assert.ok(full.media.some(m => m.data_url === PIXEL), 'inline media came along');
  const second = got.artifacts.find(a => a.title === 'Second');
  const secondRels = (await run('artifact.get', { artifact_id: second.id })).data.relations;
  assert.ok(secondRels.some(x => x.relation_type === 'derived_from' && x.target_artifact_id === first.id), 'relations point at the copies');

  const events = (await run('artifact.events.list', { artifact_id: first.id })).data.events;
  assert.deepEqual(events.map(e => e.event_type), ['artifact.imported'], 'history is carried, not replayed');
  const carried = events[0].payload.history.map(e => e.event_type);
  assert.ok(carried.includes('artifact.created') && carried.includes('artifact.updated'));
  const rootEvent = (await run('artifact.events.list', { artifact_id: r.ark_id })).data.events[0];
  assert.deepEqual(rootEvent.payload.ledger, bundle.ledger);

  assert.equal((await run('ark.get', { ark_id: r.ark_id }, GUEST).catch(e => e)).status, 404, 'a visitor sees nothing');
});

test('ark.import: the same bundle twice is one import', async () => {
  const before = (await run('ark.list', {})).data.arks.length;
  const r = (await run('ark.import', { bundle })).data;
  assert.equal(r.already_imported, true);
  assert.equal((await run('ark.list', {})).data.arks.length, before);
});

test("ark.import: the ledger pins the bundle by hash and doesn't copy it", async () => {
  const entries = (await run('ledger.list', { limit: 50 })).data.ledger.filter(l => l.action === 'ark.import');
  assert.ok(entries.length >= 1);
  for (const l of entries) {
    const full = (await run('ledger.get', { ledger_id: l.id })).data.ledger;
    assert.deepEqual(Object.keys(full.canonical_payload).sort(), ['bundle_hash', 'source_ark_id']);
  }
});

test('ark.import: a bundle that fails any check writes nothing', async () => {
  const count = async () => (await run('artifact.list', { limit: 500 })).data.artifacts.length;
  const start = await count();
  const cases = {
    'edited content': (() => { const b = copy(bundle); b.artifacts[0].title = 'Changed'; return rehash(b); })(),
    'wrong bundle hash': (() => { const b = copy(bundle); b.bundle_hash = 'sha256:00'; return b; })(),
    'outside relation': (() => { const b = copy(bundle); b.relations.push({ source: b.artifacts[0].id, target: '00000000-0000-0000-0000-000000000000', relation_type: 'contains', order_index: 0, metadata: {} }); return rehash(b); })(),
    'granting relation': (() => { const b = copy(bundle); b.relations.push({ source: b.artifacts[0].id, target: b.artifacts[1].id, relation_type: 'steward', order_index: null, metadata: { capabilities: ['contribute'] } }); return rehash(b); })(),
    'identity type': (() => {
      const b = copy(bundle);
      const role = { ...b.artifacts.find(a => a.id !== b.source.ark_id), id: '11111111-1111-1111-1111-111111111111', artifact_type: 'role' };
      role.content_hash = B.contentHash(role);
      b.artifacts.push(role);
      return rehash(b);
    })(),
    'not a bundle': { format: 'something-else' },
  };
  for (const [name, b] of Object.entries(cases)) {
    await assert.rejects(run('ark.import', { bundle: b }), { status: 422 }, name);
  }
  await assert.rejects(run('ark.import', {}), { status: 400 });
  assert.equal(await count(), start);
});

test('ark.import: a guest may not import', async () => {
  await assert.rejects(run('ark.import', { bundle }, GUEST), { status: 403, code: 'CAPABILITY_DENIED' });
});

// A bundle's hashes only show it wasn't damaged: anyone can recompute them.
// These are hand-made bundles with valid hashes and content nobody should keep.
test('ark.import: a hand-made bundle with valid hashes keeps only safe media, context, relations and provenance', async () => {
  const b = copy(bundle);
  b.source.ark_id = 'aaaaaaaa-0000-4000-8000-000000000001';
  const ids = new Map(b.artifacts.map((a, i) => [a.id, `aaaaaaaa-0000-4000-8000-00000000000${i + 1}`]));
  const remap = v => ids.get(v) || v;
  b.artifacts.forEach(a => { a.id = remap(a.id); });
  b.source.ark_id = remap(bundle.source.ark_id);
  b.relations.forEach(r => { r.source = remap(r.source); r.target = remap(r.target); });
  b.history.forEach(e => { e.artifact_id = remap(e.artifact_id); });
  b.media.forEach(m => { m.artifact_id = remap(m.artifact_id); });

  const item = b.artifacts.find(a => a.id !== b.source.ark_id);
  item.context = { visibility: 'public', state: 'proposed', schedule: { every: '1m' }, display: true, is_arc: true };
  item.metadata = { note: 'kept', provenance: { library: { key: 'item:forged', root: '/' } }, template_provenance: { forged: true } };
  item.content_hash = B.contentHash(item);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>alert(1)</script><rect width="4" height="4"/></svg>').toString('base64');
  b.media.push(
    { artifact_id: item.id, media_type: 'image', url: 'javascript:alert(1)', thumbnail_url: 'http://plain.example/x.jpg', mime_type: 'text/html"><script>', sort_order: 1, metadata: {} },
    { artifact_id: item.id, media_type: 'image', data_url: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', sort_order: 2, metadata: {} },
    { artifact_id: item.id, media_type: 'image', data_url: `data:image/svg+xml;base64,${svg}`, sort_order: 3, metadata: {} },
    { artifact_id: item.id, media_type: 'image', url: 'https://cdn.example/ok.jpg', sort_order: 4, metadata: {} },
  );
  b.relations.push({ source: item.id, target: b.source.ark_id, relation_type: 'grants_admin', order_index: null, metadata: {} });
  rehash(b);

  const r = (await run('ark.import', { bundle: b })).data;
  assert.ok(r.notes.some(n => /media urls/.test(n)) && r.notes.some(n => /data urls/.test(n)) && r.notes.some(n => /relations/.test(n)) && r.notes.some(n => /context keys/.test(n)));
  const got = (await run('ark.get', { ark_id: r.ark_id })).data.artifacts.find(a => a.metadata?.note === 'kept');
  assert.deepEqual(got.context, { visibility: 'private', is_arc: true }, 'no state, schedule or display');
  assert.equal(got.metadata.provenance.library, undefined, 'a forged library key keys nothing');
  assert.equal(got.metadata.template_provenance, undefined);
  assert.equal(got.metadata.provenance.source.provenance.library.key, 'item:forged', 'kept as evidence');

  const media = (await run('artifact.get', { artifact_id: got.id })).data.media;
  const text = JSON.stringify(media);
  assert.ok(!/javascript:|http:\/\/plain|text\/html|<script/i.test(text), 'no unsafe url, mime or markup survives');
  assert.ok(media.some(m => m.url === 'https://cdn.example/ok.jpg'));
  const kept = media.find(m => (m.data_url || '').startsWith('data:image/svg+xml'));
  assert.ok(kept && !Buffer.from(kept.data_url.split(',')[1], 'base64').toString().includes('script'), 'SVG kept, sanitized');
  const rels = (await run('artifact.get', { artifact_id: got.id })).data.relations;
  assert.ok(!rels.some(x => x.relation_type === 'grants_admin'));
});

test('ark.import: operational records (a task, a workflow) are refused, not imported', async () => {
  const b = copy(bundle);
  const task = { ...b.artifacts.find(a => a.id !== b.source.ark_id), id: '22222222-2222-4222-8222-222222222222', artifact_type: 'task', context: { state: 'proposed' } };
  task.content_hash = B.contentHash(task);
  b.artifacts.push(task);
  await assert.rejects(run('ark.import', { bundle: rehash(b) }), { status: 422, code: 'BUNDLE_INVALID' });
});
