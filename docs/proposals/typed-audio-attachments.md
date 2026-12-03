# Typed audio attachments on a parent artifact

## Purpose
An authorized user can attach a recording to a journal, postcard, or task. The attachment belongs to that parent and declares its role, such as narration or soundtrack. A voice recorder is one way to supply audio.

## Add sound on the parent

Expose one **Add sound** affordance on supported artifacts. **Record** saves microphone audio to the parent. **Select soundtrack** lets the author preview and choose a track from approved sources, including candidates discovered through the configured sound-library MCP. Both paths create the same kind of typed attachment through governed media actions. Preserve the source and applicable license information on a library track. The attachment's role describes how the parent uses the audio. A narration and a soundtrack can coexist.

Treat MCP as a discovery source. Once selected and approved for use, the track resolves through ARK's own media storage and access rules. Keep additions private with the parent until authorized for publication. Seravanna #105 tracks soundtrack discovery and Cinema mixing details.

## Implementation
- Extend the existing artifact-media and storage paths through governed dispatch. Inspect the current media schema before choosing where to store the role and revision. Keep binary data in media storage and persist a durable attachment reference on the parent.
- Capture the media type, duration when known, content digest or immutable storage revision, and source provenance. Backward compatibility covers existing media without a role. Parent and attachment management follow the current store scope and ownership contracts.
- Keep source recordings private unless explicitly selected for an approved publication. Verify media access independently of any derivative preview. Handle failed uploads and attachment retries without publishing orphaned bytes or creating duplicate attachments.

## Acceptance
Attach a narration recording to a private journal and demonstrate that a reader authorized for the parent can retrieve it. A second store and the public postcard endpoint cannot retrieve it. Replay the same attachment request and verify it leaves one attachment. Existing image and reel attachments still work.

## Sequence
This is slice 1 of Journal → Vlog → Cinema → MP4. Subsequent slices cover the journal timeline, mic capture, narrated Cinema, and end-to-end export. ARK #71 covers text dictation for Mission Control. ARK #65 covers journal privacy and provenance.
