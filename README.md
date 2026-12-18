# ARK

> **Frozen snapshot.** This repository shows ARK as of December 2026 and is no
> longer updated. Development continues in a private repository.

> ARK is a memory operating system in which immutable intent is resolved
> through contracts into governed execution, producing durable artifacts,
> provenance, and memory.
<table>
<tr>
<td width="40%" valign="top">
<img src="./media/ark_backpack.png" alt="ARK PACK" width="310">
</td>
<td valign="top">
<br>
<p>ARK is a portable, contract-driven memory and execution engine for applications, tools, and autonomous workflows.</p>

<p>Instead of building separate systems for storing information, executing workflows, tracking decisions, and preserving history, ARK composes those capabilities from a small set of reusable primitives.</p>

<p>Applications can integrate ARK through a governed dispatch interface while retaining control over their own architecture.</p>

<p>ARK preserves not only what happened, but what was requested, how it was resolved, and why the result exists.</p>
</td>
</tr>
</table>

### ARK Core
![ARK core components](./docs/core-components-light.svg)

### Architecture Overview
![ARK architecture overview](./docs/ark-overview-light.svg)

## Governing documents

- **[CONSTITUTION.md](./CONSTITUTION.md)**: the articles governing ARK
  development. Its 23 articles are stable principles that every
  implementation must preserve, whatever the language, storage engine or
  API. Read it before proposing a design.
- **[CHARTER.md](./CHARTER.md)**: the architecture reference. It says
  what is built and what is only proposed, and it maps primitives to
  files. Read it before changing runtime primitives.

This README is a short orientation and replaces neither.

## Principles

A handful of constitutional rules shape everything else:

- **Everything is an Artifact.** Durable units of content/state/reference
  are the one substrate — notes, photos, templates, pipelines, even
  Arks themselves.
- **Everything meaningful is governed by Contracts.** Intent resolves
  into execution through declared rules, not ad hoc code paths.
- **There are no privileged execution paths.** TAll governed operations enter through
  the same dispatch() lifecycle, regardless of whether they originate from the CLI, HTTP gateway, or internal automation.
- **Capabilities are declared before execution, never assumed.** A
  provider being *able* to run is not the same as being *authorized* to.
- **History is durable; authority is not.** What happened is preserved
  even after the permission that allowed it expires.
- **Preserve first, understand second.** Raw preservation never depends
  on an LLM, classifier, or EXIF parse succeeding.
- **Execution must preserve provenance.** Every artifact can answer what
  produced it, from what source, through which contract.
- **Everything composes.** Prefer combining existing primitives
  (Artifact + Contract + Pipeline + Gateway + Resolver + Ledger) over
  inventing a new special-case engine for the next product idea.

See CHARTER.md for the complete architectural principles and CONSTITUTION.md for the governing invariants every implementation must preserve.

## The primitives

| Term | Meaning |
|---|---|
| **Artifact** | Durable unit of content/state/reference |
| **Contract** | Declared rules governing intent, access, execution, or relationship |
| **Packet** | Immutable statement of requested intent |
| **Manifest** | Host configuration — which adapters, services, and providers this vessel has |
| **MemChart** | What a vessel intends to remember |
| **Pipeline** | Ordered, composable declaration of stages, registered as an artifact |
| **Gateway** | A governed boundary through which ARK is reached — HTTP, CLI, USB, peer, etc. |
| **Chain** | Durable record of an ordered execution instance |
| **Ledger** | Proof of authorized execution and resolution |
| **Persona / Role** | What kind of vessel this is / what an actor may do on it (rank-based) |

`dispatch(packet, ctx)` is the single governed entry point underneath all
of them. Every packet runs the same PCER trace before its handler:

```text
trace.open → auth.verify → ledger.open → scope.resolve → payload.project → service.bind
```

Provider resolution, Executor, Promise, and Audience are **proposed, not
built** — see CHARTER.md §4.

## Setup

Requires Node 18.

```bash
npm install
cp .env.example .env
npm test
```

No env vars are needed for the tests or the local CLI — the default
vessel is SQLite. `SUPABASE_URL` / `SUPABASE_KEY` are only read when
something actually talks to the cloud: `ark publish` (`sync.push`),
`cli/ark-dev.js`, and `scripts/`. `OPENROUTER_*` is only needed for
LLM-backed stages (`pipelines/classify`). See `.env.example` for the rest.

## CLI

`cli/ark.js` (`ark` when linked via `npm link`) is a Gateway like any
other: every command builds a packet and calls `dispatch()`.

```bash
ark dispatch <action> [--payload '<json>']   # any ACTION_REGISTRY action
ark ls [artifact_type]                       # artifact.list
ark show <artifact_id>                       # artifact.get
ark arks                                     # graph-level ark containers
ark ledger [--limit n]                       # ledger.list
ark status                                   # vessel / owner / pipelines / media summary

ark rescan [slug]                            # register pipelines/* by content hash
ark pipeline [slug] --path <dir>             # run a pipeline (prompts if omitted)
ark cache <pipeline_slug> <bucket>           # materialize a cache bucket for review
ark publish <pipeline_slug> <bucket> [--dry-run]   # cache bucket → local Ark → Supabase
ark fork <name> <new-name>                   # copy a local instance, version bumped
ark export <ark_id> > ark.bundle.json       # one Ark + history + ledger summary (ark-bundle/1)
ark import <bundle.json>                     # a private copy with new ids; same bundle twice is one import
ark export --all [--private] --out <dir>     # every public Ark (or every Ark) you own, one bundle each + index.json

ark seed-projects                            # project-base + developer template (idempotent, upgrades)
ark serve [--port n] [--read-only]           # Mission Control on 127.0.0.1 — token-gated
```

`ark serve` prints `http://127.0.0.1:<port>/#token=…`. The UI (`ui/`, no build
step) renders each project's dashboard from its resolved template contract;
every view is a `dispatch()` through the same actions the CLI uses. The only
writes it exposes are the task lifecycle (`task.propose|revise|approve|complete`),
running an approved task (`harness.run` / `harness.cancel`), a project's
repositories (`repository.add|update|remove`), the event lifecycle
(`event.create|update|pause|resume|cancel`) and `system.cycle` (the Upcoming
panel's "Run cycle"), all rank 100 — the vessel owner; `--read-only` turns
those off. A task's scope (repositories, capabilities, driver order) is what
its approval covers: editing it in Mission Control is a `task.revise`, which
sends the task back to proposed. Tasks can inherit their project's
repositories (`inputs.project_repositories: 'all'` or a list of aliases);
approval pins the resolved repositories, so changing the project's sends
approved tasks back for approval before they run again. The
token is also written to `arks/<name>/gateway.token` (0600) for scripts and
removed on shutdown.

Pipeline flags: `--capture-year`, `--artifact-type`, `--archive-root <dir>`
(enables the archive-copy stage).

### Instances

Each local vessel is a self-contained folder under `arks/<name>/` — its own
`ark.sqlite`, `cache/`, and `ark.yaml` manifest (only the manifest is
tracked). `--ark <name>` selects one (default: `default`, auto-created);
`--db <path>` overrides it outright.

### Moving an Ark between instances

`ark export <ark_id>` writes one Ark as an `ark-bundle/1` JSON file. It works
from any instance, Supabase included. The bundle contains the Ark, its members
and their children, the relations among them, each artifact's change log
(`artifact_events`, with actors replaced by `actor-1`, `actor-2`…), media
(an inline `data_url` up to 1 MB, a reference above that), and a summary of
the ledger: id, action, status and times only, for writes. It leaves out
anything the exporter can't see, other people's likes, identity and template
types, and relations that grant something (`caretaker`, `steward`). Ids of
anything outside the bundle are replaced with `[outside]` and counted in
`omitted`. Only the Ark's owner, or an admin, can export it. With
`public_only`, a bundle holds only what a visitor could see: the Ark must be
public, and so must each member, and a child is included only through a
public member. Its history keeps when each change happened but not what it
said, so an item edited while private and made public later doesn't carry its
drafts, and it carries no ledger summary: the ledger is the owner's record of
operations, and a public export never reads it. The bundle's `scope` (`public` or `owner`) is covered by its
hash.

`ark export --all --out <dir>` writes one bundle per public Ark (exported
`public_only`) and an `index.json` with hashes, counts and sizes;
`--private` exports every Ark in full instead, and `--dry-run` only counts.
As a real user (`--user`), only that user's own Arks are exported, even for an
admin. `--remote --user <id> --role <ROLE>` reads the Supabase instance the
environment points at instead of a local vessel, without provisioning
anything there. Every bundle goes through `ark.export`, so each one is
checked and ledgered, and a public bundle holding anything non-public stops
before it's written.

`ark import <file>` checks every artifact's hash and the `bundle_hash` before
writing, and writes nothing if any check fails. The hashes only show a bundle
wasn't damaged; anyone can recompute them, so they say nothing about where it
came from. So an import also keeps only what's safe: `https` media URLs,
raster `data:image/*` URLs, SVG only after the same sanitizer uploads use, the
`is_arc` context key (a boolean, on an Ark), and a fixed list of relation
types. The bundle records how each Ark in it links its members
(`entry_relations`, by Ark id), and those links come in as the entry relation
that Ark has here (its template's when that template exists, otherwise
`contains`), so members stay members whatever the type was called, nested
Arks included. An import takes at most 10,000 artifacts, 50,000 relations and
50,000 media rows, with 100 MB of inline media in all; an inline image over
the export's 1 MB cap is dropped. Import is owner only (rank 100): it writes
many artifacts and inline media in one call, outside the upload path. Anything else is dropped and counted in the import's notes. Metadata
keys ARK reads as authority (`provenance`, `template_provenance`,
`source_hash`, `rank`, `seravanna_user_id`, `capabilities`, `in_catalog`,
`price`, `availability`, `fulfillment`) are kept as evidence under
`provenance.source`, where nothing reads them; the rest of an artifact's
metadata is its own content. A media row keeps only its display role
(`representation_role: archival_master`); the rest of its metadata, file paths
included, goes under `metadata.source`. Its `content_hash` is recomputed from
the bytes when they're inline, and left empty otherwise. History events and
ledger entries must have the expected fields and shapes (at most 20,000
events, 256 KB per payload, 20 MB in all), and only those fields are stored.
Operational records (tasks, workflows, runs, events, reviews, library
proposals, pipelines, repositories) are never exported, and a bundle holding
one is refused, including one exported before this rule. The copy gets new ids, is
private and owned by the importer, grants no capabilities, and records where
each artifact came from in `metadata.provenance.import`. The history travels
as one `artifact.imported` event per artifact and is never replayed. Importing
the same bundle again returns the earlier copy. The ledger entry for an import
keeps only the bundle's hash, not its content.

Earlier versions of an artifact can only be partly rebuilt from the change
log, because `artifact.created` doesn't record the original body.

### Identity

With no flags, the CLI auto-provisions a local-only `ark_actor` with role
`owner` — no cloud account needed, capability checks still run.
`--persona <name>` sets the vessel's persona on first run (default `hiker`).
`--user <id> --role <ADMIN|PARTNER|TECH|USER>` uses a Seravanna-linked
identity instead.

### Governed workspaces

Workspace provisioning is disabled until the host configures existing absolute
paths in `ark.host.js` (or passes the same object to `bootstrap()`):

```js
module.exports = {
  workspace: {
    root: '/private/ark-workspaces',
    repository_roots: ['/private/projects'],
  },
};
```

The workspace root must be owned by the ARK user and not group- or world-writable;
it must be separate from the repositories. Add the repository to a project with
`repository.add`, then propose a task in that project with:

```json
{
  "project_id": "<project-id>",
  "title": "Implement the change",
  "inputs": {
    "project_repositories": ["site"],
    "workspace": {
      "mode": "implementation_worktree",
      "repository_id": "<repository-id>",
      "alias": "site",
      "path": "/private/projects/site",
      "base_sha": "<full-commit-sha>"
    }
  },
  "required_capabilities": ["workspace.provision"]
}
```

The foreground owner explicitly approves the task with `task.approve`, then
calls `workspace.provision` with `{"task_id":"<id>","attempt":1}`. The task
text, repository identity, commit, configuration and approved scope are
checked again before provisioning. Each attempt has a durable workspace
artifact and a dedicated branch; repeated provision requests return the same
workspace. Inspect it using `workspace.list` or `workspace.status`, and use
`workspace.recover` after an interrupted operation. An unconfirmed worktree
is preserved for manual inspection, never automatically adopted or removed.

`workspace.cleanup` requires `workspace_id` and an explicit
`confirm_no_pr_or_active_processes: true` assertion. It refuses dirty or
ignored files, commits beyond the base, and known remote branches; it leaves
the branch intact. ARK cannot verify remote PRs offline, so the owner must
check them before confirming. Repository locks cover cooperating ARK processes,
not unrelated Git users; ambiguous or foreign-host stale locks require manual
inspection. Git hooks are disabled and configured Git filters are refused.
Worktrees can contain tracked secrets and are **not security sandboxes**.
This lifecycle does not run agents, execute tests, publish branches or create
PRs; read-only reviews continue to use archive snapshots.

A workspace task can also declare `repo.write` and an
`execution_policy.sandbox`:
- `runtime` set to `apple-container`
- `network` set to `none`
- a digest-pinned toolchain `image` such as
  `registry.example/node@sha256:<64 lowercase hex characters>`
- a positive `timeout_ms` no greater than 2147483647

The owner approval pins this policy alongside the workspace scope and any
`drivers`. The drivers are the host-side agent that will decide what to run.

`sandbox.exec` with `{"workspace_id":"<id>","argv":["npm","test"]}` runs one
command in that workspace. It requires the foreground owner, or an agent run
delegated for the same task. Every call re-checks the task's approval,
scope, intent and repository location.

The command runs in a throwaway container:
- the worktree is mounted at `/workspace`
- no network or DNS, and no Linux capabilities
- a read-only root filesystem, with a writable `/tmp`
- uid `1000:1000` (configure with `sandbox.user`)
- no host environment

The guest can edit files but can't commit or push: the worktree's Git
metadata isn't mounted.

The image runs only if its digest is already present locally
(`container image list`); ARK never pulls. While a command runs, the
workspace is `running`: a second exec, `workspace.cleanup`, and
`workspace.recover` are refused until that process exits. Lamb Mode holds
new commands, and `cancel_running` stops a running container. Each run
records a `workspace.exec` event with the exit code, duration, and output
hashes.

`harness.run` with `{"task_id":"<id>","workspace_id":"<id>"}` starts a
**writable agent run** on a sandbox task. Only the foreground owner can start
one.

How it works:
- The agent's model and loop run on the host, on the task's approved
  drivers, with failover off.
- Its file tools are confined to the worktree:
  - Claude Code: `--restricted` with Read/Grep/Glob/Edit/Write.
  - Copilot: view/grep/glob/edit/create/apply_patch, writes allowed only
    under the worktree, the `.git` pointer denied, no temp dir.
- It has no shell and no web access. It runs commands only through
  `sandbox.exec` on the `ark_dispatch` tool.
- Nothing is committed or pushed. The run produces a report artifact
  (`metadata.mode: "implementation"`) with the changed paths and a hash of
  the diff against the base. The edits stay in the worktree for the owner.

Safeguards:
- While the run lasts, the workspace carries an `agent_run` claim, so a
  second run and `workspace.cleanup` are refused. `workspace.recover` clears
  the claim only once the run is gone.
- Host git never runs in a worktree whose `.git` pointer doesn't lead to
  that repository's own `worktrees/` entry and back again. A pointer
  rewritten by the agent or a sandboxed command could otherwise make host
  git run commands from a planted config.
- A symlink pointing outside the workspace refuses the run. Any such link a
  sandboxed command creates is removed as soon as the command finishes, so
  the host-side agent can't follow it to host files.
- A run that moves HEAD, rewrites the `.git` pointer or leaves an escaping
  link is flagged, and its workspace is set to `preserved`.

`harness.watch` and workflow review steps still refuse sandbox policies.

## Pipelines

A pipeline is a directory: `pipeline.yaml` + `rules/*.yaml` + optional
`memchart.yaml`. Rules are ordered `when`/`then` lists evaluated by the
one shared `RuleEvaluator`.

| Pipeline | What it does |
|---|---|
| `usb-sd-birds` | Reference media import: discover → fingerprint → preserve → pair → MemChart assess → classify → partition into cache buckets |
| `classify` | Classify one media file's subject via a vision LLM; reusable child pipeline |
| `youtube-scenes` | One artifact per detected video scene, thumbnail per scene (PySceneDetect via `SCENEDETECT_BIN`) |
| `cinema-reel` | Render an Ark's Cinema slideshow to a 1080×1920 MP4 (Chromium + ffmpeg) and attach it as media |

## Embedding

A host app boots ARK by injecting its own clients through the Manifest
(`core/bootstrap.js`), then calls `dispatch()` from its own Gateway:

```js
const { bootstrap, dispatch } = require('ark');
const { supabase } = require('./services/supabase');

await bootstrap({
  db:      { client: supabase },
  storage: { client: supabase, bucket: 'ark-media' },
});

await dispatch({ action: 'artifact.list', payload: { artifact_type: 'note' } }, ctx);
```

## Layout

```text
core/        dispatch, PCER, Packet, Manifest, ChainExecutor, RuleEvaluator, pipeline registry/resolver
actions/     ACTION_REGISTRY handlers, grouped by domain
domain/      Artifact, ArtifactMedia, Ledger, Chain, ArkActor, media helpers
adapters/    db (sqlite/postgres), storage, auth, llm, cache, logger, tracer
pipelines/   pipeline recipes + personas.yaml
memcharts/   standalone MemCharts
arks/        local vessel instances (manifest tracked, data ignored)
cli/         ark CLI, local identity, ark-dev
scripts/     one-off cloud scripts (import-chats, register-pipeline, seed-users, migrate-media)
tests/       node:test unit suite
```

## Origin

Extracted from `seravanna-site/backend/ark/`. Seravanna is one
tenant/vessel of this engine, not the engine itself. `services/supabase.js`
moved with it; some file comments and script usage lines still reference
the old `backend/ark/` paths.

### Scheduled events

An `event` artifact with a schedule is planned intent — something due once or
on a repeat, in an IANA timezone. `event.create` / `event.update` validate and
own the schedule; `event.pause|resume|cancel` own its state; every change is
written to the artifact's history. `every` takes `<n>h` (absolute) or `<n>d` /
`<n>w` (keeps the local wall-clock time across DST). `event.list` computes
occurrences for a window; nothing is materialized. A plain `event` without a
schedule is still a valid, free-form artifact.

`system.cycle` (`ark cycle [--dry-run] [--lookback hours]`, rank 100) fires what
came due. The clock is external — launchd, cron, or the Mission Control button.
Each due occurrence is claimed by inserting an `artifact_chains` row whose id is
a UUIDv5 of (event, schedule_version, due_at): the first insert wins, so two
cycles racing — separate processes included — fire it once. Only the latest
due occurrence per event fires (missed ones coalesce), and nothing due before
the event's `active_since` (create, reschedule, resume) counts. An event's
`action_ref` task is requested through `dispatch()` with the caller's identity
— `harness.watch` for a drift-watch task, otherwise `harness.run` — and the
outcome (`occurred | dispatched | blocked | failed`) is recorded on the claim
and as an `event.occurred` history entry. Claim rows never use `pending` /
`running`, so `ChainExecutor.resume()` never re-fires one.

Claims are taken one at a time; the claimed work then runs through a pool, at
most `concurrency` (default 2, max 4) at once. By default the cycle returns as
soon as everything is claimed — work still running reports `claimed` and
settles on its own; `wait: true` (what `ark cycle` sends) holds the response
until it all settles. `ark serve` finishes running work before it exits. A claim
still `claimed` an hour after it started is shown as stale in the Upcoming
panel — it never re-runs on its own.

**Outages are not failures.** A run is recorded as `blocked`, with
`category: "network"` or `"provider"`, rather than `failed` when:
- this machine can't reach a service (DNS, refused or reset connections,
  `fetch failed`), or
- the service answers with an outage (5xx, overloaded, unavailable).

This applies to the cycle's occurrence, the task's `last_attempt`, its
`task.run_blocked` history and the watch check. The task stays approved, and
its next due occurrence runs it again. A network outage never fails over to
the next driver, since they all share this machine's connection, and it puts
no driver on cooldown. A provider outage fails over, because another
provider may be up.

`ark health` (`system.health`, read-only, owner only) shows:
- each driver's availability, and when it last got through
- its most recent outage
- the last 24 h of scheduled work, with outage-blocked occurrences counted
  apart from real failures
- stale claims

### Reading GitHub

`github.repo`, `github.pulls`, `github.pull`, `github.issues` and
`github.issue` read GitHub through the host's own `gh` login, so ARK never
holds a token. Each one is a GET to a path ARK builds itself, and the result
is a fixed set of fields with long text truncated. Nothing here writes to
GitHub.

- **The foreground owner** can read any repository their login can see, for
  example `ark dispatch github.pulls '{"repo":"owner/name"}'`.
- **An agent run** can read only the repositories its approved task lists.
  The task needs the `github.read` capability and `inputs.github:
  ["owner/name"]`; approval requires both or neither. Every call re-checks
  the approved scope.
- **Failures:** if GitHub is unreachable, the error is `NETWORK_UNAVAILABLE`;
  a 5xx is `PROVIDER_UNAVAILABLE`. Both count as outages under the rules
  above. Auth failures and rate limits are not outages.
- **Config:** `github: { bin, timeout_ms }` in the host config. The defaults
  are `gh` on `PATH` and 20 s.

### Opening a pull request

`github.open_pr { review_id, title?, body? }` turns an implementation review
(from a writable agent run) into a **draft** PR. Only the foreground owner can
call it: agents, cycles and task grants can't reach it, and Lamb Mode holds
it unless overridden.

- **What ships is what was reviewed:**
  - The agent run records the worktree's content tree, new files included.
  - `open_pr` refuses (`REVIEW_STALE`) unless the worktree still has exactly
    that tree.
  - It then commits that tree on the approved base. The commit has your git
    identity, or `github.author`, plus `ARK-Task` and `ARK-Review` trailers.
  - The worktree itself isn't touched.
- **Where it goes:**
  - The commit is pushed to the workspace's `ark/task-*` branch on the
    repository's github.com remote (`repository.update { remote }`). This is
    never a force push.
  - The draft PR is opened against the repository's default branch.
  - Both steps use `gh`'s login, so ARK holds no token.
- **Retries:** the workspace records each step (`committed` → `pushed` →
  `opened`) before taking the next. A retry after an outage resumes where it
  stopped, and an existing PR for the branch is found rather than opened
  twice. Network and provider failures are outages under the rules above.
- **One review per workspace:** a workspace publishes one review. After that
  it is `published` and takes no more agent runs or sandbox commands; the
  task records `pull_request`.

## Embedding ARK in a separate application

Install ARK as a package dependency. For local development use
`npm install /path/to/ark`. Pin a release or Git revision for a deployed
consumer. Import `bootstrap` and `dispatch` from the package root
(`require('ark')`). These are the supported entry points for initializing and
running an embedded domain. ARK initializes one runtime per process when the
host explicitly calls `bootstrap`.

Pass the storage configuration and any domain action and capability
declarations to `bootstrap`. The host resolves the actor and store from its
trusted identity boundary before calling `dispatch({ action, payload }, ctx)`.
Keep those values out of caller-controlled request payloads. Host actions use
the same dispatch and ledger pipeline as ARK actions. See
[the external consumer test](tests/external-consumer.test.js) for a small
example that writes an artifact, checks a capability, and reads the ledger.
