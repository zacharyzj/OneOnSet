import { startAt } from './sound.ts'
import type { Episode, Shot } from './types.ts'

// Old snapshots don't include every newer optional key. Never attribute
// the rejected take's provenance or post-processing to an older negative.
export function selectTake(s: Shot, v: Partial<Shot>): Shot {
  return {
    ...s,
    ...v,
    video: v.video,
    renderRun: v.renderRun,
    capture: v.capture,
    takeFrames: v.takeFrames,
    videoReceipt: v.videoReceipt,
    videoHash: v.videoHash,
    videoS2V: v.videoS2V,
    videoWanCue: v.videoWanCue,
    timing: v.timing,
    mouth: v.mouth,
    direction: v.direction,
    videoOutdated: v.videoOutdated,
    videoLightx2v: v.videoLightx2v,
    videoH3End: v.videoH3End,
    voiceTake: v.voiceTake,
    // Old snapshots may have no audio metadata. Never overlay a rejected
    // native track on a previous picture when selecting its accepted take.
    ...(s.voiceTake || v.voiceTake ? { dubbing: v.dubbing } : {}),
    videoWanEnd: v.videoWanEnd,
    synced: v.synced,
    lipSync: v.lipSync,
    processed: v.processed,
    quality: v.quality,
    sourceTake: v.sourceTake,
  }
}
export function exportTake(s: Shot) {
  return s.takeState && s.takeState !== 'approved' && s.lastApproved?.video
    ? selectTake(s, s.lastApproved)
    : s
}

// Audition the candidate against the same surrounding takes and music offset
// as an episode export. Never replace the candidate with its own fallback.
export function reviewPlacement(source: Episode, index: number) {
  const shots = source.shots.map((shot, i) => (i === index ? shot : exportTake(shot)))
  return { episode: { ...source, shots }, clipStartSeconds: startAt(shots, index) }
}
