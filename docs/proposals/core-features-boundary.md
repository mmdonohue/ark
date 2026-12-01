# Ask: Core / Features boundary and optional Feature packages

**Status:** Proposal. Replaces #48 (Bootstrap / Core / Features / Vessels). That
proposal's Bootstrap, Core-packaging and Vessel parts have shipped. This
document carries only what is left.

**Principle (unchanged):** Hosts provide execution. Core provides governance.
Features provide capabilities. Vessels retain ownership, state and provenance.

## Already built (do not regress)

| #48 domain | Shipped as |
| --- | --- |
| **Vessels** outside the runtime | #32–#37: `utils/arkHome.js` rejects data roots inside the runtime. #54: data-format guard (`PRAGMA user_version`). |
| **Core**: signed, versioned, replaceable | #42–#46: signed bundles with pinned Node. #53–#56: `ark update` install, `--rollback`, `seen.json` replay guard, `expires_at`. |
| **Bootstrap** | #49: `ark setup`, `ark start` and Start ARK. #50: one signed package per version, launcher unpack, `make-usb --upgrade`, `ark cleanup-host` (the hosted/ephemeral mode). |

## What is left

1. **Dependency inventory.** Map the import and boot-time edges between
   Core-critical modules (`core/`, `domain/`, dispatch, auth, ledger,
   storage) and optional ones (`adapters/harness.js`, `adapters/sandbox.js`,
   media and cinema, pipelines, integrations). Measure the vanilla runtime
   package. Nothing moves in this step.
2. **Boundary test.** A test that fails if a Core module imports an optional
   one. Boot with every optional adapter absent and expect clear
   `CAPABILITY_UNAVAILABLE` results, not crashes.
3. **Feature manifest and loader.** Signed, versioned Feature packages,
   verified and staged like `runtime.install`. A Feature declares what it
   provides and requests, and installing one grants nothing until the owner
   approves it. Pilot with the agent harness plus sandbox, now the largest
   optional piece (#38 phase C).

   ```yaml
   feature:
     id: ark.agent-harness
     version: 0.1.0
     requires: { core: ">=0.4.0" }
     provides: [harness.run, sandbox.exec]
     requests: [repo.read, repo.write, task.propose]
     platform: [darwin-arm64]
   ```

4. **Local owner login.** This needs its own threat model and PRs: an
   Argon2id verifier, encrypted vessel data, recovery keys, revocable
   device pairing. Possession of the USB must never reset or claim
   ownership of a vessel.
5. **Headless and phone access** (BLE discovery, local web UI) as Features
   after 4, never in Core.

## Order

1 → 2 are small and safe, and worth doing before any Feature work. 3 waits
until #38 phase C settles. 4 and 5 are separate security tracks.
