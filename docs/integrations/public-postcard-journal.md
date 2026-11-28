# Public postcard journal endpoint (opt-in host adapter)

This integration provides a small text-only journal API for a **single owner-selected collection**. It does **not** modify ARK Core, the owner-only Mission Control gateway, or the artifact schema.

## Routes

- GET /v1/journal/postcards — public, read-only JSON feed. Only journal artifacts with all of the following properties can appear:
  - artifact_type = journal
  - status = published
  - context.visibility = global
  - context.public_journal_key = configured collection slug
  - not archived
- POST /v1/journal/postcards — requires Authorization: Bearer <writeToken>, JSON with a nonempty text string (at most 8,000 chars), and optional title (at most 140 chars). Creates a **private, draft journal artifact**, ignoring any caller-supplied status, context, visibility, store, or artifact type. Returns its ID and draft status.

**Hard invariant: `background_noise` is never public**, even if the journal is published. The adapter must never serialize it in any public feed, search result, metadata expansion, preview, or export. Do not add a switch to expose it. If an author wishes to share a surrounding detail, they must explicitly incorporate that detail into the separately approved public story; the source background noise remains private.

The GET response is an intentionally tiny public projection (ID, title, text, published_at). It does not return source traces, actor identifiers, raw metadata, or other journal records. Postcards are plain text, not HTML/Markdown rendered by this adapter. Hosts must HTML-escape client rendering to avoid injecting untrusted content.

## Wiring into an authorized host

The adapter exports a Node HTTP handler and a small standalone server helper, both requiring an explicitly configured ARK dispatcher, an authorized **server-owned** context for the intended vessel, a journal slug, and a secret token.

\`\`\`js
const { createPostcardJournalServer } = require('./integrations/postcardJournal');
const { bootstrap } = require('./core/bootstrap');
const { dispatch } = require('./core/dispatch');

// Configure ARK's intended host/storage/identity using the existing
// authorized host boot procedure before this snippet.
await bootstrap(hostConfig);
const gateway = await createPostcardJournalServer({
  dispatch,
  ctx: authorizedServerOwnedVesselContext,
  journalKey: 'still-here',
  writeToken: process.env.POSTCARD_WRITE_TOKEN,
}, { host: '127.0.0.1', port: 3101 });
\`\`\`

The variables hostConfig and authorizedServerOwnedVesselContext in this example are **host-supplied placeholders**, not exported ARK APIs. Do not populate these from HTTP headers, query strings or caller-supplied JSON. Do not commit the token. Configure a random secret of at least 32 bytes and protect it like an API key. This integration deliberately requires explicit host setup; there is no auto-enabled public listener.

**Public deployment requires additional host work:** configure HTTPS/TLS termination and a reverse proxy to this listener or mount the handler in a trusted HTTP platform; impose per-IP/authenticated-user rate limits, request timeouts, and operational abuse controls at the edge. Never expose the existing ark serve /api/action endpoint, its bearer token, or its privileged actor context to the public. For Vercel/serverless deployment, mount the handler in a compatible request adapter with durable cloud-backed storage; do not expect an in-process SQLite database or a long-lived local listener to persist across serverless invocations.

## Example write

\`\`\`sh
curl -X POST https://YOUR-HOST/v1/journal/postcards \
  -H "Authorization: Bearer $POSTCARD_WRITE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title":"The Mail Bag","text":"When I was young, we trained on a postal bag stuffed with newspapers."}'
\`\`\`

Response:

\`\`\`json
{"ok":true,"id":"<generated-artifact-id>","status":"draft"}
\`\`\`

**Review and publication happen separately through the authenticated ARK owner interface**, using the existing governed artifact.update action on that specific ID:

\`\`\`json
{
  "action": "artifact.update",
  "payload": {
    "artifact_id": "<generated-artifact-id>",
    "status": "published",
    "context": { "visibility": "global" }
  }
}
\`\`\`

The journal key remains part of the existing context during the update. The artifact appears in the public feed only after **both** publication requirements are satisfied. Do not publish private conversations or personal details without explicit review.

## Limitations and next tasks

- No third-party anonymous write: the POST route accepts arbitrary *text content*, not arbitrary unauthenticated authors. A public guestbook would need anti-spam moderation, separate submitter identity and a tighter security design.
- The GET currently returns up to 100 matching entries and does not paginate. Add cursor pagination and cache policy before a high-volume deployment.
- Any later optional `background_noise` POST field must be stored privately and excluded from all public DTOs with allowlist tests; publication must not change that rule.
- No automatic assistant-to-ARK publishing: an assistant must have an authorized connector or API credential; a conversation alone does not confer network access.
- The token grants only intake of **drafts** in one journal collection, but the backing host identity must still be carefully scoped and protected. A further application-specific capability dedicated to journal submissions is preferable to a broad owner context before third-party use.
- Automated tests cover HTTP filtering and request handling with a fake governed dispatcher; full end-to-end ARK/SQLite and remote-host deployment remain to be validated by the implementation owner.

This intentionally small adapter demonstrates public journal projections without making the ARK runtime itself a public service.
