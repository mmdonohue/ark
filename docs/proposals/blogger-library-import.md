# Import Blogger journals with the Library Agent

**Status** Proposed follow-up to [ARK #93](https://github.com/mmdonohue/ark/pull/93).

Bring an old Blogger journal into a private Ark from an official export. Keep posts and music references together so the owner can review the journal before deciding what to keep or publish.

## Pipeline

1. Accept a Google Takeout `feed.atom` or legacy Blogger XML backup as an explicit local input. Parse locally with network access and external XML entities disabled. Preserve post identity, title, body, dates, permalink when present, labels, draft status, and the position of music references in the post. Distinguish journal posts from static pages and comments and report those separately in the preview. Keep original HTML as inert source data and sanitize rendered content.
2. Apply the workspace's preferred categories, ordered routing rules, and exclusions before asking the configured Library Agent profile to classify remaining posts. Pass bounded excerpts and stable references to the agent. Validate suggested categories, groupings, sub-Arks, and local audio matches against the proposed inventory. Route unplaced entries to Ephemera and surface uncertain matches for review.
3. Produce a dry-run preview using the Library Agent proposal and approval flow. Show each entry in chronological order with its category, music, and any changes the agent suggested. Allow keeping or skipping posts, removing an individual music reference, and bulk actions such as removing all confirmed unavailable references. Keep unchecked links distinct from confirmed unavailable links. The default parse makes no outbound requests and leaves music availability unchecked unless there is local evidence or the owner opts into a separate check.
4. Apply the approved selection in one batch. Pin the reviewed selection and resolved rules/profile to the proposal hash, and recheck the source and selected local audio fingerprints. Create private journal artifacts with source provenance and attach matched local audio through ARK's media model. Keep retained unmatched music references as references. Reuse existing Library apply protections, including rollback and safe retry. The original backup stays intact. Publishing is a separate action.

## Proposed workspace YAML

The field names are illustrative and should align with the workspace import configuration as that lands.

```yaml
import:
  source: blogger
  file: feed.atom
  profile: blogger-journal
  root: Blogger # optional parent Ark
  preferred_categories:
    - Journal
    - Music
  rules:
    - when: { blogger_label: Mixtape }
      then: { category: Music, sub_ark: Mixtapes }
  defaults:
    drafts: keep_private
    unavailable_music: review
    unplaced: Ephemera
```

### Optional import root

The workspace can set `root` to a parent Ark name. For the example above, the preview shows `Blogger → Journal` and `Blogger → Music → Mixtapes` for categories and sub-Arks that contain approved entries. The preview identifies the destination and whether it will be created or reused. Resolve the parent in the destination Ark and pin its identity or planned creation to approval, so an unrelated Ark with the same name requires explicit selection.

With `root` omitted, category Arks sit directly under the selected destination Ark. Ephemera continues to use the existing singleton. Here, `import.root` names a destination Ark and is distinct from the Library Agent's filesystem inventory root.

Explicit routing takes precedence over agent suggestions. An import where rules cover every item can prepare its preview without a model call. MemTown can forward the workspace settings into the ARK pipeline when its configuration layer lands.

## Category Arks can be saved views

A category can be a collection with explicit membership or a saved view with a filter. A view has its own name and position in the Ark tree. The matching artifacts retain their original identity, and a single post can appear in both Journal and Music. Matching additions and edits are reflected when the view runs again.

Blogger is one source for these views. A Shopping view can use the same mechanism to match artifacts marked for shopping within its configured scope. Default the scope to the selected destination and enforce artifact visibility for the current viewer when evaluating results. Applying an import can create a configured view once and reuse it on retry. The proposal preview shows the filter and its initial matches.

```yaml
# Illustrative entries under import.views
views:
  Music:
    match: { category: Music }
  Shopping:
    match: { tag: shopping }
```

Nearby is another saved view. Its rule matches artifacts within a configured radius of a viewer-selected location. When the viewer changes the center or radius, the view returns the new matches. Use only artifact locations already visible to that viewer. Views can combine rules, for example Shopping within 10 miles.

Reuse a general ARK saved-view capability if available. If it needs its own implementation, track that as a dependency for the view portion while the Blogger parser and collection import proceed independently.

## Acceptance criteria

- A saved view shows the same artifact ID as other views or collections, updates when an artifact starts or stops matching, and excludes artifacts the viewer cannot access.

- Fixtures for Takeout Atom and legacy XML preserve chronology, labels, draft state, original IDs and music placement. Malformed and oversized input fail safely.
- With a fixture model, explicit rules win and unknown refs, invalid categories, and ambiguous audio matches are handled deterministically.
- A reviewer can skip a post, remove one music reference, or remove all confirmed unavailable references while keeping the affected journal entries. Unknown availability stays visible.
- Preview and apply place category Arks under the configured parent, or directly under the selected destination when the parent is omitted. Retry reuses the approved parent and category Arks.
- Approval binds review choices and input fingerprints. Changing the export, resolved rules or selected audio after preview requires a new approval. Retrying the same import does not create duplicates.
- Export bytes remain unchanged, artifacts are private, and no publish hooks run.
