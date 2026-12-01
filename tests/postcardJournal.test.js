'use strict';
// Against the real dispatch() and a SQLite vessel, so ARK's own store,
// visibility and column rules are what's tested, not a fake dispatcher.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { bootstrap, _reset } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');
const Artifact = require('../domain/Artifact');
const { createPostcardJournalServer, createPostcardJournalHandler, FEED_TTL_MS } = require('../integrations/postcardJournal');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-postcards-test-'));
const TOKEN = 'long-unpredictable-postcard-write-token-for-tests-1234';
const OWNER = { ark_actor_id: 'owner', store_id: 1, rank: 100, role: 'ADMIN', source: 'cli' };
const WRITER = Object.freeze({ ark_actor_id: 'postcard-writer', store_id: 1, rank: 10, role: 'USER' });
const AUTH = { authorization: 'Bearer ' + TOKEN };
let clock = 0;

before(async () => {
  _reset();
  await bootstrap({ db: { driver: 'sqlite', path: path.join(TMP, 'test.sqlite') } });
});
after(() => {
  _reset();
  fs.rmSync(TMP, { recursive: true, force: true });
});

async function gateway(fn, { dispatcher = dispatch, journalKey = 'still-here' } = {}) {
  const gw = await createPostcardJournalServer({ dispatch: dispatcher, ctx: WRITER, journalKey, writeToken: TOKEN, now: () => clock });
  const request = (method, pathname, data, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ hostname: '127.0.0.1', port: gw.port, method, path: pathname,
      headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, res => {
      let raw = '';
      res.on('data', x => { raw += x; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(raw) }));
    });
    r.on('error', reject);
    r.end(data ? JSON.stringify(data) : undefined);
  });
  try { await fn(request); } finally { await gw.close(); }
}
const tick = () => { clock += FEED_TTL_MS + 1; };
const publish = (id, extra = {}) => dispatch({ action: 'artifact.update', payload: { artifact_id: id,
  status: 'published', published_at: '2026-11-29T12:00:00.000Z', context: { visibility: 'public' }, ...extra } }, OWNER);
const journals = async () => (await dispatch({ action: 'artifact.search', payload: { artifact_type: 'journal', limit: 100 } }, OWNER)).data.artifacts.length;

test('refuses an owner, delegated or anonymous writer identity', () => {
  const base = { dispatch, journalKey: 'still-here', writeToken: TOKEN };
  assert.throws(() => createPostcardJournalHandler({ ...base, ctx: OWNER }), /non-owner writer/);
  assert.throws(() => createPostcardJournalHandler({ ...base, ctx: { ...WRITER, delegation: { via: 'harness' } } }), /non-owner writer/);
  assert.throws(() => createPostcardJournalHandler({ ...base, ctx: { store_id: 1, rank: 10 } }), /an actor/);
  assert.throws(() => createPostcardJournalHandler({ ...base, ctx: WRITER, writeToken: 'short' }), /32 bytes/);
});

test('POST stores a private draft; the feed shows it only after the owner publishes it', async () => {
  await gateway(async request => {
    const forged = { title: 'Mailbox', text: 'When I was young, we trained on a postal bag stuffed with newspapers.',
      status: 'published', visibility: 'public', artifact_type: 'task', context: { public_journal_key: 'other' } };
    assert.equal((await request('POST', '/v1/journal/postcards', forged)).status, 401);
    const created = await request('POST', '/v1/journal/postcards', forged, AUTH);
    assert.equal(created.status, 201);
    const a = await Artifact.findById(created.json.id, OWNER);
    assert.equal(a.get('artifact_type'), 'journal');
    assert.equal(a.get('status'), 'draft');
    assert.equal(a.get('context').visibility, 'private');
    assert.equal(a.get('context').public_journal_key, 'still-here');

    tick();
    assert.deepEqual((await request('GET', '/v1/journal/postcards')).json.postcards, [], 'a draft is not public');

    await publish(created.json.id);
    tick();
    const feed = await request('GET', '/v1/journal/postcards');
    assert.equal(feed.status, 200);
    assert.deepEqual(feed.json.postcards, [{ id: created.json.id, title: 'Mailbox',
      text: forged.text, published_at: '2026-11-29T12:00:00.000Z' }]);
    assert.equal(feed.headers['access-control-allow-origin'], '*');
    assert.equal(feed.headers['cache-control'], `public, max-age=${FEED_TTL_MS / 1000}`);
  });
});

test('only published, public entries of this journal appear; private, other-journal and archived ones never do', async () => {
  const make = async (title, key) => (await dispatch({ action: 'artifact.create', payload: {
    artifact_type: 'journal', title, body: `${title} body`, status: 'draft', visibility: 'private',
    context: { public_journal_key: key } } }, OWNER)).data.artifact.id;
  await publish(await make('shown', 'only-here'));
  await publish(await make('published but private', 'only-here'), { context: { visibility: 'private' } });
  await publish(await make('other journal', 'someone-else'));
  const archived = await make('archived', 'only-here');
  await publish(archived);
  await dispatch({ action: 'artifact.archive', payload: { artifact_id: archived } }, OWNER);
  await dispatch({ action: 'artifact.create', payload: { artifact_type: 'note', title: 'note', body: 'x',
    visibility: 'public', status: 'published', context: { public_journal_key: 'only-here' } } }, OWNER);

  tick();
  await gateway(async request => {
    const { json } = await request('GET', '/v1/journal/postcards');
    assert.deepEqual(json.postcards.map(p => p.title), ['shown']);
    assert.equal(json.postcards[0].text, 'shown body');
    assert.deepEqual(Object.keys(json.postcards[0]).sort(), ['id', 'published_at', 'text', 'title'], 'nothing beyond the projection');
  }, { journalKey: 'only-here' });
});

test('reads run as a guest, are cached, and fail closed', async () => {
  const seen = [];
  const spy = (packet, ctx) => { seen.push({ action: packet.action, ctx }); return dispatch(packet, ctx); };
  tick();
  await gateway(async request => {
    await request('GET', '/v1/journal/postcards');
    await request('GET', '/v1/journal/postcards');
    const reads = seen.filter(s => s.action === 'artifact.search');
    assert.equal(reads.length, 1, 'the second GET within the TTL is served from cache');
    assert.equal(reads[0].ctx.role, 'GUEST');
    assert.equal(reads[0].ctx.rank, 0);
    assert.equal(reads[0].ctx.ark_actor_id, undefined);
  }, { dispatcher: spy });

  const broken = () => { throw new Error('db down'); };
  tick();
  await gateway(async request => {
    assert.equal((await request('GET', '/v1/journal/postcards')).status, 502);
    assert.equal((await request('POST', '/v1/journal/postcards', { text: 'hi' }, AUTH)).status, 502);
  }, { dispatcher: broken });
});

test('rejects malformed, oversized, browser-origin and unauthorized writes', async () => {
  const count = await journals();
  await gateway(async request => {
    assert.equal((await request('POST', '/v1/journal/postcards', { text: 'hi' }, { ...AUTH, origin: 'https://evil.example' })).status, 403);
    assert.equal((await request('POST', '/v1/journal/postcards', { text: 'hi' }, { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await request('POST', '/v1/journal/postcards', { text: '' }, AUTH)).status, 400);
    assert.equal((await request('POST', '/v1/journal/postcards', { text: 'x'.repeat(9000) }, AUTH)).status, 400);
    assert.equal((await request('POST', '/v1/journal/postcards', { text: 'x'.repeat(14000) }, AUTH)).status, 413);
    assert.equal((await request('DELETE', '/v1/journal/postcards')).status, 405);
    assert.equal((await request('GET', '/v1/other')).status, 404);
  });
  assert.equal(await journals(), count);
});
