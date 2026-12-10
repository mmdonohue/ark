'use strict';

// library.propose / library.apply against a synthetic folder and a scripted
// Library Agent: what the agent may see, what the proposal holds, what one
// approval creates, and that running it again adds nothing.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { bootstrap, _reset, getManifest } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');
const { _internals: L } = require('../actions/LibraryActions');

const TMP    = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-library-test-'));
const ROOT   = path.join(TMP, 'Gear');
const ADMIN  = { ark_actor_id: 'actor-admin', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
const READER = { ark_actor_id: 'actor-reader', user_id: 2, store_id: 1, role: 'USER', rank: 10, source: 'test' };
const run = (action, payload = {}, ctx = ADMIN) => dispatch({ action, payload }, ctx);
const RULES = { exclude: ['**/private/**'], archive: ['archive/**'] };

const write = (rel, content) => {
  const abs = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
};

// The scripted agent answers by path; calls records what it was shown.
const calls = [];
function agentReply(files) {
  const ref = p => files.find(f => f.path === p)?.ref;
  return {
    sub_arks: [{ title: 'Track jackets' }, { title: 'Camping' }],
    groups: [
      { title: 'Red track jacket', category: 'clothing', sub_ark: 'Track jackets', confidence: 0.92,
        files: ['jackets/red.jpg', 'jackets/red-back.jpg', 'jackets/red.md'].map(ref) },
      { title: 'Blue track jacket', category: 'clothing', sub_ark: 'Track jackets', confidence: 0.55,
        files: ['jackets/blue.jpg', 'jackets/blue.md'].map(ref) },
      { title: 'Tent and stove', category: 'outdoors', sub_ark: 'Camping', confidence: 0.8,
        files: ['camping/tent.jpg', 'camping/stove.jpg'].map(ref) },
    ].map(g => ({ ...g, files: g.files.filter(Boolean) })).filter(g => g.files.length),
    unplaced: [{ file: ref('weird.jpg'), reason: 'unclear subject' }].filter(u => u.file),
  };
}
function scriptAgent() {
  const llm = getManifest().get('llm');
  Object.assign(llm, {
    apiKey: 'k', pool: null,
    _post: async body => {
      const files = JSON.parse(body.messages[1].content.split('Files:\n')[1]);
      calls.push(files);
      const content = JSON.stringify(agentReply(files));
      return { data: { model: 'fixture/agent', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } };
    },
  });
  return llm;
}

before(async () => {
  write('jackets/red.jpg', 'red front');
  write('jackets/red-back.jpg', 'red back');
  write('jackets/red.md', 'Red Adidas track jacket, size M.');
  write('jackets/blue.jpg', 'blue front');
  write('jackets/blue.md', 'Blue track jacket from a thrift store.');
  write('camping/tent.jpg', 'tent');
  write('camping/stove.jpg', 'stove');
  write('weird.jpg', 'something');
  write('mystery.bin', 'bytes');
  write('archive/old/scan.tif', 'scan');
  write('archive/notes.txt', 'old notes');
  write('private/diary.md', 'not for the agent');
  write('.env', 'SECRET=1');
  write('node_modules/x/index.js', 'module.exports = 1');
  write('shelf.ark.bundle.json', '{}');
  fs.symlinkSync('/etc', path.join(ROOT, 'outside-link'));

  _reset();
  await bootstrap({ db: { driver: 'sqlite', path: path.join(TMP, 'library.sqlite') } });
  scriptAgent();
});

let first;
test('library.propose: Archive, exclusions, secrets and links never reach the agent', async () => {
  first = (await run('library.propose', { root: ROOT, rules: RULES })).data;
  assert.equal(calls.length, 1);
  const sent = calls[0].map(f => f.path).sort();
  assert.deepEqual(sent, ['camping/stove.jpg', 'camping/tent.jpg', 'jackets/blue.jpg', 'jackets/blue.md', 'jackets/red-back.jpg', 'jackets/red.jpg', 'jackets/red.md', 'weird.jpg']);
  assert.equal(calls[0].find(f => f.path === 'jackets/red.md').excerpt, 'Red Adidas track jacket, size M.');

  const p = first.proposal;
  const pathOf = ref => p.files.find(f => f.ref === ref).path;
  assert.deepEqual(p.archive.map(pathOf).sort(), ['archive/notes.txt', 'archive/old/scan.tif']);
  assert.deepEqual(p.unsupported.map(pathOf), ['mystery.bin']);
  assert.deepEqual(p.bundles.map(pathOf), ['shelf.ark.bundle.json']);
  const excluded = p.excluded.map(e => `${e.path}:${e.reason}`).sort();
  assert.deepEqual(excluded, ['.env:excluded', 'node_modules/:excluded', 'outside-link:link', 'private/:excluded']);
});

test('library.propose: items in sub-Arks, low confidence kept for review, the rest to Ephemera', () => {
  const p = first.proposal;
  assert.deepEqual(p.sub_arks.map(s => s.title), ['Track jackets', 'Camping']);
  assert.deepEqual(p.items.map(i => [i.title, i.files.length, i.review]), [
    ['Red track jacket', 3, false], ['Blue track jacket', 2, true], ['Tent and stove', 2, false],
  ]);
  assert.deepEqual(p.ephemera.map(e => p.files.find(f => f.ref === e.ref).path), ['weird.jpg']);
  assert.match(first.proposal_hash, /^sha256:[0-9a-f]{64}$/);
  assert.match(first.summary, /3 new items in 2 sub-Arks, 1 to review/);
});

test('library.propose: the proposal waits in approval.queue, settled by library.apply', async () => {
  const { items } = (await run('approval.queue')).data;
  const item = items.find(i => i.id === first.proposal_id);
  assert.equal(item.kind, 'library');
  assert.deepEqual(item.settle, ['library.apply']);
});

test('library.propose: an unknown profile or bad rules stop before the agent or any write', async () => {
  const before = calls.length;
  const count = async () => (await run('artifact.list', { artifact_type: 'library_proposal', limit: 100 })).data.artifacts.length;
  const n = await count();
  await assert.rejects(run('library.propose', { root: ROOT, profile: 'gear-library' }), { status: 404, code: 'PROFILE_NOT_FOUND' });
  await assert.rejects(run('library.propose', { root: ROOT, rules: { exclude: ['../elsewhere/**'] } }), { status: 400, code: 'INVALID_RULES' });
  await assert.rejects(run('library.propose', { root: ROOT, rules: { skip: [] } }), { status: 400, code: 'INVALID_RULES' });
  await assert.rejects(run('library.propose', { root: 'relative/path' }), { status: 400, code: 'ROOT_REQUIRED' });
  const llm = getManifest().get('llm');
  const key = llm.apiKey;
  llm.apiKey = null;
  try {
    await assert.rejects(run('library.propose', { root: ROOT, rules: RULES }), { code: 'LLM_NOT_CONFIGURED' });
  } finally { llm.apiKey = key; }
  assert.equal(calls.length, before);
  assert.equal(await count(), n);
});

test('library.*: owner only', async () => {
  await assert.rejects(run('library.propose', { root: ROOT }, READER), { status: 403, code: 'CAPABILITY_DENIED' });
  await assert.rejects(run('library.apply', { proposal_id: first.proposal_id, proposal_hash: first.proposal_hash }, READER), { status: 403, code: 'CAPABILITY_DENIED' });
});

test('a proposal only changes through library actions', async () => {
  await assert.rejects(run('artifact.update', { artifact_id: first.proposal_id, title: 'Edited' }), { status: 403, code: 'PROPOSAL_PROTECTED' });
});

test('library.apply: refuses another hash, and a folder that changed since', async () => {
  await assert.rejects(run('library.apply', { proposal_id: first.proposal_id, proposal_hash: 'sha256:00' }), { status: 409, code: 'PROPOSAL_CHANGED' });
  const file = path.join(ROOT, 'camping/tent.jpg');
  fs.writeFileSync(file, 'a different tent');
  try {
    await assert.rejects(run('library.apply', { proposal_id: first.proposal_id, proposal_hash: first.proposal_hash }), { status: 409, code: 'WORKSPACE_CHANGED' });
  } finally { fs.writeFileSync(file, 'tent'); }
  // A new excluded file isn't a change to the library.
  write('private/later.md', 'more');
});

let applied;
test('library.apply: one approval creates the structure, private, files left in place', async () => {
  applied = (await run('library.apply', { proposal_id: first.proposal_id, proposal_hash: first.proposal_hash })).data;
  assert.equal(applied.reused, 0);

  const lib = (await run('ark.get', { ark_id: applied.ark_id })).data;
  assert.equal(lib.ark.title, 'Gear');
  assert.equal(lib.ark.context.visibility, 'private');
  assert.deepEqual(lib.artifacts.map(a => a.title), ['Track jackets', 'Camping']);
  const jackets = (await run('ark.get', { ark_id: lib.artifacts[0].id })).data.artifacts;
  assert.deepEqual(jackets.map(a => a.title), ['Red track jacket', 'Blue track jacket']);
  const red = (await run('artifact.get', { artifact_id: jackets[0].id })).data;
  assert.equal(red.artifact.artifact_type, 'note');
  assert.equal(red.artifact.body, 'Red Adidas track jacket, size M.');
  assert.equal(red.artifact.context.visibility, 'private');
  assert.deepEqual(red.media.map(m => [m.provider, m.url]).sort(),
    [['local_source', path.join(fs.realpathSync(ROOT), 'jackets/red-back.jpg')], ['local_source', path.join(fs.realpathSync(ROOT), 'jackets/red.jpg')]]);
  assert.equal(red.artifact.metadata.provenance.library.category, 'clothing');
  assert.ok(fs.existsSync(path.join(ROOT, 'jackets/red.jpg')), 'originals stay put');

  const arks = (await run('ark.list')).data.arks;
  const members = async slug => (await run('ark.get', { ark_id: arks.find(a => a.slug === slug).id })).data.artifacts.map(a => a.title).sort();
  assert.deepEqual(await members('ephemera'), ['weird.jpg']);
  assert.deepEqual(await members('archive'), ['notes.txt', 'scan.tif']);

  const proposal = (await run('artifact.get', { artifact_id: first.proposal_id })).data.artifact;
  assert.equal(proposal.context.state, 'applied');
  assert.ok(!(await run('approval.queue')).data.items.some(i => i.id === first.proposal_id), 'no longer waiting');
  await assert.rejects(run('library.apply', { proposal_id: first.proposal_id, proposal_hash: first.proposal_hash }), { status: 409, code: 'NOT_PROPOSED' });
});

test('running it again on the unchanged folder reuses everything', async () => {
  const before = calls.length;
  const count = async () => (await run('artifact.list', { limit: 500 })).data.artifacts.length;
  const again = (await run('library.propose', { root: ROOT, rules: RULES })).data;
  assert.equal(calls.length, before, 'nothing new to ask the agent about');
  assert.equal(again.proposal.items.length, 0);
  assert.ok(again.proposal.existing.length >= 4);
  const n = await count();
  const r = (await run('library.apply', { proposal_id: again.proposal_id, proposal_hash: again.proposal_hash })).data;
  assert.equal(r.created, 0);
  assert.equal(r.ark_id, applied.ark_id);
  assert.equal(await count(), n + 0, 'no duplicates');
});

test('shapeProposal: off-vocabulary, unknown and repeated refs', () => {
  const profile = L.loadProfile('general');
  const s = L.shapeProposal({
    groups: [
      { title: 'A', category: 'spaceships', files: ['f1'], confidence: 0.9 },
      { title: 'B', category: 'gear', files: ['f2', 'f9', 'f2'], confidence: 0.9 },
    ],
  }, new Set(['f1', 'f2', 'f3']), profile);
  assert.deepEqual(s.items.map(i => [i.title, i.files]), [['B', ['f2']]]);
  assert.deepEqual(s.ephemera.map(e => e.ref).sort(), ['f1', 'f3']);
  assert.equal(s.notes.length, 2);
});

test('library.apply: a failure partway leaves nothing behind, and the same approval can be retried', async () => {
  const root2 = path.join(TMP, 'Shelf');
  fs.mkdirSync(path.join(root2, 'jackets'), { recursive: true });
  fs.writeFileSync(path.join(root2, 'jackets/red.jpg'), 'shelf red');
  fs.writeFileSync(path.join(root2, 'jackets/red.md'), 'Shelf copy.');
  fs.writeFileSync(path.join(root2, 'tent.jpg'), 'shelf tent');
  const p = (await run('library.propose', { root: root2 })).data;
  const count = async () => (await run('artifact.list', { limit: 500 })).data.artifacts.length;
  const n = await count();

  const ArtifactMedia = require('../domain/ArtifactMedia');
  const save = ArtifactMedia.prototype.save;
  ArtifactMedia.prototype.save = async function () { throw new Error('disk went away'); };
  try {
    await assert.rejects(run('library.apply', { proposal_id: p.proposal_id, proposal_hash: p.proposal_hash }), /disk went away/);
  } finally { ArtifactMedia.prototype.save = save; }
  assert.equal(await count(), n, 'rolled back');
  assert.equal((await run('artifact.get', { artifact_id: p.proposal_id })).data.artifact.context.state, 'proposed');

  const r = (await run('library.apply', { proposal_id: p.proposal_id, proposal_hash: p.proposal_hash })).data;
  assert.ok(r.created > 0);
});

const freshFolder = (name, files) => {
  const root = path.join(TMP, name);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
};

test('library.apply: two at once on one proposal create it once', async () => {
  const root = freshFolder('Twice', { 'jackets/red.jpg': 'twice red', 'jackets/red.md': 'Twice.', 'loose.jpg': 'twice loose' });
  const p = (await run('library.propose', { root })).data;
  const count = async () => (await run('artifact.list', { limit: 500 })).data.artifacts.length;
  const n = await count();
  const results = await Promise.allSettled([1, 2].map(() =>
    run('library.apply', { proposal_id: p.proposal_id, proposal_hash: p.proposal_hash })));
  const ok = results.filter(r => r.status === 'fulfilled');
  const refused = results.filter(r => r.status === 'rejected');
  assert.equal(ok.length, 1, 'one apply wins');
  assert.equal(refused[0].reason.status, 409);
  assert.ok(['APPLY_IN_PROGRESS', 'NOT_PROPOSED'].includes(refused[0].reason.code));
  assert.equal(await count(), n + ok[0].value.data.created, 'nothing created twice');
});

test('library.apply: a claim left by a process that died is taken over once stale', async () => {
  const Artifact = require('../domain/Artifact');
  const { _uuidv5 } = require('../actions/SystemActions')._internals;
  const root = freshFolder('Stale', { 'a.jpg': 'stale a' });
  const p = (await run('library.propose', { root })).data;
  const id = _uuidv5(`library.apply|${p.proposal_id}`, '0b8f6a52-6f1e-4c0a-9d6b-2f4f3c1a7e90');
  const insert = started => Artifact.db.from('artifact_chains').insert({ id, store_id: 1, action: 'library.apply', status: 'claimed', context: {}, started_at: started });

  await insert(new Date().toISOString());
  await assert.rejects(run('library.apply', { proposal_id: p.proposal_id, proposal_hash: p.proposal_hash }), { status: 409, code: 'APPLY_IN_PROGRESS' });
  await Artifact.db.from('artifact_chains').delete().eq('id', id);
  await insert(new Date(Date.now() - 60 * 60 * 1000).toISOString());
  const r = (await run('library.apply', { proposal_id: p.proposal_id, proposal_hash: p.proposal_hash })).data;
  assert.ok(r.created > 0);
  const { data } = await Artifact.db.from('artifact_chains').select('status').eq('id', id).single();
  assert.equal(data.status, 'applied');
});

test('library.propose: a note that looks like it holds a credential is sent by name only', async () => {
  const root = freshFolder('Notes', {
    'recipe.md': 'Pancakes: flour, milk, eggs.',
    'server.md': 'ssh in with\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n',
    'wifi.txt': 'home network password: hunter2hunter2',
    'passwords.md': 'nothing obvious in here',
  });
  const p = (await run('library.propose', { root })).data;
  const sent = Object.fromEntries(calls[calls.length - 1].map(f => [f.path, f.excerpt]));
  assert.equal(sent['recipe.md'], 'Pancakes: flour, milk, eggs.');
  for (const name of ['server.md', 'wifi.txt', 'passwords.md']) {
    assert.ok(name in sent, `${name} is still listed`);
    assert.equal(sent[name], undefined, `${name} has no excerpt`);
  }
  assert.deepEqual(p.proposal.withheld_excerpts.sort(), ['passwords.md', 'server.md', 'wifi.txt']);
});

test('rules.folders: only those subfolders are walked, hashed or shown to the agent', async () => {
  const root = freshFolder('Scoped', {
    'jackets/red.jpg': 'scoped red', 'jackets/red.md': 'Scoped red.',
    'camping/2024/tent.jpg': 'scoped tent', 'camping/2023/old.jpg': 'scoped old',
    'taxes/2024.md': 'not this', 'loose.jpg': 'nor this',
  });
  const p = (await run('library.propose', { root, rules: { folders: ['jackets', 'camping/2024'] } })).data;
  assert.deepEqual(calls[calls.length - 1].map(f => f.path).sort(), ['camping/2024/tent.jpg', 'jackets/red.jpg', 'jackets/red.md']);
  assert.deepEqual(p.proposal.files.map(f => f.path).sort(), ['camping/2024/tent.jpg', 'jackets/red.jpg', 'jackets/red.md']);
  assert.ok(!JSON.stringify(p.proposal).includes('taxes'), 'outside the scope is not even listed');

  await assert.rejects(run('library.propose', { root, rules: { folders: ['boots'] } }), { status: 400, code: 'FOLDER_NOT_FOUND' });
  await assert.rejects(run('library.propose', { root, rules: { folders: ['../Gear'] } }), { status: 400, code: 'INVALID_RULES' });
  fs.symlinkSync(path.join(root, 'jackets'), path.join(root, 'jackets-link'));
  await assert.rejects(run('library.propose', { root, rules: { folders: ['jackets-link'] } }), { status: 400, code: 'FOLDER_NOT_FOUND' }, 'a linked folder is not followed');
});

test('rules.modified: files outside the dates are listed as excluded and never read', async () => {
  const root = freshFolder('Dated', { 'new.jpg': 'dated new', 'old.jpg': 'dated old', 'old.md': 'Old note.' });
  const at = s => new Date(s);
  fs.utimesSync(path.join(root, 'old.jpg'), at('2022-06-01'), at('2022-06-01'));
  fs.utimesSync(path.join(root, 'old.md'), at('2022-06-01'), at('2022-06-01'));
  fs.utimesSync(path.join(root, 'new.jpg'), at('2025-03-01'), at('2025-03-01'));

  const p = (await run('library.propose', { root, rules: { modified: { after: '2024-01-01' } } })).data;
  assert.deepEqual(calls[calls.length - 1].map(f => f.path), ['new.jpg']);
  assert.deepEqual(p.proposal.excluded.filter(e => e.reason === 'outside dates').map(e => e.path).sort(), ['old.jpg', 'old.md']);

  const q = (await run('library.propose', { root, rules: { modified: { before: '2024-01-01' } } })).data;
  assert.deepEqual(q.proposal.files.map(f => f.path).sort(), ['old.jpg', 'old.md']);
  await assert.rejects(run('library.propose', { root, rules: { modified: { after: 'last tuesday' } } }), { status: 400, code: 'INVALID_RULES' });
});

const photo = async (file, exif) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let s = require('sharp')({ create: { width: 4, height: 4, channels: 3, background: '#7a7' } }).jpeg();
  if (exif) s = s.withExif(exif);
  await s.toFile(file);
};

test('use_exif: the taken rule needs it, filters images by capture date, and records it', async () => {
  const root = path.join(TMP, 'Trips');
  await photo(path.join(root, 'old.jpg'), { IFD2: { DateTimeOriginal: '2021:07:04 12:00:00' } });
  await photo(path.join(root, 'new.jpg'), { IFD2: { DateTimeOriginal: '2024:08:10 09:30:00', OffsetTimeOriginal: '-07:00' } });
  await photo(path.join(root, 'undated.jpg'), null);
  fs.writeFileSync(path.join(root, 'trip.md'), 'Summer trip.');
  fs.utimesSync(path.join(root, 'undated.jpg'), new Date('2025-01-02'), new Date('2025-01-02'));

  const before = calls.length;
  await assert.rejects(run('library.propose', { root, rules: { taken: { after: '2023-01-01' } } }), { status: 400, code: 'EXIF_REQUIRED' });
  assert.equal(calls.length, before, 'refused before anything was sent');

  const p = (await run('library.propose', { root, use_exif: true, rules: { taken: { after: '2023-01-01' } } })).data.proposal;
  assert.deepEqual(calls[calls.length - 1].map(f => f.path).sort(), ['new.jpg', 'trip.md'], 'notes pass the taken rule');
  assert.deepEqual(p.excluded.map(e => `${e.path}:${e.reason}`).sort(), ['old.jpg:outside dates', 'undated.jpg:no capture date']);
  assert.equal(p.files.find(f => f.path === 'new.jpg').taken, '2024-08-10T16:30:00.000Z');

  const fb = (await run('library.propose', { root, use_exif: true, rules: { taken: { after: '2023-01-01', fallback: 'modified' } } })).data.proposal;
  assert.ok(fb.files.some(f => f.path === 'undated.jpg'), 'falls back to the modification time when asked');
  await assert.rejects(run('library.propose', { root, use_exif: true, rules: { taken: { after: '2023-01-01', fallback: 'guess' } } }), { status: 400, code: 'INVALID_RULES' });

  const plain = (await run('library.propose', { root })).data.proposal;
  assert.ok(plain.files.every(f => !f.taken), 'without use_exif no image is opened for its date');

  const withDates = (await run('library.propose', { root, use_exif: true })).data;
  const r = (await run('library.apply', { proposal_id: withDates.proposal_id, proposal_hash: withDates.proposal_hash })).data;
  assert.ok(r.created > 0);
  const { data } = await require('../domain/Artifact').db.from('artifacts').select('metadata').eq('metadata->provenance->library->>root', fs.realpathSync(root));
  const dated = data.map(d => d.metadata).filter(m => m.captured_at).map(m => m.captured_at).sort();
  assert.deepEqual(dated, ['2021-07-04T12:00:00.000Z', '2024-08-10T16:30:00.000Z']);
});

test('parseExifDate: big-endian blocks, offsets, and blocks with no usable date', () => {
  const { parseExifDate } = require('../utils/exif');
  const b = Buffer.alloc(64);
  b.write('MM', 0, 'latin1'); b.writeUInt16BE(42, 2); b.writeUInt32BE(8, 4);
  b.writeUInt16BE(1, 8); b.writeUInt16BE(0x8769, 10); b.writeUInt16BE(4, 12); b.writeUInt32BE(1, 14); b.writeUInt32BE(26, 18);
  b.writeUInt16BE(1, 26); b.writeUInt16BE(0x9003, 28); b.writeUInt16BE(2, 30); b.writeUInt32BE(20, 32); b.writeUInt32BE(44, 36);
  b.write('2019:12:31 23:59:58\0', 44, 'latin1');
  assert.equal(parseExifDate(b), '2019-12-31T23:59:58.000Z');
  assert.equal(parseExifDate(Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), b])), '2019-12-31T23:59:58.000Z');
  assert.equal(parseExifDate(Buffer.from('not exif at all')), null);
  assert.equal(parseExifDate(b.subarray(0, 30)), null, 'truncated');
  const zero = Buffer.from(b); zero.write('0000:00:00 00:00:00\0', 44, 'latin1');
  assert.equal(parseExifDate(zero), null, 'an unset camera clock');
});

test('use_exif: Archive images are never opened for a date or filtered by taken', async () => {
  const root = path.join(TMP, 'Attic');
  // Dated outside the range: if it were opened, it would be dropped.
  await photo(path.join(root, 'archive/1999.jpg'), { IFD2: { DateTimeOriginal: '1999:01:01 00:00:00' } });
  await photo(path.join(root, 'archive/undated.jpg'), null);
  await photo(path.join(root, 'recent.jpg'), { IFD2: { DateTimeOriginal: '2024:05:05 05:05:05' } });

  const p = (await run('library.propose', { root, use_exif: true, rules: { archive: ['archive/**'], taken: { after: '2023-01-01' } } })).data.proposal;
  const archived = p.archive.map(ref => p.files.find(f => f.ref === ref));
  assert.deepEqual(archived.map(f => f.path).sort(), ['archive/1999.jpg', 'archive/undated.jpg']);
  assert.ok(archived.every(f => !f.taken), 'no capture date was read');
  assert.ok(!p.excluded.some(e => e.path.startsWith('archive/')), 'none dropped by taken');
  assert.equal(p.files.find(f => f.path === 'recent.jpg').taken, '2024-05-05T05:05:05.000Z');
  assert.ok(!calls[calls.length - 1].some(f => f.path.startsWith('archive/')));
});
