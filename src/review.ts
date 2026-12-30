import { exportTake } from './cutSelection.ts'
import { clipDuration } from './subtitles.ts'
import { intIn, isDigest, record } from './takeSource.ts'
import type { Episode } from './types.ts'

export type ReviewSide = 'A' | 'B'
export type ReviewMap = { id: string; end: number }[]
export type Segment = [number, number]
type ReviewResult = { key: string; state: 'fixed' | 'keep' }
export type ReviewIssue = {
  id: string
  kind: 'picture' | 'sound' | 'sync'
  scope: 'shot' | 'film'
  key: string
  version: string
  at: number
  shot?: { id: string; offset: number; previous?: string; next?: string }
  text: string
  result?: ReviewResult
  earlierResults?: ReviewResult[]
}
export type FilmReview = {
  key: string
  duration: number
  map?: ReviewMap
  heard: Segment[]
}
export type ReviewBook = { v: 1; issues: ReviewIssue[]; films: FilmReview[] }
export const emptyReview: ReviewBook = { v: 1, issues: [], films: [] }
export const segmentMs = 10000
const maxTime = 24 * 3600 * 1000

// Local content identity, independent of the file name and modification date.
// Hash all bytes with a bounded working set, including the final short block.
// This is a versioned review key, not the delivery file's SHA-256 checksum.
const keys = new WeakMap<Blob, string>()
export async function mediaKey(file: Blob, signal: AbortSignal, report?: (n: number) => void) {
  signal.throwIfAborted()
  const cached = keys.get(file)
  if (cached) return cached
  if (!file.size || file.size > 128 * 1024 ** 3) throw Error('请选择不超过 128 GiB 的有效视频。')
  const block = 4 * 1024 ** 2
  const tag = new TextEncoder().encode('OneOnSet/review/1/' + file.size + '/')
  const data = new Uint8Array(tag.length + Math.ceil(file.size / block) * 32)
  data.set(tag)
  for (let pos = 0; pos < file.size; pos += block) {
    signal.throwIfAborted()
    const part = await file.slice(pos, pos + block).arrayBuffer()
    data.set(new Uint8Array(await crypto.subtle.digest('SHA-256', part)), tag.length + 32 * (pos / block))
    report?.(Math.min(100, Math.floor((100 * (pos + block)) / file.size)))
  }
  const key = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (c) =>
    c.toString(16).padStart(2, '0'),
  ).join('')
  signal.throwIfAborted()
  keys.set(file, key)
  return key
}
export function timecode(ms: number) {
  const n = Math.max(0, Math.round(ms))
  const pad = (v: number) => String(v).padStart(2, '0')
  return (
    pad(Math.floor(n / 60000)) +
    ':' +
    pad(Math.floor(n / 1000) % 60) +
    '.' +
    String(n % 1000).padStart(3, '0')
  )
}
export function parseTimecode(value: string) {
  const m = /^(?:(\d{1,4}):)?(\d{1,5})(?:\.(\d{1,3}))?$/.exec(value.trim())
  if (!m || (m[1] && +m[2] >= 60)) return
  const ms = (Number(m[1] || 0) * 60 + Number(m[2])) * 1000 + Number((m[3] || '').padEnd(3, '0'))
  return ms <= maxTime ? ms : undefined
}
// Compute each boundary from its frame number. Adding a rounded 41.667 ms
// step to the cursor instead would accumulate one frame of error in 5 s.
export function stepFrame(at: number, fps: number, direction: -1 | 1) {
  const index = Math.floor((at * fps) / 1000)
  return Math.max(0, Math.ceil(((index + direction) * 1000) / fps))
}
export function cutMap(ep: Episode): ReviewMap {
  let seconds = 0
  return ep.shots.map((s) => {
    seconds += clipDuration(exportTake(s))
    return { id: s.id, end: Math.round(seconds * 1000) }
  })
}
export function canBind(map: ReviewMap, duration: number) {
  return (
    !!map.length &&
    duration > 0 &&
    Math.abs(map.at(-1)!.end - duration) <= 85 &&
    new Set(map.map((m) => m.id)).size === map.length
  )
}
export function shotAt(map: ReviewMap | undefined, at: number) {
  if (!map?.length || at < 0) return
  const i = map.findIndex((m) => at < m.end)
  if (i < 0) return
  return { i, id: map[i].id, start: map[i - 1]?.end ?? 0, end: map[i].end }
}
export function atShot(map: ReviewMap, i: number, offset: number) {
  if (!map[i]) return
  return { id: map[i].id, offset, previous: map[i - 1]?.id, next: map[i + 1]?.id }
}
export function anchor(map: ReviewMap | undefined, at: number) {
  const located = shotAt(map, at)
  return map && located ? atShot(map, located.i, at - located.start) : undefined
}
// Never project an old absolute time onto a different master. A known shot ID
// and a still-valid offset are required when the file changes.
export function locateIssue(
  issue: ReviewIssue,
  key: string,
  scope: ReviewIssue['scope'],
  duration: number,
  map?: ReviewMap,
  id?: string,
) {
  if (!duration) return
  if (scope === 'shot' && (!id || issue.shot?.id !== id)) return
  if (scope === issue.scope && issue.key === key) return issue.at < duration ? issue.at : undefined
  const shot = issue.shot
  if (!shot) return
  if (scope === 'shot') return shot.offset < duration ? shot.offset : undefined
  const i = map?.findIndex((r) => r.id === shot.id) ?? -1
  if (!map || i < 0) return
  const target = (map[i - 1]?.end ?? 0) + shot.offset
  if (target < map[i].end && target < duration) return target
}
export type Alignment = 'time' | 'progress' | 'shots'
export function pairedTime(
  ms: number,
  a: number,
  b: number,
  mode: Alignment,
  from?: ReviewMap,
  to?: ReviewMap,
) {
  if (!a || !b) return
  if (mode === 'progress') return Math.min(b, Math.round((ms * b) / a))
  if (mode === 'time') return Math.min(b, ms)
  const shot = anchor(from, ms)
  if (!shot || !to) return
  const i = to.findIndex((r) => r.id === shot.id)
  if (i < 0) return
  const at = (to[i - 1]?.end ?? 0) + shot.offset
  return at < to[i].end && at < b ? at : undefined
}
export function addRange(ranges: Segment[], start: number, end: number): Segment[] {
  if (end <= start || start < 0 || !Number.isFinite(end)) return ranges
  const merged: Segment[] = []
  for (const [a, b] of [...ranges, [start, end] as Segment].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && a <= last[1]) last[1] = Math.max(b, last[1])
    else merged.push([a, b])
  }
  return merged
}
export function segments(duration: number): Segment[] {
  if (!intIn(duration, 1, maxTime)) return []
  return Array.from({ length: Math.ceil(duration / segmentMs) }, (_, i) => [
    i * segmentMs,
    Math.min(duration, (i + 1) * segmentMs),
  ])
}
export const covered = (ranges: Segment[], [a, b]: Segment) => ranges.some(([x, y]) => x <= a && y >= b)
export function nextGap(ranges: Segment[], duration: number) {
  let at = 0
  for (const [a, b] of ranges) {
    if (a > at) break
    at = Math.max(b, at)
  }
  return at < duration ? at : undefined
}
export function confirmHeard(previous: Segment[], played: Segment[], duration: number) {
  let next = previous
  for (const part of segments(duration)) if (covered(played, part)) next = addRange(next, ...part)
  return next
}
export type Sample = { at: number; wall: number }
// Native played ranges preserve the decoder's exact starting position, even
// when the browser delays the first playing event or throttles animation frames.
// Intersect them with a single uninterrupted, audible foreground session.
export function heardSpans(
  start: Sample | undefined,
  now: Sample,
  eligible: boolean,
  ranges: TimeRanges,
): Segment[] {
  if (!start || !eligible || now.wall < start.wall || now.at <= start.at) return []
  const result: Segment[] = []
  const limit = Math.min(now.at, start.at + Math.round(now.wall - start.wall) + 100)
  for (let i = 0; i < ranges.length; i++) {
    const from = Math.max(start.at, Math.round(ranges.start(i) * 1000))
    const to = Math.min(limit, Math.round(ranges.end(i) * 1000))
    if (to > from) result.push([from, to])
  }
  return result
}

export function reviewResult(issue: ReviewIssue, key: string) {
  return issue.result?.key === key ? issue.result : issue.earlierResults?.find((r) => r.key === key)
}

// Reopening a note affects only the version being reviewed.
export function decideIssue(issue: ReviewIssue, key: string, state?: ReviewResult['state']): ReviewIssue {
  const history = (issue.earlierResults ?? []).filter((r) => r.key !== key)
  if (issue.result && issue.result.key !== key) history.push(issue.result)
  const result = state ? { key, state } : history.pop()
  return { ...issue, result, earlierResults: history.length ? history : undefined }
}

function validResults(issue: Record<string, unknown>) {
  const prior = issue.earlierResults === undefined ? [] : issue.earlierResults
  if (!Array.isArray(prior) || prior.length > 99 || (prior.length && issue.result === undefined)) return false
  const keys = new Set()
  for (const raw of issue.result === undefined ? prior : [issue.result, ...prior]) {
    const r = record(raw)
    if (!isDigest(r.key) || keys.has(r.key) || (r.state !== 'keep' && r.state !== 'fixed')) return false
    keys.add(r.key)
  }
  return true
}

export function putFilm(book: ReviewBook, film: FilmReview): ReviewBook {
  return { ...book, films: [film, ...book.films.filter((r) => r.key !== film.key)] }
}

function short(v: unknown, max = 160) {
  return typeof v === 'string' && v.length > 0 && v.length <= max
}
function validMap(input: unknown, duration: number) {
  if (!Array.isArray(input) || !input.length || input.length > 5000) return false
  let last = 0
  const ids = new Set()
  for (const row of input) {
    const s = record(row)
    if (!short(s.id) || ids.has(s.id) || !intIn(s.end, last + 1, maxTime)) return false
    last = s.end
    ids.add(s.id)
  }
  return Math.abs(last - duration) <= 85
}
export function validReview(input: unknown): input is ReviewBook {
  const b = record(input)
  if (
    b.v !== 1 ||
    !Array.isArray(b.issues) ||
    !Array.isArray(b.films) ||
    b.issues.length > 500 ||
    b.films.length > 50
  )
    return false
  const keys = new Set()
  for (const row of b.films) {
    const f = record(row)
    if (
      !isDigest(f.key) ||
      keys.has(f.key) ||
      !intIn(f.duration, 1, maxTime) ||
      !Array.isArray(f.heard) ||
      f.heard.length > Math.ceil(f.duration / segmentMs) ||
      (f.map !== undefined && !validMap(f.map, f.duration))
    )
      return false
    keys.add(f.key)
    let end = 0
    for (const v of f.heard) {
      if (
        !Array.isArray(v) ||
        v.length !== 2 ||
        !intIn(v[0], end, f.duration) ||
        !intIn(v[1], v[0] + 1, f.duration) ||
        v[0] % segmentMs ||
        (v[1] !== f.duration && v[1] % segmentMs)
      )
        return false
      end = v[1]
    }
  }
  const seen = new Set()
  for (const row of b.issues) {
    const i = record(row),
      s = record(i.shot)
    if (
      !short(i.id) ||
      seen.has(i.id) ||
      !isDigest(i.key) ||
      !short(i.version, 60) ||
      !intIn(i.at, 0, maxTime) ||
      !short(i.text, 300) ||
      (i.scope !== 'shot' && i.scope !== 'film') ||
      (i.kind !== 'picture' && i.kind !== 'sound' && i.kind !== 'sync') ||
      !validResults(i) ||
      ((i.scope === 'shot' || i.shot !== undefined) &&
        (!short(s.id) ||
          !intIn(s.offset, 0, maxTime) ||
          (s.previous !== undefined && !short(s.previous)) ||
          (s.next !== undefined && !short(s.next))))
    )
      return false
    seen.add(i.id)
  }
  return true
}
