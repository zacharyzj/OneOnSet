import { blockBytes, objectHash, objectLimit, versionName } from './archiveProtocol.ts'
import { attachmentPath, check, cleanKey, row, size, validateProject } from './archiveValidation.ts'
import type { ArchiveProject } from './store.ts'

export type ArchiveTarget = {
  label: string
  cloud: boolean
  list: (signal: AbortSignal) => Promise<string[]>
  read: (key: string, signal: AbortSignal) => Promise<Blob>
  write: (key: string, data: Blob, signal: AbortSignal) => Promise<void>
}
export type ArchiveProgress = {
  stage: string
  total: number
  done: number
  uploaded: number
  reused: number
}
export type Progress = (info: ArchiveProgress) => void
export type Attachment = { path: string; data: Blob }
type Parts = { size: number; hashes: string[] }
type Media = Parts & { kind: 'blob' | 'file' | 'text'; mime: string; name?: string; modified?: number }
export type Extra = Parts & { path: string }
type ArchiveIndex = { project: unknown; media: Media[]; extras: Extra[] }
export type Receipt = {
  format: 'OneOnSet/v1'
  title: string
  note: string
  created: number
  updated: number
  episodes: number
  shots: number
  bytes: number
  attachments: number
  index: Parts
}
export type VersionEntry = { key: string; info: Receipt }
const indexLimit = 48 * 1024 ** 2
const projectLimit = 32 * 1024 ** 3
const archiveLimit = 1024 ** 4
const fileCountLimit = 50000
const blockKey = (hash: string) => 'b-' + hash + '.bin'
const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' })
const ordered = (keys: string[]) =>
  keys
    .filter((k) => versionName.test(k))
    .sort()
    .reverse()
export const versionKeys = async (target: ArchiveTarget, signal: AbortSignal) =>
  ordered(await target.list(signal))

export async function sha256(blob: Blob) {
  return digest(await blob.arrayBuffer())
}
async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}
async function checked(target: ArchiveTarget, key: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const limit = objectLimit(key)
  const value = await target.read(key, signal)
  const reason = '归档校验失败，可能尚未同步完成或文件已损坏。'
  check(value.size && value.size <= limit, reason)
  const bytes = await value.arrayBuffer()
  check((await digest(bytes)) === objectHash(key), reason)
  signal.throwIfAborted()
  // A directory File can change underneath us or disappear after a sync. Keep exactly what we verified.
  return typeof File !== 'undefined' && value instanceof File ? new Blob([bytes]) : value
}
async function parse(blob: Blob): Promise<unknown> {
  try {
    return JSON.parse(await blob.text())
  } catch {
    throw Error('归档清单损坏。')
  }
}
function parts(v: unknown, limit: number): asserts v is Parts & Record<string, unknown> {
  row(v)
  size(v.size, limit)
  check(
    Array.isArray(v.hashes) &&
      v.hashes.length === Math.ceil(v.size / blockBytes) &&
      v.hashes.every((h) => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h)),
  )
}

export async function receipt(
  target: ArchiveTarget,
  key: string,
  signal: AbortSignal,
): Promise<VersionEntry> {
  const match = versionName.exec(key)
  check(match)
  const v = await parse(await checked(target, key, signal))
  row(v)
  check(
    v.format === 'OneOnSet/v1' &&
      typeof v.title === 'string' &&
      v.title.length <= 512 &&
      typeof v.note === 'string' &&
      v.note.length <= 100 &&
      v.created === Number(match[1]),
  )
  size(v.bytes, archiveLimit)
  size(v.updated, Number.MAX_SAFE_INTEGER)
  size(v.episodes, 10000)
  size(v.shots, 1000000)
  size(v.attachments, fileCountLimit)
  parts(v.index, indexLimit)
  check(v.index.size > 0)
  return { key, info: v as Receipt }
}
async function* chunks(target: ArchiveTarget, ref: Parts, signal: AbortSignal) {
  let left = ref.size
  for (const hash of ref.hashes) {
    const part = await checked(target, blockKey(hash), signal)
    check(part.size === Math.min(left, blockBytes))
    left -= part.size
    yield part
  }
  check(left === 0)
}
async function readParts(
  target: ArchiveTarget,
  ref: Parts,
  signal: AbortSignal,
  type = '',
  advance?: (n: number) => void,
) {
  const blobs: Blob[] = []
  for await (const part of chunks(target, ref, signal)) {
    blobs.push(part)
    advance?.(part.size)
  }
  return new Blob(blobs, { type })
}

async function readIndex(target: ArchiveTarget, info: Receipt, signal: AbortSignal) {
  const index = await parse(await readParts(target, info.index, signal))
  row(index)
  check(
    Array.isArray(index.media) &&
      index.media.length <= fileCountLimit &&
      Array.isArray(index.extras) &&
      index.extras.length === info.attachments,
  )
  let total = 0
  for (const m of index.media) {
    parts(m, projectLimit)
    row(m)
    check(
      typeof m.mime === 'string' &&
        m.mime.length <= 256 &&
        typeof m.kind === 'string' &&
        ['blob', 'file', 'text'].includes(m.kind),
    )
    if (m.kind === 'file') check(typeof m.name === 'string' && Number.isFinite(m.modified))
    if (m.kind === 'text') check(m.size <= 256 * 1024 * 1024)
    total += m.size
  }
  check(total <= projectLimit)
  const seen = new Set<string>()
  for (const f of index.extras) {
    parts(f, archiveLimit)
    row(f)
    check(typeof f.path === 'string')
    const name = attachmentPath(f.path).toLowerCase()
    check(!seen.has(name))
    seen.add(name)
    total += f.size
  }
  check(total === info.bytes)
  return index as ArchiveIndex
}

function prepare(project: ArchiveProject, extras: Attachment[]) {
  validateProject(project)
  const payloads: { data: Blob; kind: Media['kind'] }[] = []
  const refs = new Map<Blob | string, number>()
  let total = 0
  function pack(value: unknown, depth: number): unknown {
    check(depth <= 96)
    const isBlob = value instanceof Blob
    if (isBlob || (typeof value === 'string' && (value.startsWith('data:') || value.length > 16384))) {
      let index = refs.get(value)
      if (index === undefined) {
        index = payloads.length
        const data = isBlob ? value : new Blob([value])
        const kind = !isBlob ? 'text' : typeof File !== 'undefined' && value instanceof File ? 'file' : 'blob'
        if (kind === 'text') check(data.size <= 256 * 1024 * 1024)
        payloads.push({ data, kind })
        refs.set(value, index)
        total += data.size
      }
      return { $archivePart: index }
    }
    if (Array.isArray(value)) return value.map((v) => pack(v, depth + 1))
    if (value && typeof value === 'object') {
      row(value)
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value)) {
        cleanKey(k)
        if (
          /^(?:apiKey|accessToken|refreshToken|clientSecret|secretAccessKey|password|authorization|cookie|pendingRun|videoReceipt|workflowLedger)$/i.test(
            k,
          )
        )
          continue
        if (v !== undefined) out[k] = pack(v, depth + 1)
      }
      return out
    }
    if (typeof value === 'number') check(Number.isFinite(value))
    return value
  }
  const tree = pack(project, 0)
  check(total <= projectLimit && payloads.length <= fileCountLimit, '项目过大，请先按集拆分。')
  const paths = new Set<string>()
  for (const f of extras) {
    const path = attachmentPath(f.path).toLowerCase()
    check(!paths.has(path), '附件路径重复，请移除重名文件。')
    paths.add(path)
    total += f.data.size
  }
  check(total <= archiveLimit && extras.length <= fileCountLimit, '附件过多，请分批归档。')
  return { total, tree, payloads }
}

export function archiveMediaSize(project: ArchiveProject) {
  return prepare(project, []).total
}

export async function archiveProject(
  target: ArchiveTarget,
  project: ArchiveProject,
  extras: Attachment[],
  note: string,
  signal: AbortSignal,
  report: Progress,
) {
  signal.throwIfAborted()
  const { tree, payloads, total } = prepare(project, extras)
  const progress: ArchiveProgress = { total, done: 0, uploaded: 0, reused: 0, stage: '读取版本' }
  report({ ...progress })
  const existing = new Set(await target.list(signal))
  const verified = new Set<string>()
  async function store(data: Blob, stage: string, count = true): Promise<Parts> {
    const hashes: string[] = []
    for (let start = 0; start < data.size; start += blockBytes) {
      signal.throwIfAborted()
      const part = data.slice(start, start + blockBytes)
      const hash = await sha256(part)
      const name = blockKey(hash)
      hashes.push(hash)
      progress.stage = stage
      if (!existing.has(name)) {
        report({ ...progress })
        await target.write(name, part, signal)
        progress.uploaded += part.size
        existing.add(name)
      } else progress.reused += part.size
      if (!verified.has(name)) {
        report({ ...progress, stage: '读回校验' })
        await checked(target, name, signal)
        verified.add(name)
      }
      if (count) progress.done += part.size
      report({ ...progress })
    }
    return { size: data.size, hashes }
  }
  const index: ArchiveIndex = { project: tree, media: [], extras: [] }
  for (const { kind, data } of payloads) {
    const ref = await store(data, '归档项目素材')
    const file = data as File
    index.media.push({
      ...ref,
      kind,
      mime: data.type,
      ...(kind === 'file' ? { name: file.name, modified: file.lastModified } : {}),
    })
  }
  for (const f of extras) {
    signal.throwIfAborted()
    index.extras.push({ path: f.path, ...(await store(f.data, '归档附件')) })
  }
  const raw = json(index)
  check(raw.size <= indexLimit, '归档索引超过 48 MiB，请减少项目或附件数量。')
  const ref = await store(raw, '保存项目索引', false)
  const info: Receipt = {
    format: 'OneOnSet/v1',
    title: project.title.slice(0, 512),
    note: note.trim().slice(0, 100),
    created: Date.now(),
    updated: project.updated,
    episodes: project.episodes.length,
    shots: project.episodes.reduce((n, e) => n + e.shots.length, 0),
    attachments: extras.length,
    bytes: total,
    index: ref,
  }
  const head = json(info)
  const key = 'v-' + info.created + '-' + (await sha256(head)) + '.json'
  signal.throwIfAborted()
  // A small, immutable commit record is the only discoverable version. No incomplete upload is restorable.
  await target.write(key, head, signal)
  const entry = await receipt(target, key, signal)
  return { ...entry, uploaded: progress.uploaded + head.size, reused: progress.reused }
}

function unpack(value: unknown, media: (string | Blob)[], depth = 0): unknown {
  check(depth <= 96)
  if (Array.isArray(value)) return value.map((v) => unpack(v, media, depth + 1))
  if (value && typeof value === 'object') {
    row(value)
    if (Object.hasOwn(value, '$archivePart')) {
      check(Object.keys(value).length === 1)
      size(value.$archivePart, media.length - 1)
      return media[value.$archivePart]
    }
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value)) {
      cleanKey(key)
      if (
        !['revision', 'workflowLedger', 'pendingRun', 'videoReceipt'].includes(key) ||
        (depth > 0 && key === 'revision')
      )
        out[key] = unpack(v, media, depth + 1)
    }
    return out
  }
  return value
}

export async function restoreVersion(
  target: ArchiveTarget,
  key: string,
  signal: AbortSignal,
  report: Progress,
  checkExtras = false,
) {
  const { info } = await receipt(target, key, signal)
  const { project, media, extras } = await readIndex(target, info, signal)
  const progress: ArchiveProgress = {
    stage: '下载并校验',
    total: checkExtras ? info.bytes : media.reduce((s, f) => s + f.size, 0),
    done: 0,
    reused: 0,
    uploaded: 0,
  }
  report({ ...progress })
  const values: (string | Blob)[] = []
  for (const m of media) {
    const data = await readParts(target, m, signal, m.mime, (n) => {
      progress.done += n
      report({ ...progress })
    })
    values.push(
      m.kind === 'text'
        ? await data.text()
        : m.kind === 'file'
          ? new File([data], m.name!, { type: m.mime, lastModified: m.modified })
          : data,
    )
  }
  const value = unpack(project, values)
  validateProject(value)
  check(
    value.title.slice(0, 512) === info.title &&
      value.updated === info.updated &&
      value.episodes.length === info.episodes &&
      value.episodes.reduce((n, e) => n + e.shots.length, 0) === info.shots,
  )
  if (checkExtras)
    for (const file of extras)
      for await (const part of chunks(target, file, signal)) {
        progress.done += part.size
        report({ ...progress, stage: '校验附件' })
      }
  signal.throwIfAborted()
  return value
}

export async function attachments(target: ArchiveTarget, key: string, signal: AbortSignal) {
  const { info } = await receipt(target, key, signal)
  return (await readIndex(target, info, signal)).extras
}
export async function downloadFile(target: ArchiveTarget, file: Extra, signal: AbortSignal) {
  attachmentPath(file.path)
  return readParts(target, file, signal)
}

export async function saveAttachments(
  target: ArchiveTarget,
  extras: Extra[],
  dir: FileSystemDirectoryHandle,
  signal: AbortSignal,
  report: Progress,
) {
  signal.throwIfAborted()
  const name = 'OneOnSet-' + crypto.randomUUID()
  const base = await dir.getDirectoryHandle(name, { create: true })
  const p: ArchiveProgress = {
    stage: '导出附件',
    done: 0,
    total: extras.reduce((s, f) => s + f.size, 0),
    uploaded: 0,
    reused: 0,
  }
  for (const f of extras) {
    signal.throwIfAborted()
    const path = attachmentPath(f.path).split('/')
    const leaf = path.pop()!
    let parent = base
    for (const part of path) parent = await parent.getDirectoryHandle(part, { create: true })
    const entry = await parent.getFileHandle(leaf, { create: true })
    check(!(await entry.getFile()).size, '输出目录中已存在同名文件。')
    const dest = await entry.createWritable()
    try {
      for await (const chunk of chunks(target, f, signal)) {
        await dest.write(chunk)
        p.done += chunk.size
        report({ ...p })
      }
      signal.throwIfAborted()
      await dest.close()
    } catch (e) {
      await dest.abort().catch(() => {})
      throw e
    }
  }
  return name
}
