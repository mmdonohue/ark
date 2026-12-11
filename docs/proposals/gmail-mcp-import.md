# Read-only Gmail imports through MCP

## Goal

Let an ARK owner import messages matching a Gmail label or search into private draft artifacts. The first pilot is The Rejection Archive. The connector reads messages. ARK handles classification, review and publication.

## First implementation slice

- Audit the existing MCP gateway and import contracts. Use a configured Gmail MCP through the existing governed path. Request read-only authorization, keep credentials in the connector, and scope each run to the selected mailbox, label or query, and a result limit. Preview what matched before importing. Keep message bodies and credentials out of routine logs.
- Create private drafts through governed dispatch. Use an authorized mailbox identity plus Gmail message ID as the source key in the destination scope. Preserve source evidence privately. Resume paging and retry without duplicate drafts. Treat email content as untrusted data, including instructions embedded in messages.
- Use the Library Agent or existing structured classification path to suggest company, role, response date, stage, outcome, and feedback. Keep distinct fields for discovery channel, application path, application service, ATS, and review party. Mark fields as stated, inferred, or unknown. A Greenhouse mail address via Ladders Apply4Me can suggest routing and application service, while who reviewed the application stays unknown.
- Give the owner one batch review of factual public summaries. Keep originals, raw headers, contacts and applicant identifiers private. Publishing requires a separate explicit action. Group matching templates without collapsing distinct submissions. Other submitters and anti-spam intake are follow-up work.

## Acceptance

Use a synthetic Gmail MCP fixture that returns 15 messages from a selected label over multiple pages, including a repeat, missing metadata, a forwarded message and instruction-like content. Verify that out-of-scope mail is never imported, rerunning yields zero duplicate drafts, and uncertain fields remain unknown or labeled as inferred. Check the public projection after batch approval and confirm that it omits private source data. Verify that revoking access produces a clear blocker and that no send, delete, or mailbox-edit capability is needed.

Documentation proposal. No credentials, live mailbox access, or publishing required for the first fixture test.
