# Narrated Cinema renders from a pinned vlog revision

## Purpose
Render a journal-derived vlog to an MP4 that preserves the author's narration and photo cuts.

## Implementation
- Extend the existing governed Cinema renderer and its FFmpeg path. Resolve the authorized, pinned vlog revision, photo and title-card cues, narration media, and rendering options. Reuse scoped rendering access and existing storage adapters.
- Derive explicit slide durations from the audio-clock cues. Hold the final slide through the end of narration. If the intro is enabled, shift the audio and content cues together. Keep existing silent audio behavior for ordinary reels.
- Save the MP4 as media on a Cinema artifact and link that artifact to the vlog revision, source media and render outcome. Use the pinned input set for idempotent retries. Failed renders are retryable and only successful outputs are playable.
- Keep the derivative private by default. The source journal and audio stay subject to their own permissions. Soundtrack mixing can follow the related Seravanna #105 proposal.

## Subtitles and music

Offer a captions-and-music export using the timed transcript and an approved soundtrack attached to the same journal. The original narration remains private and is omitted from this export. Preserve the same visual cues for photos, title cards, or video clips and the same subtitle offsets, including any intro shift. The narration clock continues to define timing even when the narration audio is muted. Render readable subtitles into the MP4. Allow the author to preview the complete mix before approving publication.

### Multiple tracks

Resolve ordered soundtrack assignments from the pinned timeline revision. Start each track at its assigned frame or range start, let it continue across frames in that range, and cut it at the end of the assignment. Leave unassigned spans silent and leave the visual and subtitle timing intact. Verify exports with two distinct tracks and an unassigned frame using synthetic audio, including a boundary between tracks.

## Acceptance

Render the same journal with narration and with captions over music. Verify the visual cuts and subtitle intervals match, the music plays in the second export, and the original voice is absent from that export.
Use an automated synthetic tone and visibly distinct frames to check MP4 streams, duration, timing around cuts, end hold, and intro offset. Verify an existing silent reel still renders and a render cannot resolve a different store's source audio.

## Sequence
Slice 4. Depends on the ARK attachment and timeline contracts. The mic UI can proceed in parallel once those contracts are available.
