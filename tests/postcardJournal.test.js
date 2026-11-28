'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createPostcardJournalServer } = require('../integrations/postcardJournal');

const TOKEN = 'long-unpredictable-postcard-write-token-for-tests-1234';
const CTX = Object.freeze({ ark_actor_id: 'owner', rank: 100, store_id: 1 });
const records = [];
let calls = [];
async function dispatch(packet, ctx) {
  calls.push({ packet, ctx });
  if (packet.action === 'artifact.create') {
    const artifact = { ...packet.payload, id: 'postcard-' + (records.length + 1) };
    records.push(artifact);
    return { ok: true, data: { artifact } };
  }
  if (packet.action === 'artifact.search') {
    return { ok: true, data: { artifacts: records } };
  }
  throw new Error('unexpected action');
}
async function run(testFn) {
  records.length = 0; calls = [];
  const gw = await createPostcardJournalServer({ dispatch, ctx: CTX, journalKey: 'still-here', writeToken: TOKEN });
  try {
    async function request(method, pathname, data, headers = {}) {
      return new Promise((resolve, reject) => {
        const r = http.request({ hostname: '127.0.0.1', port: gw.port, method, path: pathname,
          headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, res => {
          let raw = '';
          res.on('data', x => { raw += x; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(raw) }));
        });
        r.on('error', reject);
        r.end(data ? JSON.stringify(data) : undefined);
      });
    }
    await testFn(request);
  } finally { await gw.close(); }
}

test('POST creates only a private journal draft; no caller privilege escalation', async () => {
  await run(async request => {
    const data = { title: 'Mailbox', text: 'A story from yesterday.',
      status: 'published', visibility: 'global', artifact_type: 'task', context: { public_journal_key: 'other' } };
    assert.equal((await request('POST', '/v1/journal/postcards', data)).status, 401);
    const result = await request('POST', '/v1/journal/postcards', data, { authorization: 'Bearer ' + TOKEN });
    assert.equal(result.status, 201);
    assert.equal(result.json.status, 'draft');
    assert.equal(records[0].artifact_type, 'journal');
    assert.equal(records[0].visibility, 'private');
    assert.equal(records[0].status, 'draft');
    assert.equal(records[0].context.public_journal_key, 'still-here');
    assert.equal(calls[0].packet.action, 'artifact.create');
    assert.equal(calls[0].ctx.ark_actor_id, CTX.ark_actor_id);
    assert.deepEqual((await request('GET', '/v1/journal/postcards')).json.postcards, []);
  });
});

test('GET returns only explicitly published, global matching journal entries and minimal fields', async () => {
  await run(async request => {
    records.push(
      { id: '1', artifact_type: 'journal', status: 'published', context: { visibility: 'global', public_journal_key: 'still-here' }, title: 'A postcard', body: 'hello', created_by: 'private-id' },
      { id: '2', artifact_type: 'journal', status: 'draft', context: { visibility: 'global', public_journal_key: 'still-here' }, body: 'private draft' },
      { id: '3', artifact_type: 'journal', status: 'published', context: { visibility: 'private', public_journal_key: 'still-here' }, body: 'private item' },
      { id: '4', artifact_type: 'journal', status: 'published', context: { visibility: 'global', public_journal_key: 'someone-else' }, body: 'another journal' },
      { id: '5', artifact_type: 'note', status: 'published', context: { visibility: 'global', public_journal_key: 'still-here' }, body: 'wrong type' },
    );
    const result = await request('GET', '/v1/journal/postcards');
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.postcards, [{ id: '1', title: 'A postcard', text: 'hello', published_at: null }]);
    assert.equal(result.headers['access-control-allow-origin'], '*');
    assert.deepEqual(calls[0].packet.payload, { artifact_type: 'journal', status: 'published', context: { public_journal_key: 'still-here' }, limit: 100 });
  });
});

test('rejects malformed, oversized, browser-origin and unauthorized writes', async () => {
  await run(async request => {
    const auth = { authorization: 'Bearer ' + TOKEN };
    assert.equal((await request('POST', '/v1/journal/postcards', { text: 'hi' }, { ...auth, origin: 'https://evil.example' })).status, 403);
    assert.equal((await request('POST', '/v1/journal/postcards', { text: '' }, auth)).status, 400);
    assert.equal((await request('POST', '/v1/journal/postcards', { text: 'x'.repeat(9000) }, auth)).status, 400);
    assert.equal((await request('POST', '/v1/journal/postcards', { text: 'x'.repeat(14000) }, auth)).status, 413);
    assert.equal((await request('DELETE', '/v1/journal/postcards')).status, 405);
    assert.equal((await request('GET', '/v1/other')).status, 404);
    assert.equal(records.length, 0);
  });
});
