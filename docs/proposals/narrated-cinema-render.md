# Narrated Cinema renders from a pinned vlog revision

## Purpose
Render a journal-derived vlog to an MP4 that preserves the author's narration and photo cuts.

## Implementation
- Extend the existing governed Cinema renderer and its FFmpeg path. Resolve the authorized, pinned vlog revision, photo and title-card cues, narration media, and rendering options. Reuse scoped rendering access and existing storage adapters.
- Derive explicit slide durations from the audio-clock cues. Hold the final slide through the end of narration. If the intro is enabled, shift the audio and content cues together. Keep existing silent audio behavior for ordinary reels.
- Save the MP4 as media on a Cinema artifact and link that artifact to the vlog revision, source media and render outcome. Use the pinned input set for idempotent retries. Failed renders are retryable and only successful outputs are playable.
- Keep the derivative private by default. The source journal and audio stay subject to their own permissions. Soundtrack mixing can follow the related Seravanna #105 proposal.

## Acceptance
Use an automated synthetic tone and visibly distinct frames to check MP4 streams, duration, timing around cuts, end hold, and intro offset. Verify an existing silent reel still renders and a render cannot resolve a different store's source audio.

## Sequence
Slice 4. Depends on the ARK attachment and timeline contracts. The mic UI can proceed in parallel once those contracts are available.
