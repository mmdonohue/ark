# Public postcard journal endpoint (opt-in host adapter)

A small text-only journal API for **one owner-selected collection**. It doesn't
change the owner-only Mission Control gateway or the artifact schema. Its only
Core addition is `with_body` on `artifact.search`: the same rows under the same
rules, plus `body` and `published_at`.

## Routes

- `GET /v1/journal/postcards`: a public, read-only JSON feed. It is read as
  an anonymous **GUEST** of the configured store, so ARK's own store and
  visibility rules decide what's visible, and the adapter's filter is a second
  check. An entry appears only if:
  - `artifact_type` is `journal` and `status` is `published`
  - `context.visibility` is `public`
  - `context.public_journal_key` is the configured collection slug
  - it isn't archived

  The response is cached for 30 s (`cache-control: public, max-age=30`),
  so the route can't be used to hammer the database. It returns at most 100
  entries.
- `POST /v1/journal/postcards`: requires `Authorization: Bearer <writeToken>`
  and JSON with a non-empty `text` (at most 8,000 characters) and an
  optional `title` (at most 140). It creates a **private draft** journal
  artifact. Any caller-supplied status, context, visibility, store or type is
  ignored. It returns the new ID and `status: "draft"`.

The feed returns exactly `{ id, title, text, published_at }` per entry: no
actor identifiers, metadata or other records. Postcards are plain text, so
clients must HTML-escape them when rendering.

## Wiring into a host

```js
const { createPostcardJournalServer } = require('./integrations/postcardJournal');
const { bootstrap } = require('./core/bootstrap');
const { dispatch } = require('./core/dispatch');

await bootstrap(hostConfig);
const gateway = await createPostcardJournalServer({
  dispatch,
  // A dedicated non-owner actor (rank < 100) of the vessel's store.
  ctx: { ark_actor_id: 'postcard-writer', store_id: 1, rank: 10, role: 'USER' },
  journalKey: 'still-here',
  writeToken: process.env.POSTCARD_WRITE_TOKEN,
}, { host: '127.0.0.1', port: 3101 });
```

- **`ctx` is the writer.** The adapter refuses an owner-rank or delegated
  context, so the write token never carries owner authority. A leaked token
  can add drafts, but it can't publish, read private data or act as the
  owner.
- **Never build `ctx` from the request.** Don't take it from HTTP headers,
  query strings or caller JSON.
- **`writeToken`:** a random secret of at least 32 bytes. Don't commit it.
- **Nothing starts on its own.** There is no auto-enabled listener.

A public deployment still needs host work:
- TLS termination and a reverse proxy
- per-IP rate limits and request timeouts at the edge
- never exposing `ark serve`'s `/api/action`, its token or its owner context

On serverless, mount the handler with durable cloud storage. An in-process
SQLite file won't persist across invocations.

## Example write

```sh
curl -X POST https://YOUR-HOST/v1/journal/postcards \
  -H "Authorization: Bearer $POSTCARD_WRITE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title":"The Mail Bag","text":"When I was young, we trained on a postal bag stuffed with newspapers."}'
```

```json
{"ok":true,"id":"<generated-artifact-id>","status":"draft"}
```

## Publishing

The owner reviews and publishes through the authenticated ARK owner interface.
`artifact.update` merges `context`, so the journal key is kept:

```json
{
  "action": "artifact.update",
  "payload": {
    "artifact_id": "<generated-artifact-id>",
    "status": "published",
    "published_at": "2026-11-29T12:00:00.000Z",
    "context": { "visibility": "public" }
  }
}
```

An entry shows up within 30 s of being published. Archiving it
(`artifact.archive`) removes it.

## Limitations

- The POST accepts arbitrary text from whoever holds the token. It is not
  an anonymous guestbook, which would need moderation and submitter
  identity.
- There is no pagination beyond 100 entries.
- Tests run the adapter against the real `dispatch()` and SQLite. A
  remote-host deployment hasn't been tested.
