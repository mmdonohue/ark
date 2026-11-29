# CLAUDE.md

Guidance for coding agents working in this repository. `CONSTITUTION.md` and
`CHARTER.md` are the governing documents; this file covers working
conventions. Plain Node.js (CommonJS) with no build step; Node 18+ for the
repo, and bundles ship Node 24 (`trust/node.json`).

## Before starting

- Other agents (Copilot, other Claude sessions) work this repo too. Check
  `git log origin/main` and open PRs first, and never assume the local
  checkout is current.
- Proposals live in `docs/proposals/`, and several are open "Ask" PRs. Check
  the relevant one for decisions already made before designing something.

## Commands

```bash
npm test                         # the whole suite (SQLite, fake CLIs, no network)
node --test tests/<file>.test.js # one file
node cli/ark.js <command>        # owner CLI; `ark dispatch <action> --payload '<json>'` reaches any action
```

`npm test` runs an explicit file list in `package.json`. **A new test file has
to be added to that list, or it never runs.**

## Layout

- `core/`: `dispatch.js` (`ACTION_REGISTRY`, the single entry point), the PCER
  lifecycle, `Manifest.js` (adapter registry), bootstrap.
- `actions/`: handlers `(ctx, payload, packet)`, returning `{ data }`.
- `adapters/`: Manifest services (`harness`, `sandbox`, `llm`, db drivers), all
  reached through `Packet.service(name)`.
- `domain/`: `Artifact`, `ArtifactRelation`. Writes go through `.save()`.
- `utils/`: shared logic (task scope, worktree, vessel mode, snapshot).
- `cli/`: `ark.js` (owner CLI), `gateway.js` (HTTP for `ui/`), `schedule.js`.
- `ui/`: Mission Control, plain JS/CSS, no framework.

## Adding an action

Every operation goes through `dispatch()`; there is no side path. A new
action touches:

1. a handler in `actions/`
2. an `ACTION_REGISTRY` entry in `core/dispatch.js` with its capability
3. `RANK_REQUIRED` plus the domain/verb → capability mapping in
   `actions/TraceActions.js` (owner-only = rank 100)
4. if it does background or long work: the `WORK` set in `utils/vesselMode.js`,
   so Lamb Mode can hold it
5. if the UI calls it: the allowlist in `cli/gateway.js`
6. if it writes a protected artifact type (`workspace`, `vessel_mode`): the
   guard in `domain/Artifact.js`

## Conventions that matter

- **Fail closed.** Refuse with a coded error (`Object.assign(new Error(msg), { code, status })`)
  rather than fall back. Never pull, fetch or install implicitly.
- **Run-time arguments only narrow what was approved.** Task approval pins a
  scope hash (`utils/taskScope.js`), and actions re-check it on every call.
- **Owner checks:** use `vesselMode.isForegroundOwner(ctx)` for decisions
  only the owner makes directly. Agent calls arrive with `ctx.delegation`
  (`{ via: 'harness', task_id, run_key }`) and must be scoped to their own
  task.
- **Agents never get credentials.** Harness children get an env allowlist,
  and they reach ARK only through `utils/arkMcpShim.js` → the per-run
  callback → `dispatch()`.
- **Tests fake external CLIs with small scripts** (see `tests/harness.test.js`
  and `tests/sandbox.test.js`), never by mocking modules. Verify against the
  real tool when its behavior is the point, and say what wasn't verified.
- **UI:** no browser `confirm()`/`alert()`/`prompt()`; use inline
  confirmations.
- Comments explain why, not what. Keep them short.

## Seravanna port

Seravanna embeds a copy of ARK at `backend/ark/` in `mmdonohue/seravanna-site`.
This repo is canonical, so never change both copies in one change. After an
ARK PR merges, port it commit by commit:

```bash
git format-patch -o <dir> <base>..<head>        # here, from main
git apply --directory=backend/ark \
  --exclude=backend/ark/package.json \
  --exclude=backend/ark/README.md <dir>/*.patch  # in a seravanna-site worktree
```

Then update by hand:
- `backend/package.json`: add any new test file to its explicit list.
- Seravanna's root `README.md`: the ARK feature bullets.

Run the full backend suite and open the port PR.
