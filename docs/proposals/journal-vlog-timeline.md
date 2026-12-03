# Journal-to-vlog timeline

## Purpose
One journal entry can yield a narrated photo vlog. The journal remains the parent of the source narration attachment. The private vlog draft references that attachment and contains the sequence Cinema will render.

## Implementation
- Reuse journal contracts and artifact relations. Link the draft to its journal, retain experienced and captured dates, and pin the narration attachment revision. Preserve private journal context through existing access rules.
- Store ordered photo and title-card cues with stable IDs and integer offsets from the start of the audio. Use the audio clock for photo cuts. Transcript timestamps drive transcript playback and optional captions. Keep the editable transcript separate from original media.
- Persist edits as revisions, including a corrected title card or adjusted cue, without requiring rerecording. Validate the first cue, ordering, bounds, and authorized photo references. Use a deterministic final slide hold through narration end.
- Support an optional POL / STILL HERE intro. Prepending it shifts narration and all of its cues together in the exported video.

## Acceptance
Resave and reload a draft with about twenty photos, an airport title card, a transcript edit, and one adjusted cut. The same source audio and authorized photos resolve. Existing journal and postcard publication paths keep their access rules.

## Sequence
Slice 2. Depends on typed parent audio attachments and reuses journal semantics from ARK #65. Its contract is consumed by the mic capture UI and Cinema renderer.
