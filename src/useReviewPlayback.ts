import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useMediaUrl } from './ui.tsx'
import { useClipSound, type ClipMix } from './useClipSound.ts'
import {
  addRange,
  heardSpans,
  mediaKey,
  pairedTime,
  type Alignment,
  type ReviewMap,
  type ReviewSide,
  type Sample,
  type Segment,
} from './review.ts'

export type Source = {
  file: Blob
  label: string
  mix?: ClipMix
  map?: ReviewMap
  fps?: number
  trim?: { start: number; duration: number; first: number }
}
export function useSourceKey(source?: Source) {
  const [state, set] = useState<{ source: Source; key?: string; progress?: number; problem?: string }>()
  const file = source?.file
  const trim = source?.trim
  const music = source?.mix?.music,
    ambience = source?.mix?.ambience,
    speech = source?.mix?.shot?.dubbing?.audio,
    offset = source?.mix?.offset
  useEffect(() => {
    if (!file || !source) {
      set(undefined)
      return
    }
    const c = new AbortController()
    async function identify(owner: Source) {
      const input = owner.file
      let key = await mediaKey(input, c.signal, (progress) => {
        if (!c.signal.aborted) set({ source: owner, progress })
      })
      if (music || ambience || speech || trim) {
        const parts = []
        for (const track of [music?.audio, ambience?.audio, speech])
          parts.push(track ? await mediaKey(track, c.signal) : null)
        key = await mediaKey(
          new Blob([
            JSON.stringify([
              key,
              ...parts,
              music?.primary,
              music?.volume,
              ambience?.volume,
              music && offset,
              trim?.start,
              trim?.duration,
            ]),
          ]),
          c.signal,
        )
      }
      if (!c.signal.aborted) set({ source: owner, key })
    }
    void identify(source).catch(() => {
      if (!c.signal.aborted) set({ source, problem: '无法核对文件内容，请重新选择。' })
    })
    return () => c.abort()
  }, [source, file, music, ambience, speech, offset, trim?.start, trim?.duration])
  // A different cut or mix of the same video cannot inherit the last key
  // while its audio and trim are still being identified.
  return state?.source === source ? state : undefined
}
type Side = 'A' | 'B' | 'mute'
type Config = {
  a?: Source
  b?: Source
  alignment: Alignment
  mapA?: ReviewMap
  mapB?: ReviewMap
  listen: boolean
  enabled: boolean
  audio: Side
  rate: number
  onEnd: () => void
}
function hasTrack(v: HTMLVideoElement) {
  const track = v as HTMLVideoElement & {
    webkitAudioDecodedByteCount?: number
    audioTracks?: { length: number }
    mozHasAudio?: boolean
  }
  return !!(track.audioTracks?.length || track.mozHasAudio || track.webkitAudioDecodedByteCount)
}
const noMix = { offset: 0 }
function useMonitor(source: Source | undefined, enabled: boolean) {
  const ref = useRef<HTMLVideoElement>(null)
  const url = useMediaUrl(source?.file)
  const [loaded, setLoaded] = useState<{ url: string; duration: number }>()
  const [failed, fail] = useState<string>()
  const trim = source?.trim
  const duration =
    loaded?.url === url && loaded ? (trim ? Math.round(trim.duration * 1000) : loaded.duration) : 0
  const valid =
    !trim ||
    !loaded ||
    loaded.url !== url ||
    Math.round((trim.start + trim.duration) * 1000) <= loaded.duration + 2
  const start = trim?.start ?? 0
  const read = (v: HTMLVideoElement) =>
    Math.max(0, Math.min(duration, Math.round((v.currentTime - start) * 1000)))
  const write = (v: HTMLVideoElement, t: number) => {
    v.currentTime = start + t / 1000
  }
  useClipSound(ref, source?.file, source?.mix ?? noMix, enabled)
  function metadata() {
    const v = ref.current
    if (!v || !url || v.src !== url || !Number.isFinite(v.duration) || v.duration <= 0) return
    if (v.duration > 86400) {
      fail(url)
      return
    }
    setLoaded({ url, duration: Math.round(v.duration * 1000) })
  }
  return {
    ref,
    url,
    duration,
    read,
    write,
    start,
    error: !valid || (!!url && failed === url),
    props: {
      ref,
      src: url,
      preload: 'auto',
      playsInline: true,
      onLoadedMetadata: metadata,
      onDurationChange: metadata,
      onError: () => {
        if (url) fail(url)
      },
    },
  }
}

export function useReviewPlayback({
  a,
  b,
  alignment,
  mapA,
  mapB,
  listen,
  enabled,
  audio,
  rate,
  onEnd,
}: Config) {
  const left = useMonitor(a, enabled && (listen || audio === 'A'))
  const right = useMonitor(b, enabled && !listen && audio === 'B')
  const [running, run] = useState(false)
  const [position, move] = useState(0)
  const [problem, fail] = useState('')
  const [played, setPlayed] = useState<Segment[]>([])
  const [audible, audibleNow] = useState(false)
  const [unmapped, missing] = useState(false)
  const sample = useRef<Sample | undefined>(undefined)
  const finished = useRef(false)
  const cursor = useRef(0)
  const auto = useRef(false)
  const [revision, change] = useState(0)
  const duration = left.duration
  const ready = !!duration && (!b || !!right.duration) && enabled && !left.error && !right.error
  const speed = listen ? 1 : rate
  const file = a?.file
  const target = (t: number) => pairedTime(t, duration, right.duration, alignment, mapA, mapB)
  function follower(t: number, moving: boolean) {
    const v = right.ref.current
    if (!v || !right.duration) return
    const next = target(t)
    missing(next === undefined)
    if (next === undefined) {
      v.pause()
      return
    }
    const r = speed * (alignment === 'progress' ? right.duration / duration : 1)
    const step = r < 0.25 || r > 4
    if (!moving || step || next >= right.duration) v.pause()
    if (Math.abs((v.currentTime - right.start) * 1000 - next) > (moving && !step ? 35 : 1))
      right.write(v, next)
    if (!moving || step || next >= right.duration) return
    if (v.playbackRate !== r) v.playbackRate = r
    if (v.paused && !v.seeking)
      void v.play().catch((e) => {
        if (e.name !== 'AbortError') fail('B 版无法播放，请检查文件。')
      })
  }
  function capture(v: HTMLVideoElement, final = false) {
    if (!listen) return
    const track = hasTrack(v)
    if (track && !audible) audibleNow(true)
    const ok =
      enabled &&
      !document.hidden &&
      !v.seeking &&
      !v.muted &&
      v.volume > 0 &&
      v.playbackRate === 1 &&
      (final || !v.paused)
    const now = { at: left.read(v), wall: performance.now() }
    if (!ok) {
      sample.current = undefined
      return
    }
    sample.current ??= now
    const spans = heardSpans(sample.current, now, true, v.played)
    if (spans.length) setPlayed((r) => spans.reduce((all, p) => addRange(all, ...p), r))
  }
  function tick() {
    const v = left.ref.current
    if (!v || v.seeking || !ready) return
    const t = left.read(v)
    cursor.current = t
    move(t)
    capture(v, v.ended)
    follower(t, !v.paused && !v.ended && v.readyState >= 3)
    if (a?.trim && !v.paused && t >= duration) complete()
  }
  function complete() {
    if (finished.current) return
    finished.current = true
    pause()
    onEnd()
  }
  function pause() {
    const v = left.ref.current
    if (v && !v.paused) {
      capture(v)
      v.pause()
    }
    right.ref.current?.pause()
    sample.current = undefined
    run(false)
    auto.current = false
  }
  function start() {
    const v = left.ref.current
    if (!v || !ready) return
    fail('')
    finished.current = false
    if (v.ended || left.read(v) >= duration) seek(0)
    v.playbackRate = speed
    if (listen) sample.current = { at: left.read(v), wall: performance.now() }
    void v.play().catch((e) => {
      if (e.name !== 'AbortError') fail('播放失败，请检查文件或重新选择视频。')
    })
  }
  function prepare(at = 0, autoplay = false) {
    pause()
    cursor.current = at
    auto.current = autoplay
    change((n) => n + 1)
    move(at)
  }
  function seek(t: number) {
    const v = left.ref.current
    if (!v || !duration) return
    const clamped = Math.min(duration, Math.max(0, Math.round(t)))
    sample.current = undefined
    left.write(v, clamped)
    cursor.current = clamped
    move(clamped)
    follower(clamped, false)
  }
  useLayoutEffect(() => {
    setPlayed([])
    audibleNow(false)
    sample.current = undefined
  }, [file, listen])
  useLayoutEffect(() => {
    fail('')
    missing(false)
    const l = left.ref.current,
      r = right.ref.current
    return () => {
      l?.pause()
      r?.pause()
      sample.current = undefined
    }
  }, [left.url, right.url, listen])
  useEffect(() => {
    if (!enabled) {
      pause()
      return
    }
    if (!ready) return
    const v = left.ref.current!
    if (v.playbackRate !== speed) v.playbackRate = speed
    if (v.paused && Math.abs((v.currentTime - left.start) * 1000 - cursor.current) > 1) seek(cursor.current)
    else follower(cursor.current, !v.paused)
    if (auto.current) {
      auto.current = false
      start()
    }
  }, [
    enabled,
    ready,
    left.url,
    right.url,
    listen,
    alignment,
    mapA,
    mapB,
    speed,
    duration,
    right.duration,
    revision,
    left.start,
    right.start,
  ])
  useEffect(() => {
    if (!running || !ready) return
    let timer = 0
    function loop() {
      tick()
      timer = requestAnimationFrame(loop)
    }
    timer = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(timer)
  }, [
    running,
    ready,
    left.url,
    right.url,
    alignment,
    speed,
    listen,
    mapA,
    mapB,
    duration,
    right.duration,
    audible,
    left.start,
    right.start,
  ])
  useEffect(() => {
    function visibility() {
      if (document.hidden) pause()
    }
    document.addEventListener('visibilitychange', visibility)
    return () => document.removeEventListener('visibilitychange', visibility)
  }, [listen, enabled, duration])
  const error = left.error
    ? 'A 版无法解码，请选择浏览器支持的 MP4 或 WebM。'
    : right.error
      ? 'B 版无法解码，请更换文件或移除 B 版。'
      : problem
  return {
    left,
    right,
    ready,
    running,
    position,
    duration,
    played,
    audible,
    unmapped,
    error,
    prepare,
    pause,
    start,
    seek,
    toggle: () => (running ? pause() : start()),
    read: (side: ReviewSide) => {
      const monitor = side === 'A' ? left : right
      const v = monitor.ref.current
      return v ? monitor.read(v) : 0
    },
    events: {
      onPlaying: () => {
        if (!enabled) {
          pause()
          return
        }
        run(true)
        tick()
      },
      onSeeking: () => {
        sample.current = undefined
        right.ref.current?.pause()
      },
      onSeeked: () => {
        sample.current = undefined
        tick()
      },
      onWaiting: () => {
        right.ref.current?.pause()
      },
      onVolumeChange: () => {
        const v = left.ref.current
        if (v && (v.muted || v.volume === 0)) sample.current = undefined
      },
      onRateChange: () => {
        if (left.ref.current?.playbackRate !== 1) sample.current = undefined
      },
      onTimeUpdate: () => {
        if (!running) tick()
      },
      onPause: () => {
        const v = left.ref.current
        if (v && v.src === left.url) capture(v, true)
        sample.current = undefined
        right.ref.current?.pause()
        run(false)
      },
      onEnded: () => {
        tick()
        complete()
      },
    },
  }
}
