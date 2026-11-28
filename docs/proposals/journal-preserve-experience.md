# ARK Journal: Preserve the Experience

**Status:** Implementation guide / design PR. No journal action, schema migration, or live endpoint is implemented by this PR.

**Design statement:** **A journal preserves the experience, not merely the account of it.**

**Hard privacy invariant: `background_noise` is NEVER public.** It is private journal context for the owner and explicitly authorized private collaborators, even when the narrative/postcard is published. No publish flag, export option, public API parameter, template setting or owner-facing public toggle may expose this field directly. To share a detail, the author must deliberately write or copy it into a separately reviewed public narrative; the original `background_noise` remains private.

## 1. Why this exists

In a conversation about technical work, a person may recall a childhood story, a physical sensation, a setting, or an apparently unrelated memory. A polished postcard captures what happened, but not necessarily the circumstances in which it was remembered.

ARK's journal should retain **two moments**:

1. **Experienced time:** the time/place/circumstances of the remembered event (often approximate or unknown).
2. **Captured time:** the moment the person told, wrote, or remembered the experience, including the surrounding context.

A journal does not require the contributor to decide now which tangents will matter years later. Context may become a separate artifact later without ceasing to belong to the original capture.

## 2. Journal artifact shape

Use existing ARK `artifact_type: journal`, `body`, `context`, `metadata`, `status`, and `artifact_relations` where possible. This is not a new database table or a duplicate journal store.

**`background_noise` is a specific first-class field in the journal domain contract**, not a synonym for audio noise, not an automatic summary, and not a disposable catch-all.

It means **the surrounding context of the experience or its recollection**: what else was happening, the conversation or work that triggered the recollection, stray observations and digressions, feelings or sensory detail volunteered by the author, and what was happening when the story was captured.

Suggested conceptual payload:

```json
{
  "artifact_type": "journal",
  "title": "The Mail Bag",
  "body": "The account or story, in the author's own words.",
  "background_noise": "We were discussing ARK architecture when I remembered this...",
  "experienced_at": {
    "value": null,
    "precision": "unknown"
  },
  "captured_at": "system-assigned timestamp",
  "source": {
    "kind": "conversation",
    "reference": "optional, private by default"
  },
  "status": "draft",
  "visibility": "private"
}
```

**Storage decision for the first implementation:** because the present `artifact.create` action persists generic `body` plus a `context` object, store the journal field as **`context.background_noise`** under a clearly defined journal template/domain schema. Expose it as `background_noise` in journal-specific actions and public contracts. Do not silently add a top-level DB column or tell clients that plain `artifact.create` accepts an undocumented top-level field. If the existing template system offers a better stable field mapping, document it and use that instead.

Distinguish:
- `body`: the narrative account.
- `background_noise`: the surrounding context, including the circumstances of recollection.
- `source`: trace or reference supporting the capture (private unless explicitly released).
- `experienced_at`: when the remembered event occurred, possibly vague or unknown.
- `captured_at`: when this journal entry was recorded, server-controlled.
- `postcard`: a derived, optionally polished **publication representation**, not a substitute for the source journal.

Do not infer dates, feelings, motives, or sensory details as though the author asserted them. Preserve uncertainty and attribution.

## 3. Capture and provenance

A journal capture should be able to originate from direct author text, a conversation excerpt, a voice transcript, an agent-assisted draft, or another authorized ARK artifact.

Keep three distinguishable layers:

1. **Source evidence** — the supplied text/excerpt and provenance reference, subject to source access restrictions.
2. **Journal capture** — body and background noise, with authorial ownership and capture timestamp.
3. **Public postcard** — an explicitly selected/polished representation, published only by the owner.

An assistant or agent can be a contributor/steward. **The author owns the journal.** An AI assistant is not automatically the owner, publisher, or source of truth about the author's experience.

A captured memory can reference a previous artifact or conversation using governed `artifact.relate` or existing provenance mechanisms. Do not copy entire private chats into public metadata.

When an author edits the story, preserve appropriate source attribution and revision history. No silent replacement of original text; publication shouldn't overwrite the original journal capture.

## 4. Experience context must remain editable and independent

- Background noise can be long-form prose. It is **not** required to be concise, categorized, or ranked by relevance.
- It is optional. Do not hallucinate it when missing.
- It can be added later without changing the journal's primary `body`.
- It can refer to multiple unrelated contemporaneous subjects; these are not errors.
- **Background noise is always private, including when the story/postcard is public.** It cannot be made public by a field-level visibility setting.
- It is **never** included in public search, feeds, exports, previews, snippets, metadata, logs returned to public callers, or postcard API responses. Public DTOs use explicit allowlists.
- A later `journal.promote_context` or equivalent could derive a new artifact from part of the background noise, with explicit attribution and original link; defer this until there is a concrete use case.

## 5. Suggested governed actions

Implement domain operations through ARK's existing PCER/dispatch/capability/ledger model:

| Action | Purpose | Governing requirement |
| --- | --- | --- |
| `journal.capture` | Create a private journal with body, background noise and provenance | authenticated, scoped contributor; cannot set publication |
| `journal.get` | Retrieve the journal with controlled context | existing artifact read visibility and scope |
| `journal.revise` | Update body and/or background noise independently | owner or explicitly delegated editor; ledgered |
| `journal.prepare_postcard` | Create preview/draft public representation, redacting private material | no public write; provenance back to journal |
| `journal.publish_postcard` | Publish the approved representation | separate owner authorization + deliberate visibility selection |

**First implementation slice may be narrower:** use existing `artifact.create`/`artifact.update` and their governed dispatch as an adapter, provided journal-specific validation, provenance, owner scope and publication gates are demonstrably enforced. Avoid another parallel action engine or direct DB write path.

## 6. Compatibility with postcard endpoint PR #64

PR #64 introduces an optional `/v1/journal/postcards` HTTP adapter that:
- creates private draft journal entries for token-authorized submissions;
- exposes a small public projection of specifically published/global journal entries;
- is not yet a general-purpose public deployment.

This journal work should **not** be entangled with HTTP transport. Integrate after both PRs are reviewed.

**Important integration contract:** PR #64 currently accepts `title` and `text` only. Once journal capture exists, add an optional **`background_noise`** property to private draft submission, validated and stored as `context.background_noise`; do not publish it in GET by default. Keep the public response as a deliberately selected postcard projection rather than leaking private journal context. That follow-up should be a separate implementation change with privacy tests.

## 7. Implementation steps for Claude — one PR at a time

### PR A — Journal domain contract + capture

1. Inspect `actions/ArtifactActions.js`, `core/dispatch.js`, `actions/TraceActions.js`, `core/TemplateResolver.js`, `domain/Artifact.js`, existing journal templates/captures, and relevant tests, **at current branch head**.
2. Document actual vs proposed journal behavior before editing code. GitHub code search did not reveal an existing literal `background_noise` field on ARK `main` at the time of this plan; verify locally before concluding it is absent.
3. Add minimal journal validation/normalization and a governed capture API. Store `background_noise` in the existing context JSON field unless the audited template infrastructure provides a superior native mapping.
4. Reject caller overrides of actor, captured timestamp, scope, public visibility or published status during capture.
5. Ensure a new journal is private/draft by default and the background noise remains independently readable/editable by the authorized owner.
6. Test offline SQLite vessel flow, authorization/ownership, absent/empty background noise, long Unicode text and provenance linkage.
7. Open a reviewable implementation PR and **stop**.

### PR B — Experience revisions and provenance

- Support independent revisions of `body` and `background_noise` with history.
- Model captured time separately from experienced time, retaining uncertainty.
- Link a journal to prior artifacts/sources without granting broader access.
- Tests must show revising narrative does not accidentally discard context; vice versa; private source references do not enter public projections.

### PR C — Postcard derivation / publication integration

- Distinguish original journal capture from derived edited postcard.
- Integrate with PR #64's optional endpoint using private `background_noise` on intake and **unconditionally excluded** background noise from every public representation and public API, irrespective of publication status or caller-supplied fields.
- Require deliberate owner approval for public status/visibility; AI or public readers cannot approve.
- Verify redaction of private context, source excerpts, internal IDs, and sensitive data.

### PR D — Authoring and discovery UI (optional, later)

- Journal editor shows Narrative and Background Noise as separate editable fields.
- Show captured vs experienced time separately.
- Offer a public postcard preview showing exactly what will be published.
- Public postcards can link to other publicly approved artifacts, never to protected source data by default.

## 8. Acceptance criteria

- A new journal has a narrative, independent background noise, and server-controlled capture provenance.
- Preserves both the time of experience (if known) and the time of recollection/capture.
- Background noise is preserved verbatim where supplied; optional and never fabricated.
- An authorized owner can edit background noise without destroying the story or source trail.
- A public postcard contains only explicitly released text and safe publication metadata. The `background_noise` property must NEVER appear in public outputs, including optional expansions, public search, embedded content or export formats.
- A private journal cannot be retrieved through the public postcard feed even when another field resembles a published record.
- A published journal with `context.background_noise` NEVER discloses that value publicly, even when the client requests an expanded representation or otherwise attempts to select fields.
- Agent attribution never overwrites human ownership.
- All writes use governed ARK dispatch and produce normal audit/provenance evidence.
- Existing ARK tasks, isolated worktrees, Mission Control and CLI remain unaffected.
- Tests cover both successful captures and denied publication/private reads.

## 9. Non-goals

- Automatically archiving every conversation.
- Automatically publishing anecdotes without author review.
- Treating background noise as physical sound recordings only.
- Sentiment inference or automatic personal profiling.
- Replacing ARK's generic artifact/provenance engine.
- A new MemTown, ZuZu, or Seravanna dependency.
- Requiring a cloud service for local journal capture.

**Guiding rule: Preserve the experience. The publishable story is only one possible view of it.**
