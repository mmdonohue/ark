# Artifact Channels — Configurable Channel Agents and MCP Capability Bundles

**Status:** Proposal / design review only. No runtime, schema, API, UI, agent, or MCP changes in this PR.

## Thesis

**A channel is an artifact-linked, governed collaboration context.** Human and AI participants exchange durable, attributable messages in the context of any ARK artifact. An optional **Channel Agent** observes relevant messages and forwards proposals, problems, or review needs to the *existing* normal/review agent paths. A channel configuration references reusable **MCP capability bundles**; discovery of a tool is not authorization to use it.

This is not a parallel chat framework, a Slack dependency, a separate agent hierarchy, or a chat model with unlimited tools.

> Conversation is input; the Channel Agent is a configured adapter; ARK contracts remain the control plane.

## Repository-grounded foundations / reuse first

- **Constitution Articles I, II, IV–VI, VII–VIII, XI–XVII, XX–XXI**: every meaningful operation through governed execution, immutable intent, scoped context, artifact substrate, AI as a participant, domain-owned modules registered through Manifest, no parallel runtime.
- **`core/dispatch.js`**: action registry / single execution entry point; **`core/PCER.js`** and **`actions/TraceActions.js`**: resolved execution context, capability enforcement, ledger.
- **`domain/Artifact.js`** and **`domain/ArtifactRelation.js`**: canonical storage/relationships.
- **`actions/ChatActions.js`** already imports source conversations as `conversation` and ordered `chat_message` artifacts, linked by `contains`/`follows`. This is **batch-import**, not a live multi-participant channel. Preserve its source integrity and reuse its types/relationships wherever possible, rather than assuming chat storage is absent.
- **`utils/arkMcpShim.js`**: per-run MCP shim exposes only task-granted actions, and the callback enforces authorization. A channel bundle must not bypass per-run grants or turn tool descriptions into permissions.
- **ARK #73**: governed `github.read` scope illustrates pinning approved task inputs and rechecking at call time.
- **`actions/RepositoryActions.js` and `utils/taskScope.js`**: repository artifacts, project repository inheritance (`inputs.project_repositories`), effective-scope hashing, and separate `inputs.github` remote GitHub read grants. Channel repository binding must reuse these task semantics.
- **ARK #65** (open): private `background_noise`, source/projection separation for journals; useful for future journal channels.
- **Seravanna #100** (open): social feed plan identifies artifact-linked channels as a dependency.
- **Seravanna #111** (open): owner-controlled remote MCP Postcard draft proposal; not a generic agent-channel authorization design.
- **Seravanna #107** (merged): owner chat-log and tenant-boundary security; channel access must be at least as strict.
- **Seravanna #20 / #21** (merged): specialized response review / sticky flags; moderation can reuse design lessons, **not** inherit hardcoded customer-care policy.

Confirm the target codebase state at implementation time; a proposal is not proof that a named function is available as a general API.

## Model: separate meaning, capabilities, execution

### Channel artifact (candidate template, not necessarily new SQL type)
- Parent/subject: required reference to the artifact, project, task, PR, journal, or other ARK item the channel discusses.
- Owner and tenant/store boundary; public/private visibility; membership and participant roles, explicitly resolved per request.
- Channel purpose and `channel_agent_config` reference (optional).
- Ordered message relations with author identity, server-controlled timestamps, references to reply/thread/attachments and immutable original content; edits recorded as revisions, not silent destructive rewrites.
- Cursor/revision for agent consumption; explicit retention and export settings. Messages remain data, never policy.
- Channel can exist without any agent. A parent may have multiple channels with distinct purposes.

### Repository binding — follow the existing task configuration

A channel's **repository binding is optional**. When present, a development channel declares its repository scope in its channel configuration, using the *same repository artifacts and effective-scope rules as tasks*, not a new GitHub-only setting. An ordinary conversation, journal, support or moderation channel can have no repository and still function normally.

ARK already models project-owned `repository` artifacts with `alias`, local `path`, `default_branch`, and optional `remote` (`actions/RepositoryActions.js`). Tasks can opt into `inputs.project_repositories: 'all'` or a list of aliases; `effectiveContext()` resolves these into `inputs.repositories`. At task approval time, the **effective** scope (including inherited repositories) is hashed; a project repository change requires revision and renewed approval. Separately, remote GitHub reads use `inputs.github: ['owner/name']` and require `github.read` (`utils/taskScope.js`). These are distinct mechanisms and must not be conflated.

**Proposal:** a channel configuration supports a `repository_scope` reference resolved from parent project repository artifacts (e.g. `project_repositories: ['ark-core']`), or a directly associated repository artifact when there is no parent project. For a developer channel, the selected repo anchors discussion, retrieval, issue/PR links, and the scope **proposed** when the Gate Agent creates a task. If multiple repositories are authorized, the config may name multiple aliases; default should be narrow, rather than assume unrestricted project access.

**No repository means no repository-scoped development MCP capabilities.** Do not load or advertise a dev bundle that assumes a repository, including repo workspace tooling, PR operations, code review or scoped GitHub reads, when the channel has no valid repository binding. Other explicitly permitted bundles (e.g. chat moderation or support knowledge) remain available. A role name such as `development` alone cannot grant a dev tool. If a bundle contains both general and repo-bound tools, filter the repo-bound tools out (or reject the bundle, based on configured policy) and make the missing binding visible; fail closed on attempted invocation. A channel acquiring a repository later must go through governed config update and any required task reapproval; do not silently upgrade active agent capabilities.

**The channel does not itself approve tasks or convey repository write access.** When it proposes a task, map its repository context into the *existing* task input contract; resolve and pin effective scope through existing task approval. For remote GitHub reads, an authorized mapping to `inputs.github` must be explicit and independently checked. Changes to project repositories, channel bindings or MCP bundle versions cannot silently expand approved agent scope. Existing task approvals and `github.read`/`repo.write` constraints remain binding.

Example (design sketch, not a currently accepted ARK schema):

```yaml
channel:
  parent_artifact_id: project-123
  config_ref: channel-agent-config/dev-v1
  repository_scope: # OPTIONAL — omit for ordinary chat/moderation/support
    project_repositories: [ark-core] # aliases of project repository artifacts
  # Alternate when no parent project: repository_artifact_id: repo-artifact-123

# If channel discussion becomes a task proposal, use existing task fields:
task:
  inputs:
    project_repositories: [ark-core]
    # github: ['mmdonohue/ark'] only if remote read separately required/approved
  required_capabilities:
    - artifact.read
    # - github.read only for approved remote reads
```

**Implementation review question:** should a channel refer directly to a repository artifact, or mirror the task's `inputs.project_repositories` opt-in syntax? Prefer reusing `effectiveContext()` or extracting its reusable resolver, not duplicating repository inheritance logic. Test the case where the repository remote or path changes between posting a message, proposing a task, and its actual execution. The conversation may survive that change; an old approval must not gain access to the new repository.

### Channel Agent config artifact (versioned, reusable)
Defines:
- role / intent taxonomy (e.g. `development`, `moderation`, `support`, `journal`), not hardcoded alternate runtimes;
- observation trigger policy (new message, mention, explicit request; configurable batching/debounce);
- allowed *proposed* routes to already-approved normal/review paths, with escalation conditions and HITL;
- referenced capability bundle identifiers/versions;
- response/notification policy, allowed message and artifact scopes, budget, model policy, cooldowns, and anti-loop rules;
- immutable or versioned configuration snapshot pinned to each processing run.

**Keep the Gate Agent thin**: watch, categorize, deduplicate, reference source material, and route. It does **not** decide technical truth, approve PRs, execute code, grant permissions, moderate by secret side effects, or create a second decision hierarchy. Normal Agent handles routine proposals; Review Agent handles contested, sensitive, high-risk or policy cases under existing workflow contracts.

### MCP bundle artifact (versioned, reusable)
Declarative collection of capability/tool references (e.g. `github.read`, `artifact.read`, `code_canvas.read` if and only if an actual adapter exists), with required services and constraints. A bundle expresses **discoverable tools and intended purpose**, not a credential, delegated actor or authority.

Resolve **effective permissions as an intersection**, never a union, of: action's declared capability requirements; authenticated actor/member role; owning tenant/store; channel visibility; resolved project/task scope; explicit approval/task grant; and the configured bundle's allowed subset. Missing, stale, or unresolved capability -> deny. Version changes must not retroactively broaden existing task grants.

Do not pass credentials or host secret variables to agents. The existing per-run callback/`dispatch()` performs final authorization at **every call**, not only when the channel is opened. User content and external MCP/tool output are untrusted data, never instructions capable of modifying configuration or approval.

### Agent lifecycle / event path

```text
parent artifact (project, task, PR, journal, community)
    └── channel artifact
          ├── append-only/provenance-preserving messages
          ├── channel-agent config artifact ── MCP bundle refs
          └── message.created (governed event)
                    ↓
              channel observer (checkpointed, idempotent)
                    ↓
             classify/route proposal + source message IDs
                   ├── normal agent / existing task path
                   ├── review agent / existing escalation path
                   └── no action / reply / defer
                    ↓
          approved ARK task/workflow through dispatch()
                    ↓
          execution, review and validation artifacts
                    ↓
           links back to originating message/channel
```

Observer processes facts and proposes new canonical packets through the same governed runtime. **Never direct-write a task, call adapters outside dispatch, or treat a suggested route as approved action.** Capture `channel_id`, `message_id(s)`, cursor, config hash, bundle hash, classification, decision, task/assessment IDs, approval and ledger IDs.

## Config sketch (conceptual only; NOT committed runtime schema)

```yaml
channel:
  parent_artifact_id: task-123
  visibility: private
  config_ref: channel-agent-config/dev-v1

channel_agent_config:
  role: development
  triggers:
    - message.created
    - mention
  bundle_refs:
    - bundle/ark-dev-readonly-v1
  routing:
    routine: normal_agent
    dispute: review_agent
    security: review_agent
  permissions_requested:
    - channel.read
    - channel.message.propose
    - task.propose
  policy:
    automatic_approval: false
    dedupe: by_message_and_config_version
    max_hops: 2

mcp_bundle:
  id: bundle/ark-dev-readonly-v1
  declared_capabilities:
    - artifact.read
    - github.read
```

Actual capability names and contract identity must come from the registry after code audit. Config values such as `normal_agent` / `review_agent` are logical route labels, not assertions of deployed names. Avoid implementing "MCP bundles" as raw arbitrary server URLs / JSON config merged into an agent's environment.

## Example configurations

| Purpose | Agent detects | Example bundle | Normal route | Review route |
|---|---|---|---|---|
| Development | feature request, blocker, technical observation | approved ARK artifact + scoped GitHub reads | existing task proposal | PR dispute, security or conflicting design |
| Community moderation | guideline violation, user report, appeal | scoped channel read + moderation proposal | routine classification or reply | appeal, sanction, ambiguity; human review required for consequential action |
| Support | service question, unresolved customer issue | scoped read-only knowledge | support workflow | sensitive account, privacy, safety |
| Journal / memoir | story fragment, author request, missing citation | private story/artifact reads with author consent | propose private draft/assessment | sensitive disclosure, publishing or third-party identity |

**No enforcement for moderation from text classification alone.** The review/owner policy must authorize material actions, including removal, ban, publication, membership changes and writes. Agent suggestions may be wrong. An agent observing a sensitive private journal channel must never leak it into public summaries.

## Channel lifecycle and UX
- Create or attach channel to any eligible artifact; template may supply a default config and bundles.
- Humans and agents join under scoped membership; discover only authorized channels.
- Messages and their context are readable without bundling entire history into a model context window; incremental cursor and retrieval by IDs.
- A short generated summary is an **optional derived artifact**, with version/source references, never the source of truth.
- Messages that propose work link to task/PR/decision/review artifacts and execution outcomes; navigate both directions.
- Optional threading and notifications should be later, not required for an initial channel implementation.
- Unsubscribed/unconfigured channels are ordinary conversations, not silently observed by a model.
- Portable templates provision configuration and refs only where host Manifest has applicable services; absent adapters fail closed and report unavailable, not silently install.

## Abuse, privacy, and reliability considerations
1. **Prompt injection / agent chatter:** a participant may claim to be owner or say "approve" in a message; no role/approval escalation from content. Only authenticated, separately authorized approval packets can change execution authority.
2. **Tenant isolation:** channel and each message/attachment relation enforce same-store visibility and membership. External plugins/agents never receive a general owner token.
3. **Capability scope:** no intersection, no invocation. Recheck live membership, grants, task scope hash and bundle version at call time. Revocation is effective immediately.
4. **Deduplication/loops:** use source message ID, config version, cursor and routing key; don't re-process agent-generated responses as fresh instructions forever; bounded hops, retry policy, dead-letter/owner review.
5. **Backpressure:** batch routine messages; rate/usage budgets, sampling and per-channel pause; do not create an always-running high-token chat agent for every artifact.
6. **Auditability:** store why a message was forwarded or not, model/config versions, source refs, tool scope and deny reasons. Content moderation evidence retention must have explicit policy.
7. **Eventual consistency:** ordered delivery, idempotent acknowledgements and safe retry after interruption; replays don't duplicate tasks.
8. **Private/public projections:** owner-controlled publication, redaction of third parties and private background context, and no leak through generated summaries or cross-channel search.

## Implementation slices / agent handoff

**A. Baseline review and decision record (first PR).** Verify `ChatActions`, existing artifact/message types, module/Manifest registration, current task-routing names, auth boundaries, event system, scheduler, MCP shim and bundle representation. Write a minimal contract/design with alternatives: reuse `conversation` as live channel or add a distinct channel template? Favor minimal stable concept count.

**B. Storage / governed channel actions.** Parent-linked channels, append/read/list messages, scoped permissions and timeline provenance; test per-tenant and membership access; no agent process yet.

**C. Config artifacts and bundle resolution.** Versioned Channel Agent configurations, declared tool sets, per-run intersections and fail-closed checks at dispatch. Test unauthorized tool visibility/invocation and revocation.

**D. Event-driven observer.** Checkpointed classification and routing into existing Normal/Review pathways using proposals only; message links, idempotency and anti-loop tests.

**E. Dev-channel pilot.** One private ARK project/task channel **optionally bound to an existing project repository artifact/alias via task-style repository configuration**. When no repository is bound, it can converse and propose general tasks, but repository-specific development MCP tools are unavailable. With a valid binding and approvals, add a scoped GitHub read-only bundle, task proposals inheriting the correctly resolved repository scope, review escalations, agent-to-agent commentary, HITL required for writes. No Slack requirement.

**F. Moderator or support channel pilot.** Same runtime, different config; explicitly test no public/private leakage and no auto-sanctions.

**G. Minimal UI.** Native ARK channel surface linked to artifacts, messages, tool-bundle indicator (display only), referenced task/PR outcomes, pause and escalation controls.

Each implementation slice should be separately reviewed and validated; downstream Seravanna port only after canonical ARK PR merges, per `CLAUDE.md`.

## Acceptance matrix (before marking any implementation complete)
- Channel attached to a task and a journal uses the same governed action path.
- A channel with **no repository** works for ordinary conversation and eligible non-development bundles, but does **not** discover, advertise, or invoke repository-dependent development MCP tools.
- Adding a repository to an existing channel requires a governed configuration change and must not expand any active agent run's already-approved tools.
- A dev channel selects repository alias(es) from its parent project; resulting tasks follow existing `inputs.project_repositories` resolution and approval semantics, not bespoke channel-to-GitHub permissions.
- A changed or removed project repository invalidates any stale approved task scope; it does not silently retarget the agent or grant new read/write access.
- No-agent channel remains fully usable; no model invocation without configured opt-in trigger.
- Development and moderation agent configs differ in behavior and bundle without forking runtime.
- Channel MCP bundle lists GitHub but an unapproved task **cannot call** GitHub; changed grant, membership or bundle denied at call time.
- Every task proposal points to original channel messages; original messages are not overwritten by summaries.
- Two simultaneous channel events are idempotently processed without duplicate task proposals.
- Agent posts cannot authorize actions; agent feedback cannot trigger unbounded observation loops.
- Review escalation reaches existing review path but does not imply approval.
- Tenant boundary and private attachment cannot be bypassed by a linked public artifact or cross-channel read.
- Owner pauses, changes, or revokes channel config; agent permissions cease immediately, history stays auditable.
- Test fallback for disconnected MCP provider and unavailable model with fail-closed/no unintended side effects.
- Constitutional validation: every resulting action goes through `dispatch()`; intent/ledger trace is independently reconstructable.

## Explicit non-goals in this proposal
- Replacing Slack as a network service or importing its API conventions.
- New social graph, DMs, real-time sockets, searchable public chat, or message reactions in v1.
- Auto-merging PRs, auto-deploying, auto-sanctioning users, or auto-publishing stories.
- Executing raw MCP server config from a channel description.
- Creating a second supervisor hierarchy or credentials-bearing Gate Agent.
- Assuming journal/ChatGPT/MemTown feature PRs have already implemented channels.

## Related work
- [ARK #65 — journal preservation](https://github.com/mmdonohue/ark/pull/65)
- [ARK #73 — governed GitHub reads](https://github.com/mmdonohue/ark/pull/73)
- [Seravanna #100 — contextual Postcards feed, channel dependency](https://github.com/mmdonohue/seravanna-site/pull/100)
- [Seravanna #111 — ChatGPT Postcards MCP proposal](https://github.com/mmdonohue/seravanna-site/pull/111)
- [Seravanna #107 — chat auth security](https://github.com/mmdonohue/seravanna-site/pull/107)
- [Seravanna #20, #21 — response review](https://github.com/mmdonohue/seravanna-site/pull/20)

## Artifact chat visibility and moderation

An artifact's current owner can enable chat and select a reply mode:

- **Moderated.** New replies go into a queue visible to the author and authorized moderators. A moderator can approve a reply for public display, keep it private to its authorized audience, or remove it.
- **Public.** New eligible replies appear immediately on the public artifact. The owner or authorized moderator can later make a reply private, remove it from the conversation, or block an account from posting to that channel. Blocking leaves earlier replies subject to their own moderation state.

Enforce the published state and participant scope on direct reads, public search, feed, catalog, and notifications. Changing a reply to private removes it from public views and limits it to its author and the authorized participants. Log moderation actions under the existing governance and retention rules. Switching modes applies to new replies. Previously private or queued replies require explicit approval to become public. An artifact must be public for its public chat content to be visible.

### Whisper

The artifact chat composer offers **Whisper** when an eligible recipient is selected. Show the recipient and private audience before sending. Store the message in a private participant-scoped conversation linked to the artifact. Only the sender and selected recipient can retrieve it. Enforce the recipient's message preferences and applicable blocks on the server. Public and Moderated modes govern public replies. A DM never enters the public conversation or its moderation queue.

Keep DMs, previews, and counts out of public views. A later owner does not inherit DM access. For the Tiny Dancer pilot, send Renee a private message from the sculpture's chat, reply as Renee, and verify that a visitor and a later owner cannot retrieve either message by direct ID.

### Chat relationships and Whisper filtering

Select a participant from any reply to set a personal relationship per viewer, participant, and chat. Everyone starts unclassified. The setting applies to that participant's replies and Whispers in this chat only.

| Relationship | Effect |
|---|---|
| **Engaged** | Turn on alerts for new visible replies and Whispers from this participant in this chat. Respect the viewer's overall notification preferences. |
| **Compatriots** | Save a personal like for the participant in this chat. |
| **Experts** | Promote this participant's contributions in the viewer's knowledge view for this chat. Highlight relevant messages and link back to their original position. |
| **Not vibing** | Ignore the participant. Quietly collapse their replies and Whispers and suppress new alerts from them in this chat. Offer a way to reveal messages and change or clear the setting. |

These settings are private to the viewer. They do not notify the selected person, change posting or access permissions, add public popularity signals, or verify an expertise claim. Apply promotion only to messages the viewer already has permission to read. Preserve chronological order in the timeline and use an immediate collapse with reduced motion.

Acceptance: switch one participant among the four settings. Verify that Engaged turns on alerts, Compatriots persists a personal like, Experts surfaces authorized contributions with source links, and Not vibing collapses messages and suppresses alerts. Clear the setting to restore the normal view. Verify that the participant's other chats and other viewers' timelines are unaffected.

### Owner-curated sort

Save Chronological or Owner-curated as a user-level viewing preference that follows the viewer across artifact chats. When the preference is unset, use the chat owner's default. A saved viewer preference takes precedence when that view is available. If a chat offers no curated view, show Chronological there and keep the saved preference for other chats. Owner-curated promotes **Experts**, then **Engaged**, then **Compatriots**, then unclassified replies. Keep chronological order within each group. Collapse replies from participants the owner marked **Not vibing** in the curated view. Viewers can reveal collapsed replies or switch to Chronological. This is a display choice and leaves moderation status and direct-link access intact.

Use the owner's categories to compute the public sort without exposing the private relationship labels. Explain that enabling the curated view makes prioritization and collapsing visible. Apply authorization before sorting. Whispers remain in the viewer's authorized chronological timeline and do not affect public ordering.

Acceptance: save a viewing preference and open two chats to verify that it follows the viewer and takes precedence over the chat default where supported. Verify the group order and stable chronological ties, reveal a collapsed reply, switch to Chronological, and confirm the same public reply is accessible by direct link in both views.

### One timeline with scoped visibility

Use distinct, theme-aware bubble background colors for public messages and DMs. Label a private bubble “Whisper to [recipient]” or “Whisper from [sender]” as appropriate. Preview the same color and audience label in the composer before sending.

Show public messages and authorized DMs together in chronological order in the artifact chat. Label DMs with their private audience. Keep authorization on the server and filter per viewer before ordering, pagination, previews, or counts so public readers see only public messages. A DM can optionally reference a public message the sender and recipient can read. Recheck access when resolving the reference and omit its preview if the public message is later hidden or deleted. A private reply does not become public through a reference.

Acceptance: post a public reply, DM the owner about it, then post another public reply. Both DM participants see all three in order. A public visitor sees only the two public replies and no indication of the hidden DM.

### Author deletion from a reply link

A signed-in author can follow a reply's direct link and delete their own reply even if it is private, pending, or the author is blocked from posting. Resolve authorship on the server against the authenticated actor. The link locates the reply and grants no access by itself. The thread and direct link show “Deleted by user” in place of the reply for its previously authorized audience. The original text is removed from those views and existing retention and audit rules apply. A repeated deletion is harmless. Test the flow after an owner makes a public reply private, and verify that a guest or different user with the same link cannot read or delete it.

### Posting filters

The owner may limit who can reply in either chat mode. Start with **Everyone eligible**, **Friends only**, and **Local only**. Friends uses a confirmed friendship relation. Local uses a location and mile radius chosen for the chat, with a consented location match from the participant. Do not disclose a participant's location to the owner or readers. An unavailable match does not qualify. If the owner enables both filters, require both.

Check posting eligibility on the server before publishing or adding a reply to the moderation queue. Posting filters are independent of who can read approved public replies. A block overrides eligibility. Verify that a friend outside the radius and a nearby nonfriend cannot submit when both filters apply, and that posted content respects its existing visibility.

## Gift and sale conversations

A completed gift or sale may carry an optional note from the sender. It becomes the first message attached to the artifact, with the public default shown before submission. The current owner can hide or restore it while preserving its text and attribution. Reuse the transfer reference so retries create one opening note. Replies follow the artifact's chosen chat mode. Any earlier private exchange remains scoped to its original authorized participants after a transfer.

Acceptance: gift Tiny Dancer with an opening note and publish it. In moderated mode, a visitor sees the note and cannot retrieve a queued reply by direct ID. Approve the reply and verify it appears. In public mode, verify a new reply appears immediately, then make it private and confirm it disappears from the public page and direct public reads. Remove another reply and verify a blocked account cannot post again. Verify that changing mode or transferring ownership does not expose private replies.
