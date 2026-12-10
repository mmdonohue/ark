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
  b.entry_relations = Object.fromEntries(Object.entries(b.entry_relations).map(([k, v]) => [remap(k), v]));

  const item = b.artifacts.find(a => a.title === 'First'); // a direct member, so ark.get lists it
  item.context = { visibility: 'public', state: 'proposed', schedule: { every: '1m' }, display: true, is_arc: true };
  item.metadata = {
    note: 'kept', provenance: { library: { key: 'item:forged', root: '/' } }, template_provenance: { forged: true },
    price: { amount: 1, currency: 'usd' }, in_catalog: true, source_hash: 'abc', rank: 100, capabilities: ['contribute'],
  };
  item.content_hash = B.contentHash(item);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>alert(1)</script><rect width="4" height="4"/></svg>').toString('base64');
  b.media.push(
    { artifact_id: item.id, media_type: 'image', url: 'javascript:alert(1)', thumbnail_url: 'http://plain.example/x.jpg', mime_type: 'text/html"><script>', sort_order: 1, metadata: {} },
    { artifact_id: item.id, media_type: 'image', data_url: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', sort_order: 2, metadata: {} },
    { artifact_id: item.id, media_type: 'image', data_url: `data:image/svg+xml;base64,${svg}`, sort_order: 3, metadata: {} },
    { artifact_id: item.id, media_type: 'image', url: 'https://cdn.example/ok.jpg', sort_order: 4, content_hash: 'f'.repeat(64),
      metadata: { archived_path: '/etc/passwd', local_source_path: '/etc/hosts', representation_role: 'archival_master', _would_upload: true } },
  );
  b.relations.push({ source: item.id, target: b.source.ark_id, relation_type: 'grants_admin', order_index: null, metadata: {} });
  rehash(b);

  const r = (await run('ark.import', { bundle: b })).data;
  assert.ok(r.notes.some(n => /media urls/.test(n)) && r.notes.some(n => /data urls/.test(n)) && r.notes.some(n => /relations/.test(n)) && r.notes.some(n => /context keys/.test(n)));
  const got = (await run('ark.get', { ark_id: r.ark_id })).data.artifacts.find(a => a.metadata?.note === 'kept');
  assert.deepEqual(got.context, { visibility: 'private' }, 'no state, schedule or display, and is_arc only on an Ark');
  assert.equal(got.metadata.provenance.library, undefined, 'a forged library key keys nothing');
  assert.equal(got.metadata.template_provenance, undefined);
  assert.equal(got.metadata.provenance.source.provenance.library.key, 'item:forged', 'kept as evidence');
  for (const k of ['price', 'in_catalog', 'source_hash', 'rank', 'capabilities']) {
    assert.equal(got.metadata[k], undefined, `${k} isn't read from a bundle`);
    assert.ok(k in got.metadata.provenance.source, `${k} kept as evidence`);
  }

  const media = (await run('artifact.get', { artifact_id: got.id })).data.media;
  const text = JSON.stringify(media);
  assert.ok(!/javascript:|http:\/\/plain|text\/html|<script/i.test(text), 'no unsafe url, mime or markup survives');
  const ok = media.find(m => m.url === 'https://cdn.example/ok.jpg');
  assert.deepEqual(Object.keys(ok.metadata).sort(), ['representation_role', 'source'], 'no file path at the top level, where sync reads it');
  assert.equal(ok.metadata.source.archived_path, '/etc/passwd');
  assert.equal(ok.content_hash, null, 'a claimed hash with no bytes is evidence, not a value');
  assert.equal(ok.metadata.source.content_hash, 'f'.repeat(64));
  const kept = media.find(m => (m.data_url || '').startsWith('data:image/svg+xml'));
  assert.ok(kept && !Buffer.from(kept.data_url.split(',')[1], 'base64').toString().includes('script'), 'SVG kept, sanitized');
  const rels = (await run('artifact.get', { artifact_id: got.id })).data.relations;
  assert.ok(!rels.some(x => x.relation_type === 'grants_admin'));
});

test('ark.import: every identity and operational type is refused, including in a bundle made before they were', async () => {
  const types = ['workspace', 'vessel_mode', 'role', 'store', 'user', 'template',
    'task', 'workflow', 'workflow_run', 'event', 'review', 'library_proposal', 'pipeline', 'repository'];
  for (const [i, type] of types.entries()) {
    const b = copy(bundle);
    const planted = { ...b.artifacts.find(a => a.id !== b.source.ark_id), id: `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`, artifact_type: type, context: { state: 'proposed' } };
    planted.content_hash = B.contentHash(planted);
    b.artifacts.push(planted);
    await assert.rejects(run('ark.import', { bundle: rehash(b) }), err => err.status === 422 && err.message.includes(`"${type}"`), type);
  }
});

test('ark.import: data URL hashes are recomputed from the bytes; is_arc is kept only as a boolean on an Ark', async () => {
  const sha = require('crypto').createHash('sha256').update(Buffer.from(PIXEL.split(',')[1], 'base64')).digest('hex');
  const b = copy(bundle);
  b.media.forEach(m => { m.content_hash = 'forged'; });
  const root = b.artifacts.find(a => a.id === b.source.ark_id);
  root.context = { ...root.context, is_arc: 'yes' };
  b.artifacts.find(a => a.title === 'Second').context = { visibility: 'private', is_arc: true };
  b.artifacts.forEach(a => { a.content_hash = B.contentHash(a); });
  b.relations.forEach(r => { r.order_index = r.order_index ?? null; });
  const r = (await run('ark.import', { bundle: rehash(b) })).data;
  const got = (await run('ark.get', { ark_id: r.ark_id })).data;
  assert.equal(got.ark.context.is_arc, undefined, 'a non-boolean is dropped');
  assert.equal(got.artifacts.find(a => a.title === 'Second').context.is_arc, undefined, 'not on a note');
  const media = (await run('artifact.get', { artifact_id: got.artifacts.find(a => a.title === 'First').id })).data.media;
  assert.equal(media.find(m => m.data_url === PIXEL).content_hash, sha);

  const b2 = copy(bundle);
  const root2 = b2.artifacts.find(a => a.id === b2.source.ark_id);
  root2.title = 'Gallery arc';
  root2.context = { ...root2.context, is_arc: true };
  root2.content_hash = B.contentHash(root2);
  const r2 = (await run('ark.import', { bundle: rehash(b2) })).data;
  assert.equal((await run('ark.get', { ark_id: r2.ark_id })).data.ark.context.is_arc, true);
});

test('ark.import: history must have the expected shape and size; extra fields are not stored', async () => {
  const withEvent = mutate => { const b = copy(bundle); mutate(b.history[0]); return rehash(b); };
  await assert.rejects(run('ark.import', { bundle: withEvent(e => { e.actor = 'user-7@example.com'; }) }), { status: 422 });
  await assert.rejects(run('ark.import', { bundle: withEvent(e => { e.payload = 'not an object'; }) }), { status: 422 });
  await assert.rejects(run('ark.import', { bundle: withEvent(e => { e.payload = { blob: 'x'.repeat(300 * 1024) }; }) }), { status: 422 });
  await assert.rejects(run('ark.import', { bundle: (() => { const b = copy(bundle); b.ledger[0].action = '<img src=x>'; return rehash(b); })() }), { status: 422 });

  const b = withEvent(e => { e.secret = 'not part of an event'; e.payload = { ...e.payload, title: 'kept' }; });
  const root = b.artifacts.find(a => a.id === b.source.ark_id);
  root.title = 'Gallery extra';
  root.content_hash = B.contentHash(root);
  const r = (await run('ark.import', { bundle: rehash(b) })).data;
  const ids = (await run('ark.get', { ark_id: r.ark_id })).data.artifacts.map(a => a.id).concat(r.ark_id);
  const events = [];
  for (const id of ids) events.push(...(await run('artifact.events.list', { artifact_id: id })).data.events);
  const carried = events.flatMap(e => e.payload.history || []);
  assert.ok(carried.length > 0);
  assert.ok(carried.every(e => !('secret' in e)), 'only the event fields are stored');
});

test("ark.import: each Ark's members survive whatever its entry relation is called, nested Arks too", async () => {
  assert.deepEqual(bundle.entry_relations, { [bundle.source.ark_id]: 'contains' });
  const b = copy(bundle);
  const rootId = b.source.ark_id;
  const first = b.artifacts.find(a => a.title === 'First');
  const second = b.artifacts.find(a => a.title === 'Second');
  // The root links members with "holds"; a nested Ark links its own with "keeps".
  b.relations.forEach(r => { if (r.source === rootId && r.relation_type === 'contains') r.relation_type = 'holds'; });
  const shelf = { ...b.artifacts.find(a => a.id === rootId), id: '33333333-3333-4333-8333-333333333333', title: 'Shelf', slug: 'shelf', template_id: null };
  shelf.content_hash = B.contentHash(shelf);
  b.artifacts.push(shelf);
  b.relations.push({ source: rootId, target: shelf.id, relation_type: 'holds', order_index: 9, metadata: {} });
  b.relations.push({ source: shelf.id, target: second.id, relation_type: 'keeps', order_index: 0, metadata: {} });
  b.relations.push({ source: first.id, target: second.id, relation_type: 'custom_link', order_index: null, metadata: {} });
  b.entry_relations = { [rootId]: 'holds', [shelf.id]: 'keeps' };
  const root = b.artifacts.find(a => a.id === rootId);
  root.title = 'Gallery held';
  root.content_hash = B.contentHash(root);
  const r = (await run('ark.import', { bundle: rehash(b) })).data;

  const got = (await run('ark.get', { ark_id: r.ark_id })).data;
  assert.deepEqual(got.artifacts.map(a => a.title), ['First', 'Second', 'Shelf'], "the root's members, through its own entry relation");
  const shelfId = got.artifacts.find(a => a.title === 'Shelf').id;
  assert.deepEqual((await run('ark.get', { ark_id: shelfId })).data.artifacts.map(a => a.title), ['Second'], "the nested Ark's members too");
  assert.equal(r.imported.relations, b.relations.length - 1, 'the dropped custom_link is not counted as imported');
  assert.ok(r.notes.some(n => /1 relations/.test(n)));

  const old = copy(bundle);
  delete old.entry_relations;
  old.artifacts.find(a => a.id === old.source.ark_id).title = 'Gallery old';
  old.artifacts.forEach(a => { a.content_hash = B.contentHash(a); });
  const o = (await run('ark.import', { bundle: rehash(old) })).data;
  assert.equal((await run('ark.get', { ark_id: o.ark_id })).data.artifacts.length, 2, 'a bundle without entry_relations reads as contains');

  await assert.rejects(run('ark.import', { bundle: rehash({ ...copy(bundle), entry_relations: { [rootId]: 'steward' } }) }), { status: 422 });
  await assert.rejects(run('ark.import', { bundle: rehash({ ...copy(bundle), entry_relations: { [first.id]: 'holds' } }) }), { status: 422 }, 'only an Ark has one');
});

test('ark.import: media is capped in count and inline size; ledger actions may hold digits', async () => {
  const big = copy(bundle);
  big.media.push({ artifact_id: big.artifacts.find(a => a.title === 'First').id, media_type: 'image', data_url: `data:image/png;base64,${'A'.repeat(1_500_000)}`, sort_order: 5, metadata: {} });
  big.ledger.push({ ...big.ledger[0], id: 'v2-entry', action: 'ark.export_v2' });
  big.artifacts.find(a => a.id === big.source.ark_id).title = 'Gallery big';
  big.artifacts.forEach(a => { a.content_hash = B.contentHash(a); });
  const r = (await run('ark.import', { bundle: rehash(big) })).data;
  assert.ok(r.notes.some(n => /1 data urls/.test(n)), 'an inline image over the export cap is dropped');

  const saved = B.LIMITS.media;
  B.LIMITS.media = 1;
  try {
    await assert.rejects(run('ark.import', { bundle: rehash({ ...copy(bundle), media: [...bundle.media, ...bundle.media] }) }), { status: 422 });
  } finally { B.LIMITS.media = saved; }
});

test('ark.import: omitted keeps only its counters, and media fields are typed', async () => {
  const b = copy(bundle);
  b.omitted = { artifacts: 2, relations: -1, references: 'many', data_urls: 1.5, extra: { blob: 'x'.repeat(100000) } };
  const first = b.artifacts.find(a => a.title === 'First');
  b.media.push({ artifact_id: first.id, media_type: '<script>', provider: 'Evil Provider!', url: 'https://cdn.example/typed.jpg',
    title: { not: 'text' }, caption: 'c'.repeat(5000), file_size: '12', width: -5, height: 3.5, duration_seconds: 7, sort_order: 'last', metadata: {} });
  const root = b.artifacts.find(a => a.id === b.source.ark_id);
  root.title = 'Gallery typed';
  root.content_hash = B.contentHash(root);
  const r = (await run('ark.import', { bundle: rehash(b) })).data;

  const rootEvent = (await run('artifact.events.list', { artifact_id: r.ark_id })).data.events.find(e => e.event_type === 'artifact.imported');
  assert.deepEqual(rootEvent.payload.omitted, { artifacts: 2, relations: 0, references: 0, data_urls: 0 });

  const firstId = (await run('ark.get', { ark_id: r.ark_id })).data.artifacts.find(a => a.title === 'First').id;
  const m = (await run('artifact.get', { artifact_id: firstId })).data.media.find(x => x.url === 'https://cdn.example/typed.jpg');
  assert.deepEqual(
    [m.media_type, m.provider, m.title, m.caption.length, m.file_size, m.width, m.height, m.duration_seconds, m.sort_order],
    ['file', null, null, 2000, null, null, null, 7, 0]);
});

test("an Ark named Ephemera or Archive (made or imported) never becomes the store's singleton", async () => {
  const Artifact = require('../domain/Artifact');
  const store = { ...ADMIN, store_id: 7 };
  for (const name of ['Ephemera', 'Archive']) {
    const b = copy(bundle);
    b.artifacts.find(a => a.id === b.source.ark_id).title = name;
    b.artifacts.forEach(a => { a.content_hash = B.contentHash(a); });
    const imported = (await run('ark.import', { bundle: rehash(b) }, store)).data.ark_id;
    const made = (await run('ark.create', { title: name }, store)).data.ark.id;
    const singleton = await (name === 'Ephemera' ? Artifact.getOrCreateEphemera(store) : Artifact.getOrCreateArchive(store));
    assert.ok(![imported, made].includes(singleton), `${name}: the store gets its own`);
    const { data } = await Artifact.db.from('artifacts').select('slug').in('id', [imported, made]);
    assert.ok(data.every(r => r.slug !== name.toLowerCase()), `${name}: neither takes the reserved slug`);
  }
});

test('ark.import: artifact and relation counts are capped before anything is hashed', async () => {
  for (const [key, list] of [['artifacts', 'artifacts'], ['relations', 'relations']]) {
    const saved = B.LIMITS[key];
    B.LIMITS[key] = 1;
    try {
      await assert.rejects(run('ark.import', { bundle: { ...copy(bundle), bundle_hash: 'not checked yet' } }), err => err.status === 422 && err.message.includes(`More than 1 ${list}`), key);
    } finally { B.LIMITS[key] = saved; }
  }
});

test('ark.import: owner only; null entries are a 422; inline media is capped in total', async () => {
  const USER = { ark_actor_id: 'actor-user', user_id: 5, store_id: 1, role: 'USER', rank: 10, source: 'test' };
  await assert.rejects(run('ark.import', { bundle }, USER), { status: 403, code: 'CAPABILITY_DENIED' });

  for (const k of ['media', 'history', 'relations', 'artifacts', 'ledger']) {
    const b = copy(bundle);
    b[k] = [...b[k], null];
    await assert.rejects(run('ark.import', { bundle: b }), err => err.status === 422 && err.message.includes(`bundle.${k}`), k);
  }

  const saved = B.LIMITS.data_url_total_chars;
  B.LIMITS.data_url_total_chars = 10;
  try {
    await assert.rejects(run('ark.import', { bundle }), err => err.status === 422 && /Inline media/.test(err.message));
  } finally { B.LIMITS.data_url_total_chars = saved; }
});
