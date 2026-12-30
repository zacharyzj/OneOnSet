import { useEffect, type RefObject } from 'react'
import { useMediaUrl } from './ui.tsx'
import type { Shot } from './types.ts'
import type { AmbienceTrack } from './shotAmbience.ts'
import type { Soundtrack } from './sound.ts'

// One mix for the timeline player and each side of the review monitor.
// The disabled side must also silence its separate dub, ambience and music.
export type ClipMix = {
  shot?: Shot
  ambience?: AmbienceTrack
  music?: Soundtrack
  offset: number
  trimIn?: number
}
export function useClipSound(
  clip: RefObject<HTMLVideoElement | null>,
  video: Blob | undefined,
  { shot, ambience, music, offset, trimIn = 0 }: ClipMix,
  enabled = true,
) {
  const embedded = !!video && shot?.timing?.video === video && shot.timing.embeddedSpeech
  const speechUrl = useMediaUrl(!enabled || embedded ? undefined : shot?.dubbing?.audio)
  const ambienceUrl = useMediaUrl(enabled ? ambience?.audio : undefined)
  const musicUrl = useMediaUrl(enabled ? music?.audio : undefined)
  useEffect(() => {
    const v = clip.current
    if (!v) return
    if (!enabled) {
      v.muted = true
      return
    }
    v.muted = !!speechUrl || !!(shot?.videoS2V?.speech && !embedded) || !!music?.primary
    const speech = speechUrl ? new Audio(speechUrl) : null
    const environment = ambienceUrl ? new Audio(ambienceUrl) : null
    if (environment) environment.volume = ambience?.volume ?? 1
    const backing = musicUrl ? new Audio(musicUrl) : null
    if (backing) {
      backing.loop = !music?.primary
      backing.volume = music?.volume ?? (music?.primary ? 1 : 0.2)
    }
    const tracks = [speech, environment, backing].filter((a): a is HTMLAudioElement => !!a)
    const pause = () => tracks.forEach((a) => a.pause())
    const relative = () => Math.max(0, v.currentTime - trimIn)
    const sync = (tolerance: number) => {
      for (const a of tracks) {
        a.playbackRate = v.playbackRate
        if (!Number.isFinite(a.duration) || a.duration <= 0) continue
        const target =
          a === backing
            ? a.loop
              ? (offset + relative()) % a.duration
              : Math.min(a.duration, offset + relative())
            : Math.min(a.duration, relative())
        if (Math.abs(target - a.currentTime) > tolerance) a.currentTime = target
      }
    }
    const align = () => sync(0.012)
    const correctDrift = () => {
      if (!v.paused && !v.seeking && !v.ended) sync(0.035)
    }
    const resume = () => {
      align()
      if (v.paused || v.ended) return
      for (const a of tracks) {
        const position = a === backing ? offset + relative() : relative()
        if (a.loop || !a.duration || position < a.duration) void a.play().catch(() => {})
      }
    }
    for (const a of tracks) {
      a.preload = 'auto'
      a.addEventListener('loadedmetadata', align)
    }
    v.addEventListener('timeupdate', correctDrift)
    v.addEventListener('ratechange', align)
    v.addEventListener('playing', resume)
    v.addEventListener('seeked', resume)
    for (const evt of ['pause', 'waiting', 'seeking', 'ended']) v.addEventListener(evt, pause)
    if (!v.paused) resume()
    return () => {
      v.muted = true
      pause()
      for (const a of tracks) {
        a.removeEventListener('loadedmetadata', align)
        a.removeAttribute('src')
        a.load()
      }
      v.removeEventListener('timeupdate', correctDrift)
      v.removeEventListener('ratechange', align)
      v.removeEventListener('playing', resume)
      v.removeEventListener('seeked', resume)
      for (const evt of ['pause', 'waiting', 'seeking', 'ended']) v.removeEventListener(evt, pause)
    }
  }, [
    clip,
    enabled,
    video,
    shot?.id,
    shot?.videoS2V?.speech,
    embedded,
    speechUrl,
    musicUrl,
    music?.volume,
    music?.primary,
    ambienceUrl,
    ambience?.volume,
    offset,
    trimIn,
  ])
}
