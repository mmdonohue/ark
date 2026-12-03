# Proposal: Mobile Mission Control — Tailscale Access and Voice Intent

**Status:** Planning / Ask PR; not implemented.
**Owner decision:** Review staged rollout and security model before implementation.
**Goal:** Let the owner securely inspect and direct ARK from a phone, including spoken task ideas and governed approvals, while keeping compute and credentials on the host.

## Why
ARK's value is an autonomous development lifecycle, not another terminal interface. The owner should be able to capture a feature idea while away from the workstation, see agent work and blockers, and review decisions from a mobile browser. Tailscale provides private transport; voice provides a low-friction input modality. Neither grants authority.

## Grounding in ARK today
- `cli/gateway.js` serves Mission Control on loopback with bearer-token authentication, Host allowlisting, strict Origin checking, a fixed action allowlist, and no CORS.
- `POST /api/action` calls the existing `dispatch()` lifecycle. Keep this single governed route.
- `ui/` is plain JS/CSS without a build step; it needs mobile-responsive inspection and controls, not a parallel app.
- Task proposal/revision/approval, `harness.run`, cancellation, approval queue, and Lamb Mode exist through gateway-exposed actions.
- Agent subprocesses reach ARK through the MCP shim; this proposal is a **human interface**, not a new agent privilege channel.
- `CONSTITUTION.md`, `CHARTER.md`, `CLAUDE.md` remain authoritative. Inspect current main and open work before coding.

## Non-goals
- Do not open a public internet listener, introduce arbitrary remote `dispatch`, or allow inbound access to sandbox processes.
- Do not expose GitHub/provider credentials, ARK gateway tokens, or raw private artifacts in voice transcripts or notification payloads.
- Do not assume that voice transcription, natural-language interpretation, or Tailscale integration already exists.
- Do not combine remote UI access with host/device discovery or distributed execution in this PR.
- Do not permit voice alone to approve, merge, deploy, change authority, or bypass owner verification.

## Architecture

```
Phone browser (Tailscale authenticated device)
   | private tailnet transport / explicitly configured Serve proxy
   v
Tailscale Serve boundary on ARK Mac
   | local loopback upstream; preserve identity + anti-CSRF boundaries
   v
ARK Mission Control gateway (existing action allowlist)
   | authenticated human session and explicit user gesture
   v
dispatch(packet, ctx) -> PCER / capability / ledger
   |
   +-> query status / queue / PR review
   +-> propose task from text or voice transcript
   +-> owner-confirmed approval / launch
```

Treat Tailscale as a *transport and access prerequisite*, not the sole authentication/authorization control. The ARK gateway independently authenticates a human session and authorizes each operation. Never interpret a forwarded claim or a browser-provided user ID as proof of ownership.

## Implementation slices

### A — Secure phone access, read-only first
1. Assess supported Tailscale Serve loopback proxy mode on macOS, its real Host/Origin forwarding semantics, HTTPS origin and authentication behavior; verify on actual target version before selecting configuration. Prefer an explicit opt-in setup over changing the default bind.
2. Preserve default `ark serve` loopback-only operation. A new optional remote-access adapter or trusted-proxy config must be fail-closed and accept traffic only from the configured local Tailscale proxy. Do not naively allow arbitrary `*.ts.net` Host/Origin headers or disable CSRF checks.
3. Prefer authenticated, same-origin browser sessions appropriate for mobile rather than putting bearer secrets in URL, browser history, logs, or shared screenshots. If using cookies, enforce Secure, HttpOnly, SameSite, scoped session expiry and CSRF protection; if using bearer tokens, explicitly evaluate how the UI stores/transmits them. Tokens from the current `#token=` flow need special review for phone use.
4. Support clear opt-in/off status, revocation, shutdown and an explanation when Tailscale/proxy is unavailable. No silent public fallback or automatic port forwarding.
5. Responsive mobile UI: compact task list, active runs, pending approvals, PR status/review links, provider capacity/errors and a clear read-only state. Do not infer 'passed' when tests/reviews are incomplete.

**Exit:** Authorized phone on the tailnet can read task status; unauthorized phone, cross-origin page, non-tailnet route, and missing gateway auth cannot. Local-only behavior remains unchanged.

### B — Mobile write actions with explicit human confirmation
1. Allow already-supported gateway actions only after independent authentication/role checks and fresh dispatch authorization; do not add an owner-only shortcut.
2. Require a deliberate, visible confirmation for `task.approve`, `harness.run`, `harness.cancel` and equivalent high-impact actions. Avoid browser `confirm()`/`alert()`/`prompt()`; use inline UI confirmations.
3. Label provenance in `meta` as mobile Mission Control and use a durable idempotency/request identifier where a command may be retried after connectivity loss. Avoid duplicate task creation or execution on retries.
4. Show explicit denial categories (authorization, missing configuration, resolver unavailable, provider exhausted, transient transport) without triggering unapproved fallback actions.

**Exit:** Phone owner can inspect and explicitly approve/start an eligible task; revocation and task scope changes remain effective even with an open mobile page.

### C — Voice capture as untrusted input (minimal viable voice)
1. Start with the phone's built-in keyboard dictation into an accessible text area. This avoids prematurely adding microphone permission handling, speech vendors, streaming sockets, or secret-bearing transcription infrastructure.
2. Make speech-derived text editable and previewable before submission. Never auto-execute an LLM interpretation of a transcript.
3. First use case: 'capture a feature idea' => `task.propose` through the existing gateway. Include project selection, explicit task summary, draft details, and a confirm action.
4. If a later transcription engine is added: require user-initiated recording, visible recording state, explicit opt-in and retention policy, and clear treatment of cloud vs local inference. No background listening by default.
5. Store only the artifacts deliberately requested, consistent with MemChart and private/public boundaries.

**Exit:** Owner dictates an idea, edits the result, selects an ARK project and creates a *proposed* task. Nothing executes automatically.

### D — Conversational intent and status (future follow-up, separately approved)
1. Add an intent-to-action planner **only** behind a reviewable structured proposal, not a separate privileged endpoint.
2. Supported initial intents: summarize status; inspect a task/run/PR; draft a task; request approval review.
3. Resolve ambiguous entities and require owner confirmation on writes; read-only queries can be automated within authorized scope.
4. Return truthful execution state with links/evidence; don't claim a PR is validated merely because an agent reported completion.
5. Provider failure (including subscription quota) is surfaced as an execution-state fact; provider switching belongs to ARK's separately approved harness lifecycle, not the voice UI.

**Exit:** Spoken 'what is happening with PR 64?' gives a grounded status; spoken 'have Copilot fix this' produces an inspectable governed task proposal, not uncontrolled execution.

## Threat model and hard invariants
- **Network:** Tailnet membership alone is not an ARK owner role. Tailnet admin/ACL/Serve availability can change. Never configure Funnel/public exposure by default. Keep sandbox network policy unchanged.
- **Proxy:** Preserve Host/Origin/CSRF protection, reject unexpected forwarded headers, reject access from direct external sockets; document exact trust boundary. Proxy port, URL and TLS termination need real verification.
- **Credential exposure:** No credentials or long-lived bearer tokens in query strings, transcript logs, push notifications, screenshots, or MCP tool arguments.
- **Voice:** Transcription is untrusted user text; malicious or accidental phrases must not become privileged actions. Confirmation must bind the exact resolved action and payload.
- **Authorization:** Each request still calls `dispatch()`. Read/write action allowlists are transport filters, not permissions. Remote access cannot elevate rank, expand task scope, or assume owner identity.
- **Continuity:** Mobile disconnect does not cancel a running agent, nor does a reconnected browser duplicate a side effect. Show stale states accurately.
- **Privacy:** Private diaries, background_noise, local camera feeds and any future discovered devices remain private unless their separate publication contracts permit disclosure.

## Tests and acceptance matrix
- Gateway regression: default loopback-only; Host/Origin mismatch rejected; unauthorized bearer/session rejected; read-only mode rejects writes; no arbitrary dispatch route.
- Tailnet integration (real environment, not just mocked): owner phone -> proxy -> gateway works; nonmember fails; invalid session fails; revoked session fails; no public/Funnel route.
- Mobile UI: narrow viewport, accessibility/keyboard focus, interrupted connectivity, expired session and retry.
- Voice draft: dictation paste/edit/preview; task creation uses existing `task.propose`; command-looking transcripts cannot execute until exact user approval.
- Security: spoofed forwarded headers, cross-site requests, token leakage checks, replayed confirmations, changed task approvals and wrong-project requests.
- If new tests are created, add them to `package.json` explicit `npm test` list. Distinguish mocked tests from tests performed on real phone/Tailscale installation.

## Implementation discipline
- **One PR at a time for implementation.** This PR is a guide, not approval to implement all slices.
- Start with A, validate on the actual Tailscale/phone environment, then seek owner approval for B; C can start as plain dictation once mobile UI is secure; D is a separate advanced follow-up.
- No security weakening to make remote access convenient. If proxy-safe Host/Origin behavior cannot be verified, stop and report the blocker.
- Respect current worktrees and active concurrent PRs. Do not overwrite user changes or alter running sandboxes.
- Preserve ARK as canonical. Seravanna ports follow merge, separately, per `CLAUDE.md`.

## Product outcome
From a phone on the private tailnet: **see the queue, hear/read status, dictate an idea, submit a governed task, and intentionally approve or defer agent work**. The Mac performs execution; the phone is the human command interface. Mobile usability, control and provenance matter more than implementing a flashy voice assistant.
