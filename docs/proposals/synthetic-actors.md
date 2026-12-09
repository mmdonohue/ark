# Governed synthetic actors for host testing

ARK hosts need repeatable test users before inviting real people. Provide a reusable ARK fixture lifecycle for synthetic actors. MemTown is the first pilot. Seravanna's Postcards discovery simulation can use the same mechanism.

## ARK boundary

- Reuse existing actors, roles, stores, governed dispatch and ledger. Give fixtures an explicit synthetic identity marker and seed identifier. Keep the marker under authorized fixture management, and apply normal role, store and ownership checks to synthetic actions.
- Seed, reset and clean up deterministic fixtures by scenario in an explicitly configured isolated local or staging store. Reject fixture operations outside that scope. A repeated seed preserves actor identity and avoids duplicate artifacts. Cleanup targets only records owned by that seed.
- Keep generated actions and artifacts traceable to their synthetic actor and seed. Host publication in the test store should exercise ordinary approval and visibility rules. Synthetic traffic stays out of production analytics and social proof. Test notifications, payments and integrations use isolated test destinations or stubs.
- Host applications supply their own fixture content and assertions through the public ARK API. Keep apartment styles, distance filters, rankings and other MemTown-specific behavior in MemTown.

## Synthetic account IDs

| Field | Purpose |
|---|---|
| `id` | Canonical UUID. Preserve the existing type and use it for API lookups and relationships. |
| `fixture_key` | Stable, human-readable key reserved for the fixture provisioner, such as `baja-rider-syn`. Use it in test listings, logs, and repeatable seeding within its seed and store scope. |
| `is_synthetic` | Trusted marker set by the authorized fixture provisioner. Use it with the actor's seed and store scope for fixture filtering, cleanup, and production analytics exclusion. |

A suffix match alone cannot establish fixture ownership or grant authority. Existing actors continue to work with their UUIDs and are treated as regular actors unless explicitly marked. Test that a repeated seed reuses the same actor UUID, that ordinary actor lookups still accept that UUID, and that a name ending in `-syn` cannot opt an ordinary actor into fixture privileges or cleanup.

## First pilot: MemTown residents

Seed distinct, labeled bot residents with public test profiles and window styles. Include a nearby resident who publishes a postcard, one who shares art, and a distant resident who lists an object. Use synthetic locations.

1. Discover the same published postcard from MemTown Square and User Block in Global mode.
2. Choose a Local radius and verify the distant resident drops out. Combine Local with Art and verify only the intended windows match.
3. Have the owner change the postcard to private. Verify both public discovery views and direct public retrieval respect the change.
4. Verify a bot cannot edit another resident's window and that repeating or cleaning the seed leaves unrelated users and their data intact.

## Related work

- MemTown host roadmap: ARK #63.
- Postcards discovery and synthetic-user lab: [Seravanna #100](https://github.com/mmdonohue/seravanna-site/pull/100).
- Attach test evidence to the tested revision using the approach in ARK #78.

This draft proposes the shared fixture contract and pilot. Runtime and host integration are follow-up work.
