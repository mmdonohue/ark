'use strict';

// Opt-in HTTP adapter, independent of the token-protected, loopback ark serve.
// Host supplies the configured dispatch and server-owned ARK identity.
// POST creates private drafts only; GET exposes only explicitly published entries.
const http = require('node:http');
const crypto = require('node:crypto');
const MAX_BYTES = 12 * 1024;

function send(res, status, body, publicRead = false) {
  const headers = { 'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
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
    && a.context?.visibility === 'global'
    && a.context?.public_journal_key === journalKey
    && (a.inactive === false || a.inactive === 0 || a.inactive == null);
}

function createPostcardJournalHandler({ dispatch, ctx, journalKey, writeToken }) {
  if (typeof dispatch !== 'function' || !ctx || typeof ctx !== 'object') {
    throw new Error('Configured dispatch and server-owned ARK context are required');
  }
  if (!valid(journalKey, 100) || !/^[a-z0-9][a-z0-9_-]*$/.test(journalKey)) {
    throw new Error('journalKey must be an explicit collection slug');
  }
  if (!valid(writeToken, 4096) || Buffer.byteLength(writeToken) < 32) {
    throw new Error('writeToken must be a secret of at least 32 bytes');
  }

  return (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname !== '/v1/journal/postcards') return fail(res, 404, 'NOT_FOUND');
    if (req.method === 'GET') {
      return Promise.resolve().then(() => dispatch({
        action: 'artifact.search',
        payload: { artifact_type: 'journal', status: 'published',
          context: { public_journal_key: journalKey }, limit: 100 },
        meta: { source: 'public-postcard-read' },
      }, { ...ctx, source: 'public-postcard-read' }))
        .then(result => {
          if (!result?.ok || !Array.isArray(result.data?.artifacts)) return fail(res, 502, 'CATALOG_UNAVAILABLE');
          const postcards = result.data.artifacts.filter(a => isPublicPostcard(a, journalKey))
            .map(a => ({ id: a.id, title: a.title || null,
              text: a.body || '', published_at: a.published_at || null }));
          return send(res, 200, { ok: true, postcards }, true);
        }).catch(() => fail(res, 502, 'CATALOG_UNAVAILABLE'));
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
        }, { ...ctx, source: 'postcard-submission' });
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
module.exports = { createPostcardJournalHandler, createPostcardJournalServer, isPublicPostcard };
