# Proposal — Self-Evaluating Memoir: Plausibility Index and Evidence Agent

**Status:** Future planning proposal; no implementation in this PR.
**Home:** ARK OS core artifact relationships and optional agent workflow. Seravanna/ChatGPT voice Postcards may eventually feed the memoir, but are not prerequisites.
**Creative working title:** *Fragile Ankles, Like a Race Horse: An Autobiography Under Investigation.*
**Artistic closing frame:** *Still Here — An Unsuccessful Application for Sainthood.*

## Product thesis
A memoir that can **examine its own claims** while preserving the author's firsthand storytelling intact. Each memory remains a durable owner-controlled story artifact; an independent, revisable agent examines the event's chronology, corroboration, alternative explanations, uncertainty, and where meaningful, quantitative probability.

The human narrator tells the story. The reviewing agent interrogates the evidence; it does not rewrite the story or declare spiritual truths. A reader can inspect the differences and make up their own mind.

## Core event interpretation types
Use these as author-selectable or agent-suggested **non-exclusive labels**, not exhaustive, mutually exclusive or mutually provable categories:
- `neutral`: ordinary, no notable extraordinary outcome established
- `skilled`: documented capabilities or purposeful actions materially influenced the outcome
- `lucky`: chance or favorable timing plausibly contributed
- `divine`: **the author's optional spiritual interpretation**, not a statistical conclusion, objective claim, or scientifically scored supernatural mechanism

Allow combinations (e.g. skilled + lucky). Distinguish `author_interpretation` from `agent_assessment` and supporting evidence. An agent **must never assign divine as an empirical finding** or downgrade the author's private beliefs as errors. Prefer phrasing `divine_possible_author_interpretation` in structured data if a downstream consumer might mistake the label for a factual classifier.

## Data model — illustrative, audit canonical ARK types first
- `memoir_project`: container/collection with title, author, permissions, narrative order and optional sections.
- `memoir_section`: e.g., `I Will Cry Tomorrow` > `The Bleak Years`; `There Has to Be a Morning After`; sections can nest without forcing chronology.
- `story`: immutable or versioned raw original dictation/transcript plus optional polished public projection. Preserve audio provenance and never claim a source recording exists if only text exists.
- `memoir_event`: distinct bounded event inside a story; event time can be a range and have uncertainty, location only when author approves, and linked actors kept private by default.
- `evidence`: source reference, attestation/witness, dates and uncertain facts with reliability/consent provenance; a memoir does not imply independent verification.
- `plausibility_assessment`: versioned derived artifact: event refs, model/agent version, evidence IDs, candidate mechanisms, confidence per proposition, author labels, reviewer findings, open questions, calculations, assumptions and limitations.
- `memoir_index_snapshot`: derived, rebuildable chronological timeline of assessments; provenance to exact inputs and algorithm version.

Prefer current ARK artifact types/graph edges over inventing database tables. The **owner is absolute**; agents are stewards, never authorized to publish, overwrite private source memories, or expose named third parties.

## Probability discipline
**Never fabricate numeric odds.** For a defensible estimate, require explicit target event definition, reference class, denominator/base rate, relevant exposure duration, conditional context, data source, selection process, sample quality, and uncertainty bounds. If any essential component is missing, output `unquantifiable` with reasons and, optionally, clearly hypothetical sensitivity scenarios, never disguised as measured probabilities.

- Do not multiply probabilities across stories without justified independence and explicitly modeled ascertainment/selection.
- Account for selection bias, survivorship bias, hindsight, correlated events, personal skill and increased exposure to unusual situations; a memoir selects dramatic incidents, not a random life sample.
- Avoid interpreting a cumulative 'miracle score' as a scientifically validated measure. If a single chart is desired, call it a **narrative plausibility index** with explicit, documented human-chosen rubric and uncertainty, separate from probability of life events. Present event-level data and coverage; do not extrapolate from unobserved years.
- Allow audit disagreement and corrections without erasing the original narrative.
- `divine` is not a frequency estimate and cannot be calculated from unexplained residual probability. Leaving a question open is a valid result.

## Timeline UX
- Chronological and author-defined narrative timelines can coexist (dates may be uncertain).
- Layers: event timing; author interpretation (`neutral/skilled/lucky/divine`); agent-supported mechanisms; estimability/evidence-confidence; high-level exposure context.
- Show gaps as gaps, not zero-event years. Distinguish anecdote from corroborated fact and measurable probability from heuristic index.
- Filter by sections, years, recurring motifs, themes, evidence state; clicking a point returns original story, event breakdown, evidence sources, disagreements and assessment version.
- Optional time slider for changes to the *assessment record* over publication history, not just event chronology.
- Draft/private by default. Readers only see deliberately published story/assessment projections, with third-party details redacted when needed.

## Memoir agent workflow (proposal)
1. **Capture:** authored story or voice transcript as private immutable source; optionally choose a memoir project.
2. **Extract suggestions:** identify event candidates, times, participants, alternatives, uncertainties, and likely evidence. Author chooses what becomes an event; no phantom memories.
3. **Classify interpretations:** author sets labels, agent suggests explanations with evidence and explicit uncertainty, never conflating the two.
4. **Investigate:** link documents, witness attestations (with consent), geography/chronology, and credible statistical reference classes; no unauthorized background searches or contact.
5. **Assess:** estimate only when justifiable, otherwise unquantifiable or scenario analysis. Explain why.
6. **Validate:** independent checks for fabricated references, arithmetic, circular evidence, missing assumptions, privacy and narrative contamination; issue a validation artifact.
7. **Timeline:** rebuild derived index from approved assessment versions; display known gaps.
8. **Publish:** separate owner-reviewed public Postcard/section/assessment projection. Never leak private diary background noise, recordings, witnesses or medical facts by association.

## Examples (test fixtures only)
- **Austin search for Nick:** author recounts arriving, locating a police officer who had detained his son, then meeting at a hospital; distinguish remembered timeline, corroboration, persistence and chance. Do not invent a numerical probability or claim direct random discovery of the son.
- **Chicago cycling escape stories:** possible skill, familiar terrain and chance; require context, don't calculate pursuit odds from no denominator; no operational tactics required.
- **Childhood racetrack / racehorse imagery:** an autobiographical motif, not an inherently improbable event.
- **Illness and survival:** never infer prognosis or medical statistics from incomplete personal history; optional private memoir data subject to authorization, consent, and safety review.
- **Sainthood application:** an artistic performance, with speculative divine interpretation belonging to author belief rather than an ARK empirical finding.

## Suggested delivery slices
A. Read-only canonical type/contract and relation audit; identify reusable Journal/Postcard or Event artifacts and permissions.
B. Pure schema/validation for `memoir_event` and `plausibility_assessment` with deterministic fixtures; no production DB or public access.
C. Agent prompt/contract and independent validation, requiring explicit citation and `unquantifiable` outcome where evidence is insufficient.
D. Private timeline (simple list before visualization), owner-controlled classifications and links to original story.
E. Optional index visualization with visible methodology, gaps and uncertainty.
F. Owner-approved publication workflow, preserving private and public separation.

## Acceptance tests
- A single event may be `skilled + lucky` and `author: divine`, with no empirical divine probability.
- A story lacking a credible denominator returns `unquantifiable` rather than '1 in X'.
- Corrections generate new assessments and preserve prior source and provenance.
- Date ranges and unknown dates do not turn into fabricated single dates.
- No private diary, health history, witnesses, third-party identities or `background_noise` in public projection.
- No aggregate index summing independent-looking probabilities without a valid model.
- Agent outputs trace to exact source events, evidence and computation/validation versions.
- No application code, service deployment, statistical claims or scientific endorsements in the planning PR.

## Agent handoff
Inspect current ARK repository before implementation. Define the smallest additive contract reusing canonical artifacts and dispatch paths. Return a PR-sized implementation plan and test matrix for human review. Follow ARK governance, provenance, least privilege, and independent validation. Stop before code changes until authorized.
