# Proposal: MemTown, Beta Pool, and Governed Upstream Evolution

**Status:** Concept and implementation tracking only — no runtime, cloud, registry, or UI changes in this PR.  
**Home:** ARK repository until implementation demonstrates a need for separate MemTown deployment/repository.  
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
- When is a separate MemTown repository justified?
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

The near-term milestone remains: **one ARK agent safely changes ARK in an isolated worktree, another agent resumes, validation passes, and an explicitly approved PR is produced.** MemTown builds on that proof rather than delaying it.
