# Resource-aware ARK bootstrap

## Goal

Before loading the Manifest, inventory the host and resolve which configured resources can be used. Show the result in the CLI and Mission Control.

## Boot sequence

1. Read and merge existing host configuration.
2. Discover connected volumes and mount paths, read/write availability, CPU architecture and logical cores, total and available RAM, local database and media paths, and storage capacity, free space and known usage. Inventory configured LLM providers and MCP endpoints. Use bounded, read-only probes for local model availability and MCP connectivity. Record available tools only when discovery is authorized. Avoid recursive scans and paid inference at boot.
3. Resolve the configured Manifest against the inventory. Produce an inspectable plan with available, fallback, pending, skipped or blocked status and the reason for each result.
4. Load only the resolved adapters and services. Surface pending optional integrations and refresh them explicitly or in the background. Required checks settle before loading the dependent resource.

Today, core/bootstrap.js merges host config and calls Manifest.load(), which selects and connects adapters. Insert resource resolution between those steps. Preserve current startup behavior for configurations without resource requirements or fallback policies.

## Fallback policy

Owners declare ordered fallback candidates, the conditions that permit them, and whether a missing resource blocks boot or just disables a capability. Inventory is evidence about availability. It grants no permissions.

- A required drive holding the active Ark blocks startup if absent. A separately configured fallback Ark must be identified explicitly in the plan and UI. Preserve vessel identity and scope.
- An optional MCP may be skipped or left pending if a probe times out. A fallback endpoint must be configured and authorized.
- A local model may fall back to a configured hosted model only when policy permits that provider and the task's data to leave the machine. Otherwise the capability remains unavailable or pending.
- Refresh can inform the next run. Keep resources pinned for work already running. Detecting a USB does not start an import.

## First implementation slice for Claude

Add a small injectable inventory interface and pure resolver, wire it just before Manifest.load(), and expose a concise resolved plan through the existing CLI startup surface. Start with local storage, CPU and memory facts, plus configured capability declarations. Use fixtures to model unavailable and pending resources. Defer platform-specific mount watching, live MCP and LLM probes, and Mission Control integration to follow-up slices.

Acceptance checks:
- Existing config boots as before.
- An absent required drive blocks boot before Manifest loads and identifies what is missing.
- An absent optional MCP is skipped while core boots. A pending optional check does not delay core startup.
- An unavailable local model selects an explicitly permitted hosted fallback in a fixture. The same fixture refuses fallback without permission. No paid call is made by the scan.
- Resource reporting omits secrets.

## Related proposals

#69 consumes the resolved plan for optional Features. #51 handles local model installation. #47 governs model choice for tasks. #60 can show the plan in Mission Zero. #39 can consume refreshed availability during the Dev Cycle.
