'use strict';

// Opt-in HTTP adapter, independent of the token-protected, loopback ark serve.
// The host supplies dispatch and a server-owned writer identity.
//
// GET  reads as an anonymous GUEST of the configured store, so ARK's own
//      store and visibility rules decide what is public (context.visibility
//      'public'); the adapter's filter is a second check, not the only one.
//      Results are cached briefly, so the public route can't be used to
//      hammer the database.
// POST creates a private draft only, as a non-owner writer: a leaked token
//      can add drafts, never publish, read private data or act as the owner.
const http = require('node:http');
const crypto = require('node:crypto');
const MAX_BYTES = 12 * 1024;
const FEED_LIMIT = 100;
const FEED_TTL_MS = 30 * 1000;
const OWNER_RANK = 100;

function send(res, status, body, { publicRead = false, maxAge = 0 } = {}) {
  const headers = { 'content-type': 'application/json; charset=utf-8',
    'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store', 'x-content-type-options': 'nosniff' };
  if (publicRead) headers['access-control-allow-origin'] = '*';
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}
const fail = (res, status, code) => send(res, status, { ok: false, error: { code } });
const valid = (v, max) => typeof v === 'string' && !!v.trim() && v.length <= max && !v.includes('\0');

function authorized(header, token) {
  const expected = Buffer.from('Bearer ' + token);
  const got = Buffer.from(header || '');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

function isPublicPostcard(a, journalKey) {
  return a?.artifact_type === 'journal' && a.status === 'published'
    && a.context?.visibility === 'public'
    && a.context?.public_journal_key === journalKey;
}

// The public projection: these four fields and nothing else.
const project = a => ({ id: a.id, title: a.title || null, text: a.body || '', published_at: a.published_at || null });

function createPostcardJournalHandler({ dispatch, ctx, journalKey, writeToken, now = Date.now }) {
  if (typeof dispatch !== 'function' || !ctx || typeof ctx !== 'object') {
    throw new Error('Configured dispatch and a server-owned writer context are required');
  }
  if (!ctx.store_id || !(ctx.ark_actor_id || ctx.user_id)) {
    throw new Error('The writer context must name a store and an actor');
  }
  if ((ctx.rank ?? 0) >= OWNER_RANK || ctx.delegation) {
    throw new Error('Use a dedicated non-owner writer: the write token must not carry owner authority');
  }
  if (!valid(journalKey, 100) || !/^[a-z0-9][a-z0-9_-]*$/.test(journalKey)) {
    throw new Error('journalKey must be an explicit collection slug');
  }
  if (!valid(writeToken, 4096) || Buffer.byteLength(writeToken) < 32) {
    throw new Error('writeToken must be a secret of at least 32 bytes');
  }
  const writer = Object.freeze({ ...ctx, source: 'postcard-submission' });
  const guest = Object.freeze({ store_id: ctx.store_id, role: 'GUEST', rank: 0, source: 'public-postcard-read' });
  let cached = null; // { at, postcards }

  async function feed() {
    if (cached && now() - cached.at < FEED_TTL_MS) return cached.postcards;
    const result = await dispatch({
      action: 'artifact.search',
      payload: { artifact_type: 'journal', status: 'published', with_body: true,
        context: { public_journal_key: journalKey, visibility: 'public' }, limit: FEED_LIMIT },
      meta: { source: 'public-postcard-read' },
    }, guest);
    if (!result?.ok || !Array.isArray(result.data?.artifacts)) throw new Error('catalog unavailable');
    const postcards = result.data.artifacts.filter(a => isPublicPostcard(a, journalKey)).map(project);
    cached = { at: now(), postcards };
    return postcards;
  }

  return (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname !== '/v1/journal/postcards') return fail(res, 404, 'NOT_FOUND');
    if (req.method === 'GET') {
      return feed()
        .then(postcards => send(res, 200, { ok: true, postcards }, { publicRead: true, maxAge: FEED_TTL_MS / 1000 }))
        .catch(() => fail(res, 502, 'CATALOG_UNAVAILABLE'));
    }

    if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED');
    if (!authorized(req.headers.authorization, writeToken)) return fail(res, 401, 'UNAUTHORIZED');
    if (req.headers.origin) return fail(res, 403, 'BROWSER_WRITE_FORBIDDEN');
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return fail(res, 415, 'JSON_REQUIRED');
    let size = 0; const chunks = []; let exceeded = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BYTES) { exceeded = true; return; }
      chunks.push(chunk);
    });
    req.on('error', () => { if (!res.headersSent) fail(res, 400, 'BAD_REQUEST'); });
    req.on('end', async () => {
      if (exceeded) return fail(res, 413, 'BODY_TOO_LARGE');
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return fail(res, 400, 'INVALID_JSON'); }
      if (!input || Array.isArray(input) || typeof input !== 'object') return fail(res, 400, 'INVALID_POSTCARD');
      if (!valid(input.text, 8000)) return fail(res, 400, 'INVALID_TEXT');
      if (input.title !== undefined && !valid(input.title, 140)) return fail(res, 400, 'INVALID_TITLE');
      try {
        // Never pass caller-supplied status, visibility, identity or scope.
        const result = await dispatch({
          action: 'artifact.create',
          payload: { artifact_type: 'journal',
            title: input.title?.trim() || 'Untitled postcard', body: input.text.trim(),
            visibility: 'private', status: 'draft',
            context: { public_journal_key: journalKey, submission_kind: 'postcard' } },
          meta: { source: 'postcard-submission' },
        }, writer);
        if (!result?.ok || !result.data?.artifact?.id) return fail(res, 502, 'CREATE_FAILED');
        return send(res, 201, { ok: true, id: result.data.artifact.id, status: 'draft' });
      } catch { return fail(res, 502, 'CREATE_FAILED'); }
    });
  };
}

function createPostcardJournalServer(config, { host = '127.0.0.1', port = 0 } = {}) {
  const server = http.createServer(createPostcardJournalHandler(config));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({
      server, port: server.address().port,
      close: () => new Promise(done => server.close(done)),
    }));
  });
}
module.exports = { createPostcardJournalHandler, createPostcardJournalServer, isPublicPostcard, FEED_TTL_MS };
