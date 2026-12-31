import { validReview } from './review.ts'
import { validSourceData } from './takeSource.ts'
import type { ArchiveProject } from './store.ts'

export function check(condition: unknown, reason = '归档结构无效或不完整，未写入项目。'): asserts condition {
  if (!condition) throw Error(reason)
}
export function row(value: unknown): asserts value is Record<string, unknown> {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
  )
}
export function size(value: unknown, max: number): asserts value is number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max)
}
export function cleanKey(key: string) {
  check(!['__proto__', 'prototype', 'constructor', '$archivePart'].includes(key))
}

export function attachmentPath(name: string) {
  const components = name.split('/')
  check(
    name.length <= 2048 &&
      components.length <= 32 &&
      components.every(
        (part) =>
          part.length > 0 &&
          part.length <= 240 &&
          !/^[.]|[. ]$|[<>:"\\|?*\x00-\x1f\x7f]/.test(part) &&
          !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|^(?:node_modules|__pycache__|venv|python_embeded)$/i.test(
            part,
          ),
      ) &&
      /\.(?:mp4|m4v|mkv|mov|webm|avi|flac|wav|m4a|aac|mp3|ogg|opus|png|jpe?g|gif|bmp|webp|avif|tiff?|srt|ass|vtt|lrc|md|txt|csv|json|xml|edl|fcpxml|muxucut)$/i.test(
        name,
      ),
    '仅支持影音、图片、字幕及常用工程文档，请勿选择运行环境或隐藏目录。',
  )
  return name
}

function strings(value: unknown, names: string[]) {
  row(value)
  for (const k of names) check(typeof value[k] === 'string')
}
function image(value: unknown) {
  check(
    !value ||
      (value instanceof Blob && /^image\//.test(value.type)) ||
      (typeof value === 'string' && /^(?:data:image\/|\/(?!\/))/.test(value)),
  )
}
function scripts(data: unknown) {
  row(data)
  check(typeof data.title === 'string' && Array.isArray(data.episodes))
  for (const e of data.episodes) {
    strings(e, ['title', 'outline', 'body'])
    check(Array.isArray(e.shots))
    if (e.reviewBook !== undefined) check(validReview(e.reviewBook))
    for (const s of e.shots) {
      strings(s, ['id', 'scene', 'description', 'camera', 'dialogue'])
      check(
        Array.isArray(s.characters) &&
          s.characters.every((c: unknown) => typeof c === 'string') &&
          Number.isFinite(s.seconds),
      )
      for (const k of ['firstFrame', 'keyFrame', 'wanEndFrame', 'h3EndFrame']) image(s[k])
      for (const take of [s, s.alternative, s.lastApproved, s.nativeTrial]) {
        if (!take) continue
        row(take)
        if (take.capture !== undefined) check(validSourceData(take.capture))
        for (const frames of [
          take.takeFrames,
          (take.renderRun as { frames?: unknown })?.frames,
          (take.pendingRun as { frames?: unknown })?.frames,
        ]) {
          if (frames === undefined) continue
          row(frames)
          for (const [k, v] of Object.entries(frames))
            check(
              (k === 'first' || k === 'end') &&
                (v === undefined ||
                  (v instanceof Blob &&
                    v.size <= 18 * 1024 ** 2 &&
                    /^image\/(?:png|jpe?g|webp)$/i.test(v.type))),
            )
        }
      }
      for (const k of ['video', 'synced']) check(s[k] === undefined || s[k] instanceof Blob)
    }
  }
}
// Check the persisted shape before opening the project or committing anything to IndexedDB.
export function validateProject(data: unknown): asserts data is ArchiveProject {
  row(data)
  scripts(data)
  strings(data, ['id', 'prompt', 'audience', 'ratio', 'memory', 'portrait'])
  size(data.updated, Number.MAX_SAFE_INTEGER)
  row(data.agents)
  strings(data.agents, ['writer', 'analyst', 'director'])
  row(data.style)
  strings(data.style, ['name', 'prompt'])
  image(data.style.image)
  check(
    Array.isArray(data.assets) &&
      Array.isArray(data.versions) &&
      Array.isArray(data.messages) &&
      Array.isArray(data.references),
  )
  for (const a of data.assets) {
    strings(a, ['id', 'name', 'kind', 'description'])
    check(Array.isArray(a.episodes))
    image(a.image)
  }
  for (const v of data.versions) scripts(v)
  for (const m of data.messages) strings(m, ['role', 'text'])
  for (const r of data.references) strings(r, ['name', 'type', 'data'])
  if (data.characterVoices !== undefined) {
    row(data.characterVoices)
    for (const v of Object.values(data.characterVoices)) {
      row(v)
      if (v.kind === 'reference') check(v.audio instanceof Blob)
    }
  }
}
