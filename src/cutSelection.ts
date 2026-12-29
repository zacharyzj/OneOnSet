import { startAt } from './sound.ts'
import type { Episode, Shot } from './types.ts'

export function exportTake(s: Shot) {
  return s.takeState && s.takeState !== 'approved' && s.lastApproved?.video ? { ...s, ...s.lastApproved } : s
}

// Audition the candidate against the same surrounding takes and music offset
// as an episode export. Never replace the candidate with its own fallback.
export function reviewPlacement(source: Episode, index: number) {
  const shots = source.shots.map((shot, i) => (i === index ? shot : exportTake(shot)))
  return { episode: { ...source, shots }, clipStartSeconds: startAt(shots, index) }
}
