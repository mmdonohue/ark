# Proposal: MemTown, Beta Pool, and Governed Upstream Evolution

**Status:** Concept and implementation tracking only — no runtime, cloud, registry, or UI changes in this PR.  
**Repository boundary:** This is a cross-project planning document in ARK. MemTown is an **independent repository from day one**, consuming ARK as a runtime library; ZuZu/MOXI is a separate site and deployment.  
**Not a prerequisite:** This proposal must not block finishing the portable ADE, isolated worktrees, sandboxed execution, validation, and agent handoff.

## One-sentence vision

**A local ARK can customize itself, validate its changes, optionally share them through a community Beta pool, and propose selected improvements to a governed upstream — without surrendering ownership or depending on the cloud to function.**

MemTown is the optional shared discovery and exchange counterpart to sovereign local ARKs. Beta is a community pool of proposed contributions that people can **browse, download, try, discuss, and vote on**. ARK main remains a separately governed upstream, not a branch that automatically merges whatever is popular.

## Repository grounding and compatibility

Read before implementing:
- `CONSTITUTION.md`: Articles II, IV, V, VII, VIII, XI, XIV, XV, XVII, XVIII, XX, XXI and XXII are particularly relevant. Article XXI explicitly describes portable local/cloud/USB deployment; Article XXII states that catalog publication is consent and discovery is not permission. Article XV rejects parallel execution models.
- `CHARTER.md` §7: access through Artifact → Catalog → Gateway → Access Contract → Scoped Capability; avoid special-purpose public/follower flags and ungoverned remote writes.
- `CHARTER.md` §8: **“Memorytown registry” is explicitly out of scope for the existing runtime**, as an architectural stress test. This proposal tracks a future product, not a claim it already exists, and does not change that runtime boundary.
- `README.md`: portable SQLite local vessels; `ark fork`, `ark publish`, pipeline hash/version registration; governed worktree provisioning and cleanup. The README currently says a future `apple-container` execution policy **records intent only**, with no writable sandbox runner implemented on the main branch. Verify later work before relying on it.
- Existing `CONSTITUTION.md` §VIII defines templates; §XVIII requires both source-template identity and resolved-contract/composition provenance. The proposed upstream linkage must preserve both when relevant.

**Terminology note:** The Charter calls the hypothetical registry “Memorytown”; this proposal uses the working product name **MemTown**, subject to naming review. It is distinct from `MemChart`, the vessel's memory policy.

## The two bookends

### 1. Local ARK — ownership, execution, and development

Each local ARK can:
- Run offline and retain its own templates, artifacts, modules, workspaces, provenance, and history.
- Copy/adapt an installed template or create a new artifact, retaining provenance and any upstream relationship.
- Optionally use an agent in an approved isolated workspace to propose a change to its own code or a local template.
- Validate, diff, revert, and approve the local change without publishing it anywhere.
- Explicitly choose to share a particular version and request a contribution to an upstream.

**Local modification is not upstream publication.** Users may keep private customizations indefinitely. “Self-updating” means owner-governed, versioned, validated, and recoverable updates; no unattended upstream overwrite of local code or artifacts.

### 2. MemTown Cloud — optional discovery and community

MemTown may eventually support:
- Discovery of public ARK catalogs, community templates, and modules with explicit publisher consent.
- A **Beta pool** of *proposed* improvements, downloadable artifacts and provenance, discussion, real-world testing reports, and votes.
- Lineage graphs showing which artifact/version derives from which upstream revision.
- Community-managed catalogs or “towns” with independent governance, without creating global execution authority.
- Interfaces to existing upstream source hosts (GitHub first), not a replacement Git forge or a compulsory account system.

MemTown stores published references/metadata and only those payloads whose owners have explicitly consented to publish. It cannot read an ARK's private vessel state merely because that ARK registered. Registrations and grants are revocable; preserve auditable history without confusing retained evidence with live access.

## Three separate relationships

1. **Local ownership:** A local artifact is under its owner's control; local modifications do not require upstream approval.
2. **Upstream lineage:** A pinned reference to a source artifact/version/repository; a discoverable relationship, **not inherited authority** or a live dependency.
3. **Contribution:** A separately authorized, recorded act of proposing selected content back to a chosen upstream; review and merging belong to that upstream's policies.

An artifact can have a creator, current owner, one or more source relations, local derived versions, and distinct publication/contribution records. Do not collapse these into one `upstream` pointer, and don't change true ownership by downloading, starring, installing, voting, or merging.

**Working principle: Upstream is a relationship, not an authority.**

## Beta pool semantics

Beta is **not** synonymous with a prerelease binary channel. It is a collection of suggested improvements and experimental releases submitted voluntarily:

- **Submit:** publisher chooses artifact/version/scope; preflight validates format, provenance, permissions, and package safety. Submissions are not automatically trusted.
- **Discover:** catalog exposes metadata, compatible ARK versions/capabilities, dependency requirements, source hashes, license, validations, authorship, and known risks.
- **Download / try:** recipient explicitly installs into their own governed scope, ideally a sandbox or preview; preserve integrity hashes and origin information.
- **Vote / discuss:** community interest and qualitative reviews are recorded, with per-account constraints/abuse defenses as a later design decision.
- **Verify:** security and behavioral test results are separate from opinions and adoption.
- **Propose upstream:** contributor can open a GitHub PR (or equivalent) with a reviewable diff and evidence.
- **Review:** maintainers evaluate compatibility, licensing, security, tests, provenance, and architectural fit.
- **Promote or decline:** upstream maintainers make an explicit governed decision. An accepted upstream change becomes a new pinned/versioned artifact; local descendants opt in to reconciling it.

**Votes ≠ trust, downloads ≠ correctness, popularity ≠ permission.** Counts can inform prioritization, never authorize code execution or automatic merges. Download numbers should distinguish unique adoption from repeated pulls where feasible and respect privacy.

A contribution may be accepted upstream while a local variant continues independently. A downloaded Beta template may also become a new derivative submitted by a different owner, with attribution and provenance preserved.

## Draft artifact lineage envelope (illustrative, NOT an existing schema)

```yaml
artifact:
  id: local:task-workflow-custom
  kind: template
  owner: local-vessel
  revision: "local-rev-7"
  content_hash: sha256:example
lineage:
  sources:
    - type: derived_from
      registry: github
      repository: mmdonohue/ark
      ref: main
      path: templates/task-workflow.yaml
      pinned_revision: "<commit-sha>"
      pinned_content_hash: "<source-hash>"
publication:
  state: private               # default
  target: null                 # e.g. MemTown Beta; requires explicit consent
contribution:
  state: none                  # proposed / reviewed / merged / declined
```

This is a **semantic illustration only**. Inspect the current artifact/template schema, source provenance fields, and existing graph relationship mechanisms before choosing storage fields. Prefer relationships and existing artifact types over a new parallel database. Do not store fabricated cryptographic values in actual records.

## End-to-end workflow: local → Beta → ARK main

```text
Local artifact or local ARK code
    |
    v
Fork/adapt with pinned upstream provenance
    |
    v
Develop in approved local workspace / sandbox
    |
    v
Validate + compare against pinned source and current upstream
    |
    +----> Keep local forever (no publication)
    |
    v
Owner approves publishable package and disclosures
    |
    v
Beta listing (optional, when MemTown exists)
    |
    v
Community downloads / tests / votes / discusses
    |
    v
Contributor explicitly proposes upstream PR
    |
    v
Maintainer review + CI + governance
    |
    +----> Declined / deferred (local & Beta versions still exist)
    |
    v
Merge + versioned upstream release
    |
    v
Local ARKs discover update and opt in to reconcile
```

Beta submission **must not be required** to create an upstream PR. While MemTown is unbuilt, the direct path should be **local ARK → GitHub reviewable PR**. Likewise offline local evolution must work with no GitHub or MemTown access.

## Reconciliation and safety

- Pin source revisions/content hashes; never follow `main` implicitly into executable local behavior.
- Compare **three states** when possible: local derivative, pinned source, and current upstream.
- Explain conflicts and changed contract semantics; preserve user's local choices unless they approve reconciliation.
- A compromised Beta listing, template, or dependency must not gain access to secrets, host filesystem, process execution, or network by being downloaded.
- Require signed or hash-verified packages where appropriate, declared capabilities, license checks, scoped installation, and an explicit trust decision for executable modules.
- Use governed packet dispatch, capability authorization, ledger provenance, and existing module boundaries for publish/install/contribute actions. No privileged “update itself” shortcut.
- Preserve user work, pending changes, historical provenance, and a recoverable earlier runtime across updates; rollbacks must be designed and tested.
- Private workspaces, prompts, personal data, traces, and credentials are excluded from publication by default. Publishing a validated diff is **not** consent to disclose the complete agent trace.
- Do not assume a locally passing validator authorizes a contribution, execution, install, or merge. These are distinct decisions.

## Phased tracking (separate PRs / no big-bang MemTown)

### Phase 0 — Record and reconcile architecture (this PR)

- Track MemTown + Beta as a proposal, identify invariants and non-goals.
- Resolve naming, permission model, and how upstream lineage maps to current templates/artifacts.
- Keep runtime and public behavior untouched.

### Phase 1 — Local upstream relationships and contribution workflow

**Can ship before MemTown exists.**
- Attach pinned source/lineage metadata to local templates or derivatives using existing artifact/relationship design.
- Local CLI/UI: customize → validate → compare → prepare contribution.
- Produce a **reviewable, owner-approved GitHub PR** with selective diff, tests, provenance summary, and attribution.
- Track PR status and explicit upstream reconciliation; no auto-merge.
- Test offline usage and portable storage.

### Phase 2 — Portable self-improvement proof

Depends on sandbox/worktree execution capability **being actually implemented and validated**.
- ARK proposes a scoped task improving ARK itself.
- Isolated agent changes local checkout, validates and preserves a diff, then hands off between providers.
- Owner approves contribution; ARK submits a governed PR.
- Demonstrate safe failure/rollback, preserved user work, and no unapproved network/credential access.

### Phase 3 — MemTown Beta MVP

- Optional registry adapter and publish/withdraw workflow.
- Browse listings, versioned downloads, compatibility metadata, provenance and hashes.
- Basic votes and testing feedback, clearly distinguished from technical validation.
- Installer uses existing governed artifact ingestion and scoped capability consent.
- GitHub remains upstream for code contributions; no global account required to run a local ARK.

### Phase 4 — Community federation and ecosystem

- Independently governed towns/catalogs and peer relationships.
- Multiple upstream sources, transparent cross-catalog lineage, moderation/reputation/abuse policy.
- Governance of accepted releases, caching, offline sync, revocation and reconciliation.
- Avoid premature centralized identity, billing, or plugin-marketplace complexity.

## First slice acceptance criteria

1. Existing ARK boots and runs fully offline with no MemTown configuration.
2. A local template can be copied/modified with its source revision and owner preserved.
3. ARK can show local vs pinned upstream differences and produce a deterministic export of the proposed change.
4. Upstream contribution is **explicitly approved** and can initially use GitHub; no MemTown service needed.
5. No automatic install, write, publish, PR merge, or upgrade follows a vote or download.
6. A local user may refuse an upstream update while retaining a functioning local fork and its history.
7. An untrusted imported artifact has no implicit capabilities.
8. The same governed dispatch, provenance and access-contract principles apply; the runtime has no MemTown-specific special case.

## Open questions for future decision

- Should “MemTown” and the Charter's “Memorytown” explicitly be the same product identity?
- Do catalog lineage links belong in generic artifact relationships or in template-specific metadata?
- What is the minimum shareable Beta package and compatibility contract?
- Which contribution categories can be accepted as data-only templates versus executable modules requiring stronger review?
- How will accounts, pseudonymous authors, voting abuse, moderation, and privacy work?
- What can a publisher revoke after a third party has intentionally downloaded a version, without pretending existing copies can be remotely erased?
- What is the smallest stable ARK Core public API that a separate MemTown repository can consume?
- Which parts of status syncing are possible offline and which are deferred until connectivity returns?

## Non-goals

- Building MemTown Cloud now.
- Automatically promoting popular submissions into ARK main.
- A central ARK authority controlling local vessels.
- New parallel governance, identity, template, or execution engines.
- Replacing GitHub's code review, CI, or release process in the first version.
- Making cloud sync a prerequisite for ARK's portable ADE experience.

## Product framing

**ARK is the sovereign local environment. MemTown is its optional shared town square. Beta is the pool of community-proposed improvements. Upstream contributions are governed, reviewable acts of consent.**

The sandboxed-worktree ADE milestone remains independent. MemTown can begin with a small external-consumer smoke test before that milestone, and may later use sandbox capabilities once proven.


---

# Implementation guide — single execution brief for ARK Core and MemTown

**Audience:** Claude or any implementation agent taking this planning PR into separate, reviewable implementation PRs. **This section is the single source of implementation instructions for this initiative.** The earlier proposal explains the product goals and invariants. Read both before making changes.

## 0. Final architectural decision (supersedes earlier options)

Maintain **three independent repositories**:

\`\`\`text
mmdonohue/ark       reusable governed runtime library + its own CLI/host tools
mmdonohue/memtown   independent application/monorepo consuming ARK library
mmdonohue/zuzu      existing MOXI LABS website, independent of ARK/MemTown
\`\`\`

The deployment intention is:

\`\`\`text
moxilabs.ai                -> ZuZu's existing deployment
memtown.moxilabs.ai        -> MemTown's independent Vercel project
seravanna.com              -> Seravanna; unaffected
\`\`\`

Do not add ARK source to ZuZu or Seravanna to host MemTown. Do not use ZuZu as MemTown's runtime host. A domain/subdomain points to a separately deployed MemTown application.

**Dependency direction:** MemTown -> ARK Core; ZuZu may link to MemTown but does not import its runtime; ARK never depends on MemTown, ZuZu, or Seravanna. There is no monorepo spanning the three projects. **MemTown itself may be a small npm-workspaces monorepo.**

**ARK Core definition:** A portable, application-agnostic runtime library that transforms immutable canonical intent into authorized, contract-governed execution, producing durable artifacts, independently verifiable outcomes, and provenance. It owns generic mechanics, not MemTown catalog/voting/community semantics.

**MemTown minimum product definition:** An **API-first, agent-native public catalog of deliberately published ARK artifacts**. Discovery, retrieval, immutable version identity, provenance/lineage, and explicit publication are the essential primitives. Beta, votes, cloud federation, and UI are additions to that catalog, not the foundation.

**Interfaces:** One MemTown domain capability layer, exposed through CLI, MCP, and later HTTP. The CLI and MCP must not contain duplicate business logic. Local CLI/MCP come before the cloud service. AI-facing means well-typed, machine-readable contracts and MCP tools, **not** an LLM dependency for deterministic catalog operations.

## 1. Implementation agent operating rules

1. Inspect actual repository state, code, active changes, branches, constitution, charter, README, existing packages and tests. This guide is proposed design, not evidence that a feature already exists.
2. Preserve every uncommitted change, live worktree, sandbox, task artifact, and the current agent's work. Do not reset/rebase/delete others' worktrees as cleanup.
3. Implement **one small PR at a time**, in the appropriate repository. Validate and open a reviewable PR; stop before starting the next phase. No big-bang multi-repo change.
4. Reuse ARK's real artifact/contract/template/dispatch/ledger/adapter mechanisms. Do not add bypass endpoints, a second provenance engine, a second general-purpose artifact store, or MemTown-specific branches in ARK Core.
5. New domain actions must be registered through governed dispatch and declared capabilities; identity, scope and authority must be resolved by the runtime, not accepted solely from caller-supplied IDs.
6. For every PR, document what was **observed**, what was **changed**, passing/failing tests, risks, rollout/rollback, and exact next slice. Do not claim checks ran if they did not.
7. No cloud credentials, infrastructure provisioning, npm publication, release promotion, destructive migrations, GitHub merges, or production deployment without explicit owner approval.
8. If an external-repo or package-publication permission is unavailable, provide the exact blocked operation and prepared plan. Do not silently implement it in the wrong repo.
9. Treat ARK's ongoing Apple container + Git worktree work as separate. On ARK \`main\`, a configured \`apple-container\` policy may still only represent intent; inspect actual branch and runtime before stating it executes agents.
10. Preserve license/attribution and private-data boundaries. Agent logs or private vessel data must never be bundled in public catalog packages by default.

## 2. One reference architecture

\`\`\`text
MEMTOWN REPOSITORY
  apps/
    web/       optional browse/search UI; last, deployed separately on Vercel
    api/       stateless HTTP adapter; cloud storage configured by host
  packages/
    catalog/   MemTown domain contracts, actions, package schemas and logic
    cli/       thin command parser / local gateway
    mcp/       thin MCP stdio server / agent-facing gateway
  tests/       integration, authorization and contract tests
  package.json   npm workspaces

  MemTown catalog package
        |
        v
ARK CORE EXTERNAL DEPENDENCY
  bootstrap / Manifest
  dispatch + CanonicalPacket / capabilities
  artifacts + templates + contracts
  lineage/provenance + ledgers
  injectable storage/identity/service adapters
        |
        v
Local SQLite for offline work; cloud-appropriate adapter for hosted API
\`\`\`

The structure is a starting recommendation, not a reason to add empty directories or premature services. If existing ARK Core offers a narrower genuine public API, use it and adjust the package layout.

## 3. PR sequence, each independently useful

### Implementation PR A — ARK external-consumer contract

**Repository:** \`mmdonohue/ark\`. **First implementation PR; begin here only.**

- Inspect package exports/entrypoint, \`bootstrap()\`, \`dispatch()\`, Manifest configuration, action/module registration, adapter injection, persistence and local CLI coupling.
- Define/document the **minimum stable import boundary**. Existing CLI and local-vessel use must continue working.
- Make library import side-effect-safe: importing it must not start servers/loops/CLI processes, create global writable state, or require local \`arks/default\` bootstrap unless explicitly requested.
- Ensure an external domain module can register a minimal action/contract and execute it using normal governed dispatch, returning an artifact/result and auditable ledger.
- Use a standalone fixture or external consumer test, isolated from ARK internals, that verifies bootstrap -> register domain -> dispatch -> inspect artifact/ledger. Test clean install and \`npm test\`.
- Document package consumption for local development and a future versioned release. **Do not publish to npm merely to make the test work**. A file/path or workspace-style fixture is acceptable for this PR if it tests the actual published export surface rather than importing private internal paths.
- If external registration cannot be done safely without expanding ARK Core, propose the smallest universal extension point and explain its constitutional fit. No MemTown-specific code in ARK.

**Definition of done:** A genuinely separate consumer successfully calls the public ARK library API and all existing ARK behavior continues to pass its relevant regressions.

### Implementation PR B — Independent MemTown bootstrap + local CLI

**Repository:** \`mmdonohue/memtown\` (create separate repo only with owner's permission if not already present).

- Initialize a minimal Node/npm-workspaces project with a versioned ARK dependency strategy; do not copy ARK files into MemTown.
- Implement MemTown domain module/adapter registration through ARK's supported public interface.
- Support a local catalog with ARK-backed artifact persistence and ledger; seed at least one synthetic test artifact (not personal data).
- Start with the commands \`memtown init\`, \`memtown catalog list\`, \`memtown show <id>\`; adjust spelling only with a documented reason.
- Publish a CLI package/bin entry and test local invocation without network/cloud credentials.
- Include a README explaining that MemTown is an **application**, and how to bootstrap it without ZuZu or Seravanna.

**Definition of done:** On a clean local machine, \`memtown init\` and \`memtown catalog list\` operate on the locally configured ARK-backed catalog, entirely offline.

### Implementation PR C — Governed publish/search/retrieve/lineage

**Repository:** MemTown.

- Introduce only the domain contract needed for a published entry: immutable source artifact/version/content hash, publisher and permission evidence, kind, semantics, compatibility, retrieval reference and lineage; store other metadata only when needed.
- Implement publish as a **separate authorized action**. Existing local artifacts remain private unless explicitly selected and permission is granted.
- Expose \`memtown publish <id>\`, \`memtown search <query>\`, \`memtown get <id> [--revision ...]\`, \`memtown lineage <id>\`. Search starts with deterministic metadata/keyword filtering; semantic AI search may be a later provider capability.
- Handle duplicate publication idempotently; changes to an artifact produce new immutable published versions rather than mutating earlier version hashes.
- Verify that withdrawal from catalog discovery does not falsely promise deletion of independently retrieved copies.
- Test private-entry exclusion, integrity checks, malformed inputs, version pinning and authorization failure.

**Definition of done:** An owner explicitly publishes a test artifact; an unauthenticated/public discovery view can retrieve exactly the published representation and verify its version/provenance, but cannot access any unpublished local artifacts.

### Implementation PR D — Local MemTown MCP interface

**Repository:** MemTown.

- Add MCP server using stdio (local-first) with tools exposing exactly the catalog operations already implemented.
- Tool input/output should be typed, stable, and machine-readable (artifact ID, version, lineage, compatibility, provenance, explicit errors).
- MCP may read the catalog with appropriately limited permissions. Publishing still requires the owner's separately authenticated/authorized action or explicit approval flow; merely connecting an AI client confers no elevated capabilities.
- Use the same MemTown catalog implementation and ARK dispatch as CLI; no direct SQL or privileged code path inside the MCP adapter.
- Test CLI/MCP parity, denied mutations, absent credentials, and malformed submissions.

**Definition of done:** Claude/Copilot-compatible local MCP clients can search/retrieve published catalog metadata using the same business logic as the CLI, with governed capability checks.

### Implementation PR E — Independent MemTown API + minimal web

**Repository:** MemTown. **Deploy only after local workflows pass.**

- Implement stateless API gateway wrapping the same MemTown operations, with public read and explicitly authenticated, authorized writes.
- Use a Vercel-compatible host deployment and persistent cloud adapter. Do not assume the local SQLite path or a resident MCP stdio process works in stateless serverless functions.
- Design endpoints such as \`GET /v1/artifacts\`, \`GET /v1/artifacts/:id\`, \`GET /v1/artifacts/:id/lineage\`, and an authorized \`POST /v1/artifacts/publish\`; these are provisional and must match actual contract design.
- Build the smallest public browse/search page, not a complete community site.
- Configure a **separate** MemTown Vercel project and, after DNS and account verification, map \`memtown.moxilabs.ai\`. ZuZu continues serving \`moxilabs.ai\` unchanged.
- Verify tenant/publisher isolation, public/private access, cache invalidation, API bounds and rate limits; add deployment rollback documentation.

**Definition of done:** An intentionally published artifact appears via public API/web; an unlisted/private artifact remains inaccessible. The existing ZuZu and Seravanna deployments are unchanged.

### Implementation PR F — Beta pool and upstream contribution

**Repository:** MemTown, with ARK Core changes only for independently justified universal extension points.

- Model Beta as a view/category of the public catalog: suggested artifacts and versions, reviews/test evidence, compatibility and voluntary adoption signals.
- Implement download/testing feedback and votes separately from validation/trust. Never auto-install, auto-run, or auto-promote because an item is popular.
- Preserve current ownership and upstream/version lineage when a user downloads and derives a new artifact.
- Initial contribution target: GitHub PR with explicit owner authorization, a selective reviewable diff, test evidence and attribution. Beta is not required for a direct upstream PR.
- Add three-way comparison (pinned source vs local version vs upstream latest), conflict reporting and manual reconciliation without silently replacing a local artifact.
- Federation/multi-town governance, community reputation and extensive moderation workflows are follow-on plans, not acceptance criteria here.

**Definition of done:** A local change can be packaged for governed upstream review; users can discover/download/vote on a Beta artifact without receiving code execution permission. PR creation and merge remain separate explicit authorization points.

## 4. Required tests across the series

- ARK runtime can be imported with no MemTown, network, web server, or implicit side effects.
- MemTown can run offline and does not require ZuZu or Seravanna.
- CLI, MCP, and HTTP representations of the same operation invoke the same MemTown domain action through ARK governed dispatch.
- Unauthorized publish and cross-owner private reads are denied by server-side capability/scope checks.
- Publication creates a versioned artifact with verified source hash, source/derived lineage, declared publisher, and a ledger trail.
- A downloaded artifact carries no execution rights; a voted-on artifact gains no special authority.
- Local modifications are not overwritten by fetching upstream updates.
- Duplicate publication/PR preparation retries do not create conflicting records.
- No real private worktree, credential, agent conversation or proprietary file leaks through catalog publication.
- Existing ARK CLI, workspace, task and local-vessel regressions pass.

## 5. PR reporting and stopping rule

Each implementation PR body must contain:

\`\`\`text
Purpose / scope
Evidence of existing implementation examined
Files changed and public contracts added
Manual verification and automated test results
Security/authorization and provenance consequences
Known limitations and rollback notes
Next recommended PR (not started)
\`\`\`

**Start with implementation PR A only.** Do not create a MemTown cloud service, new GitHub repo, npm release, or Vercel project as a side effect of reviewing this planning document. Creation and publishing are explicitly owner-authorized operations. The PRs after A are the roadmap, not instructions to run all phases autonomously.

**Final architectural litmus test:** Can a separate MemTown repository import ARK Core as a library, register a catalog domain, run its CLI/MCP interfaces and eventually serve a public API without changing ARK Core or depending on ZuZu? If yes, the separation works.
