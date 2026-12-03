# Reusable test artifacts and run evidence

## Problem

A manual Stripe checklist can validate one change, but the next reviewer has to reconstruct the same setup and repeat the same steps. ARK should capture that checklist as a versioned test definition that a task or workflow can run again and link to its review evidence.

## Artifact model

| Artifact | Contents |
|---|---|
| Test definition revision | Stable test identity and immutable revision, project and repository scope, repository-owned test entry point, fixture references, expected assertions, timeout and execution requirements |
| Test run | Pinned test revision, repository and commit tested, fixture revisions, task or workflow reference, executor and ledger link, timestamps, outcome and evidence references |

Keep executable tests and fixtures in the application repository. A definition declares how to invoke them and can be revised without changing earlier runs. Resolve fixture and entry-point references against the revision under test or an explicitly pinned fixture revision. A reported pass applies only to the recorded inputs. Keep evidence subject to project access controls and redact secrets and payment data from retained output.

## Governed execution

Use artifact templates for definitions and results. Resolve authority and scope through dispatch and the existing task or workflow contracts. Reuse the approved workspace executor and ledger wherever they meet the requirements. An agent can propose a definition or request a run within its delegated scope. Editing an entry point or widening permissions requires the applicable approval. Resolve credentials through the approved runner or CI secret store and record only references or environment labels.

Create a run record for each attempt. Record pass, assertion failure, blocked setup, or cancellation explicitly. Retrying creates a linked attempt and preserves prior evidence. If an approved runner cannot execute a suite, record the exact blocker. Where the suite needs network access, such as Stripe test mode, use authorized CI or an explicitly approved integration runner with a pinned source revision. Preserve the offline workspace boundary.

## Verify prior evidence before reusing it

At execution time, the approved runner computes a SHA-256 fingerprint over a versioned, deterministically serialized input manifest. Include the repository identity and source tree digest (the full Git tree for the first version), test definition revision, normalized invocation parameters and test selection, fixture revisions, and relevant runner and integration configuration. Record the commit SHA separately for provenance. Use stable configuration identifiers or versions for credentials and other sensitive settings. If an input can affect the outcome and cannot be pinned or checked, mark the result ineligible for reuse.

Before requesting a new run, ARK recomputes the fingerprint from the resolved inputs and compares it with the recorded fingerprint on an authorized, completed passing run. Reuse requires an exact match, available evidence, and compliance with the test's freshness policy. Network-backed tests such as Stripe need an explicit freshness policy before reuse is enabled. On a mismatch, expired result, or missing evidence, require a fresh run and report a blocker if it cannot execute.

A cache hit links the original run, commit, execution time, and evidence in the task or PR review. Record the reuse decision separately from execution. The fingerprint identifies matching inputs. The governed run record and its evidence establish the outcome.

Acceptance checks: identical inputs reuse the original result. A code, parameter, fixture, or relevant configuration change forces a new run. Failed, blocked, expired, or inaccessible evidence cannot satisfy the check.

## First pilot: Seravanna multi-tenant Stripe

Use the existing E2E harness and a reusable fixture builder to seed two test tenants with separate catalogs and distinguishable Stripe test configuration. Run one checkout per tenant and verify the payment identifiers, order, and fulfillment against the expected tenant. Assert the other tenant receives neither the order nor fulfillment. Replay a test webhook and verify fulfillment occurs once. Submit a product from tenant B through tenant A's checkout and verify the app rejects it before creating a payment session. Keep the pilot in Stripe test mode with synthetic data.

The same committed suite should run locally where supported or from CI via a documented command. The pilot succeeds when a reviewer can open an ARK task or PR review and see which revision and commit ran, the outcome of each assertion, and any blocker without repeating checkout manually.

## Rollout

1. Inventory existing artifact templates, workspace execution, and harness outcome records. Define test revision and run contracts using those primitives. See #23 for task outcome provenance and #47 for review policy.
2. Wire the test definition into a governed task or workflow. Verify revision pinning, tenant and project scope, retry history, and explicit blocked and failed outcomes.
3. Add the Seravanna suite in its own repository and link the pilot's evidence back to ARK. Consider making a passing run a workflow requirement only after the pilot is repeatable.

This PR proposes the design. Implementation and pilot execution are follow-up work.
