'use strict';

// ark.export public_only and ark export --all: a public export holds only
// what a visitor could see, and a batch export covers the caller's own Arks.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { bootstrap, _reset } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');
const { exportAll } = require('../cli/exportAll');
const { _internals: B } = require('../actions/ArkBundleActions');

const TMP    = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-export-all-test-'));
const ADMIN  = { ark_actor_id: 'actor-admin', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
const OTHER  = { ark_actor_id: 'actor-other', user_id: 2, store_id: 1, role: 'USER', rank: 10, source: 'test' };
const run = (action, payload = {}, ctx = ADMIN) => dispatch({ action, payload }, ctx);

const ids = {};
before(async () => {
  _reset();
  await bootstrap({ db: { driver: 'sqlite', path: path.join(TMP, 'export-all.sqlite') } });
  const note = async (title, visibility, ctx = ADMIN) =>
    (await run('artifact.create', { artifact_type: 'note', title, body: title, visibility, skip_default_placement: true }, ctx)).data.artifact.id;

  ids.gallery    = (await run('ark.create', { title: 'Gallery', visibility: 'public' })).data.ark.id;
  ids.shown      = await note('Shown', 'public');
  ids.hidden     = await note('Hidden', 'private');
  ids.shownKid   = await note('Shown child', 'public');
  ids.hiddensKid = await note('Public child of a private member', 'public');
  for (const id of [ids.shown, ids.hidden]) await run('ark.add_artifact', { ark_id: ids.gallery, artifact_id: id });
  await run('artifact.relate', { source_id: ids.shown, target_id: ids.shownKid, relation_type: 'contains' });
  await run('artifact.relate', { source_id: ids.hidden, target_id: ids.hiddensKid, relation_type: 'contains' });
  await run('artifact.relate', { source_id: ids.shown, target_id: ids.hidden, relation_type: 'derived_from' });

  ids.drafts  = (await run('ark.create', { title: 'Drafts', visibility: 'private' })).data.ark.id;
  await run('ark.add_artifact', { ark_id: ids.drafts, artifact_id: await note('Draft', 'private') });
  ids.theirs  = (await run('ark.create', { title: 'Someone else', visibility: 'public' }, OTHER)).data.ark.id;
});

test('ark.export public_only: only what a visitor could see, and nothing named from the rest', async () => {
  const { bundle } = (await run('ark.export', { ark_id: ids.gallery, public_only: true })).data;
  assert.equal(bundle.scope, 'public');
  assert.deepEqual(bundle.artifacts.map(a => a.id).sort(), [ids.gallery, ids.shown, ids.shownKid].sort());
  const text = JSON.stringify(bundle);
  for (const id of [ids.hidden, ids.hiddensKid]) assert.ok(!text.includes(id), 'a private member, and a child reached only through it, appear nowhere');
  assert.ok(bundle.artifacts.every(a => a.context.visibility === 'public'));

  const full = (await run('ark.export', { ark_id: ids.gallery })).data.bundle;
  assert.equal(full.scope, 'owner');
  assert.equal(full.artifacts.length, 5);
  assert.notEqual(full.bundle_hash, bundle.bundle_hash);

  await assert.rejects(run('ark.export', { ark_id: ids.drafts, public_only: true }), { status: 409, code: 'ARK_NOT_PUBLIC' });
});

// From the production leak check: camera-card paths rode along in media
// metadata (local_source_path: /Volumes/LUMIX/DCIM/...).
test('ark.export public_only: media keeps its display role and nothing else from its metadata', async () => {
  const ark = (await run('ark.create', { title: 'Birds', visibility: 'public' })).data.ark.id;
  const photo = (await run('artifact.create', { artifact_type: 'photo', title: 'Heron', visibility: 'public', skip_default_placement: true })).data.artifact.id;
  await run('ark.add_artifact', { ark_id: ark, artifact_id: photo });
  const Artifact = require('../domain/Artifact');
  await Artifact.db.from('artifact_media').insert([
    { artifact_id: photo, media_type: 'image', url: 'https://cdn.example/heron.jpg', status: 'active', sort_order: 0,
      metadata: { local_source_path: '/Volumes/LUMIX/DCIM/103_PANA/P1030163.JPG', archived_path: '/Volumes/ARCHIVE/heron.tif', representation_role: 'working_representation', camera: 'DC-G9' } },
    { artifact_id: photo, media_type: 'image', url: 'https://cdn.example/heron-2.jpg', status: 'active', sort_order: 1,
      metadata: { local_source_path: '/Users/me/Pictures/heron-2.jpg', representation_role: 'made_up' } },
  ]);

  const pub = (await run('ark.export', { ark_id: ark, public_only: true })).data.bundle;
  assert.deepEqual(pub.media.map(m => m.metadata), [{ representation_role: 'working_representation' }, {}]);
  assert.ok(!JSON.stringify(pub).includes('/Volumes') && !JSON.stringify(pub).includes('/Users/'), 'no file path anywhere in a public bundle');
  assert.equal(B.bundleHash(pub), pub.bundle_hash);

  const owner = (await run('ark.export', { ark_id: ark })).data.bundle;
  assert.equal(owner.media[0].metadata.local_source_path, '/Volumes/LUMIX/DCIM/103_PANA/P1030163.JPG', "the owner's own export keeps it");

  const out = path.join(TMP, 'out-media-guard');
  const leaky = { ...pub, media: [{ ...pub.media[0], metadata: { local_source_path: '/Volumes/LUMIX/x.JPG' } }] };
  const fake = async (packet, ctx) => (packet.action === 'ark.export' ? { data: { bundle: leaky } } : dispatch(packet, ctx));
  const index = await exportAll({ dispatch: fake, ctx: ADMIN, out });
  assert.ok(index.errors.length && index.errors.every(e => e.code === 'PUBLIC_EXPORT_LEAK'), 'export --all refuses a public bundle carrying media metadata');
  assert.deepEqual(fs.readdirSync(out), ['index.json']);
  // Out of the fixture the export --all tests count.
  await run('ark.archive', { ark_id: ark });
});

test("a bundle's scope is covered by its hash", async () => {
  const { bundle } = (await run('ark.export', { ark_id: ids.gallery, public_only: true })).data;
  assert.equal(B.bundleHash(bundle), bundle.bundle_hash);
  assert.notEqual(B.bundleHash({ ...bundle, scope: 'owner' }), bundle.bundle_hash);
  await assert.rejects(run('ark.import', { bundle: { ...bundle, scope: 'owner' } }), { status: 422, code: 'BUNDLE_INVALID' });
});

test('export --all: public Arks the caller owns, one bundle each, plus an index', async () => {
  const out = path.join(TMP, 'out-public');
  const index = await exportAll({ dispatch, ctx: ADMIN, out });
  assert.equal(index.scope, 'public');
  assert.deepEqual(index.arks.map(a => a.title), ['Gallery'], "not the private Ark, not someone else's");
  assert.equal(index.totals.artifacts, 3);
  assert.equal(index.errors.length, 0);
  const files = fs.readdirSync(out).sort();
  assert.deepEqual(files, [index.arks[0].file, 'index.json'].sort());
  const written = JSON.parse(fs.readFileSync(path.join(out, index.arks[0].file), 'utf8'));
  assert.equal(written.bundle_hash, index.arks[0].bundle_hash);
  assert.ok(!JSON.stringify(written).includes(ids.hidden));

  const again = await exportAll({ dispatch, ctx: ADMIN, out });
  assert.equal(again.arks[0].bundle_hash, index.arks[0].bundle_hash, 'an earlier export folder is reused, same hash');
});

test('export --all --private: every Ark the caller owns, in full', async () => {
  const index = await exportAll({ dispatch, ctx: ADMIN, out: path.join(TMP, 'out-private'), includePrivate: true });
  assert.equal(index.scope, 'owner');
  assert.deepEqual(index.arks.map(a => a.title).sort(), ['Drafts', 'Gallery']);
  assert.equal(index.arks.find(a => a.title === 'Gallery').artifacts, 5);
});

test('export --all: a dry run writes nothing; a folder that holds something else is refused', async () => {
  const dry = await exportAll({ dispatch, ctx: ADMIN, dryRun: true });
  assert.equal(dry.totals.arks, 1);
  assert.ok(dry.totals.bytes > 0);
  assert.ok(!dry.arks[0].file);

  const busy = path.join(TMP, 'busy');
  fs.mkdirSync(busy);
  fs.writeFileSync(path.join(busy, 'notes.txt'), 'mine');
  await assert.rejects(exportAll({ dispatch, ctx: ADMIN, out: busy }), { code: 'OUT_NOT_EMPTY' });
  await assert.rejects(exportAll({ dispatch, ctx: ADMIN }), { code: 'OUT_REQUIRED' });
});

test("public_only: an item edited while private and made public later doesn't ship its drafts", async () => {
  const ark = (await run('ark.create', { title: 'Later public', visibility: 'public' })).data.ark.id;
  const item = (await run('artifact.create', { artifact_type: 'note', title: 'Essay', body: 'first', skip_default_placement: true })).data.artifact.id;
  await run('ark.add_artifact', { ark_id: ark, artifact_id: item });
  await run('artifact.update', { artifact_id: item, body: 'a private draft with my home address' });
  await run('artifact.update', { artifact_id: item, body: 'the published essay' });
  await run('ark.set_member_visibility', { ark_id: ark, visibility: 'public' });

  const pub = (await run('ark.export', { ark_id: ark, public_only: true })).data.bundle;
  assert.ok(!JSON.stringify(pub).includes('home address'));
  assert.ok(pub.history.length > 0 && pub.history.every(e => Object.keys(e.payload).length === 0), 'when, not what');
  assert.equal(pub.artifacts.find(a => a.id === item).body, 'the published essay');
  assert.ok(JSON.stringify((await run('ark.export', { ark_id: ark })).data.bundle).includes('home address'), "the owner's full export still has it");

  const Artifact = require('../domain/Artifact');
  const ins = await Artifact.db.from('artifacts').insert([{ store_id: 1, artifact_type: 'task', title: 'not content', owner_id: 1, created_by: 1, context: { visibility: 'public', state: 'proposed' } }]).select('id');
  await run('ark.add_artifact', { ark_id: ark, artifact_id: ins.data[0].id });
  const owner = (await run('ark.export', { ark_id: ark })).data.bundle;
  assert.ok(!owner.artifacts.some(a => a.artifact_type === 'task'), 'operational records are never exported');
  assert.ok(owner.omitted.artifacts >= 1);
});

test('export --all: a public bundle that carries payloads or a private artifact is never written', async () => {
  const real = (await run('ark.export', { ark_id: ids.gallery, public_only: true })).data.bundle;
  const out = path.join(TMP, 'out-guard');
  for (const [name, bad] of [
    ['payloads', { ...real, history: [{ ...real.history[0], payload: { values: { body: 'a draft' } } }] }],
    ['ledger summaries', { ...real, ledger: [{ id: 'l1', action: 'artifact.update', status: 'closed', opened_at: null, closed_at: null }] }],
    ['private artifact', { ...real, artifacts: [...real.artifacts, { ...real.artifacts[0], id: 'x', context: { visibility: 'private' } }] }],
  ]) {
    const fake = async (packet, ctx) => (packet.action === 'ark.export' ? { data: { bundle: bad } } : dispatch(packet, ctx));
    const index = await exportAll({ dispatch: fake, ctx: ADMIN, out });
    assert.equal(index.errors[0]?.code, 'PUBLIC_EXPORT_LEAK', name);
    assert.deepEqual(fs.readdirSync(out), ['index.json'], `${name}: no bundle written`);
  }
});

test("a failed ledger read fails an owner export; a public export never reads the ledger", async () => {
  const adapter = require('../core/bootstrap').getManifest().get('db');
  const real = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(adapter), 'raw').get;
  // What a statement timeout looks like from PostgREST: no data, an error.
  const failing = { select() { return this; }, in() { return this; }, eq() { return this; },
    then(resolve) { resolve({ data: null, error: { message: 'canceling statement due to statement timeout' } }); } };
  Object.defineProperty(adapter, 'raw', { configurable: true, get() {
    const raw = real.call(adapter);
    return { from: table => (table === 'artifact_ledger' ? failing : raw.from(table)) };
  } });
  try {
    await assert.rejects(run('ark.export', { ark_id: ids.gallery }), { code: 'LEDGER_READ_FAILED' });
    const pub = (await run('ark.export', { ark_id: ids.gallery, public_only: true })).data.bundle;
    assert.deepEqual(pub.ledger, [], 'public: exported with the ledger unreadable, so it was never read');
    const publicIndex = await exportAll({ dispatch, ctx: ADMIN, dryRun: true });
    assert.equal(publicIndex.errors.length, 0);

    const out = path.join(TMP, 'out-ledger-fail');
    const index = await exportAll({ dispatch, ctx: ADMIN, out, includePrivate: true });
    assert.ok(index.errors.length >= 1);
    assert.equal(index.arks.length, 0, 'no Ark exported without its ledger summary');
    for (const e of index.errors) {
      assert.equal(e.code, 'LEDGER_READ_FAILED');
      assert.match(e.message, /statement timeout/);
    }
    assert.deepEqual(fs.readdirSync(out), ['index.json'], 'no bundle without its ledger summary');
  } finally { delete adapter.raw; }
});

test('export --all: progress shows the count, the ownership pass, and each Ark as it starts and ends', async () => {
  const lines = [];
  await exportAll({ dispatch, ctx: ADMIN, dryRun: true, log: l => lines.push(l) });
  assert.match(lines[0], /^Checking which of \d+ Arks? are yours…$/);
  const n = Number(/^(\d+) public Arks? to export$/.exec(lines[1])[1]);
  assert.ok(n >= 1);
  assert.equal(lines.length, 2 + 2 * n, 'a start and an end line per Ark');
  for (let i = 0; i < n; i++) {
    assert.match(lines[2 + 2 * i], new RegExp(`^\\[${i + 1}/${n}\\] .+…$`));
    assert.match(lines[3 + 2 * i], /^\s+\d+ artifacts?, \d+\.\d MB, \d+\.\ds$/);
  }
  assert.ok(lines.some(l => /\] Gallery…$/.test(l)));
});
