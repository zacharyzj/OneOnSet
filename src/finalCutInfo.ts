import { cutSources } from './cutSources.ts'
import { check, row } from './archiveValidation.ts'
import { sha256 } from './archiveFormat.ts'
export const maxCutBytes = 768 * 1024 ** 2
export const validSource = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
export type FinalCutInfo = {
  digest: string
  sourceId: string
  title: string
  shots: number
  assets: number
  seconds: number
  width: number
  height: number
  frameRate: number
  images: number
  videos: number
  audio: number
  sources?: number
  tailImages?: number
  tailBytes?: number
  music: boolean
  inventory: {
    clips: {
      name: string
      sources: string
      seconds: number
      raw: number
      cut: number
      frame: number
      sound: number
    }[]
    designs: { name: string; bytes: number }[]
    music: number
  }
  bytes: number
  fileBytes: number
}
export type LocalCut = FinalCutInfo & { key: string; name: string; modified: number }
const invalid = '请选择完整的 .muxucut 成片工程。'
const mismatch = '这份定稿不属于所选项目，请切换到对应项目。'
const prefix = new TextDecoder()
function positive(n: unknown, max: number) {
  check(typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= max, invalid)
  return n
}

function label(value: unknown) {
  return typeof value === 'string' ? value.trim().slice(0, 90) : ''
}
function sources(value: unknown) {
  if (!Array.isArray(value) || value.length > 240 || !value.every((n) => Number.isSafeInteger(n) && n > 0))
    return ''
  if (value.length > 2 && value.every((n, i) => n === value[0] + i)) return value[0] + '–' + value.at(-1)
  return value.slice(0, 8).join('、') + (value.length > 8 ? '…' : '')
}

// Only the small header is needed to identify a cut and calculate the preview.
// Do not let a project, script or file supply any filesystem paths.
export async function inspectFinalCut(file: Blob, sourceId: string): Promise<FinalCutInfo> {
  check(validSource(sourceId), mismatch)
  check(file.size > 12 && file.size <= maxCutBytes, '成片工程需要在 768 MiB 以内。')
  const head = await file.slice(0, 12).arrayBuffer()
  const version = prefix.decode(head.slice(0, 8))
  check(version === 'MUXUCUT1' || version === 'MUXUCUT2', invalid)
  const len = positive(new DataView(head).getUint32(8, true), 2 * 1024 ** 2)
  check(12 + len < file.size, invalid)
  const header = file.slice(12, 12 + len)
  let meta: unknown
  try {
    meta = JSON.parse(await header.text())
  } catch {
    throw Error(invalid)
  }
  row(meta)
  check(meta.sourceId === sourceId, mismatch)
  check(typeof meta.title === 'string' && meta.title.trim().length > 0 && meta.title.length <= 512, invalid)
  check(
    Array.isArray(meta.shots) &&
      meta.shots.length > 0 &&
      meta.shots.length <= 240 &&
      Array.isArray(meta.assets) &&
      meta.assets.length <= 500,
    invalid,
  )
  const part = (v: unknown, image = false) => {
    const n = positive(v, (image ? 12 : 128) * 1024 ** 2)
    check(n >= 12, invalid)
    return n
  }
  let images = 0,
    videos = 0,
    audio = 0,
    seconds = 0
  const inventory: FinalCutInfo['inventory'] = { clips: [], designs: [], music: 0 }
  for (const a of meta.assets) {
    row(a)
    if (a.image === undefined) check(!meta.completeAssets, invalid)
    const bytes = a.image === undefined ? 0 : part(a.image, true)
    images += bytes
    inventory.designs.push({
      name: [label(a.name), label(a.variant)].filter(Boolean).join(' · ') || '未命名资产',
      bytes,
    })
  }
  for (const s of meta.shots) {
    row(s)
    check(
      typeof s.duration === 'number' &&
        Number.isFinite(s.duration) &&
        s.duration >= 0.1 &&
        s.duration <= 3600,
      invalid,
    )
    const clip = {
      name: label(s.title) || label(s.scene) || '未命名分镜',
      sources: sources(s.sourceShots),
      seconds: s.duration,
      raw: part(s.raw),
      cut: part(s.cut),
      frame: part(s.frame, true),
      sound: part(s.fx) + (s.speech === undefined ? 0 : part(s.speech)),
    }
    inventory.clips.push(clip)
    seconds += clip.seconds
    images += clip.frame
    videos += clip.raw + clip.cut
    audio += clip.sound
  }
  if (meta.music !== undefined) inventory.music = part(meta.music)
  audio += inventory.music
  const { captures, tails } = cutSources(meta, version === 'MUXUCUT2')
  check(images <= 96 * 1024 ** 2, invalid)
  const tailBytes = tails.reduce((n, t) => n + t.size, 0)
  images += tailBytes
  const bytes = images + videos + audio
  check(bytes + 12 + len === file.size, invalid)
  return {
    sourceId,
    ...(captures.length
      ? { sources: captures.filter(Boolean).length, tailImages: tails.length, tailBytes }
      : {}),
    digest: await sha256(header),
    title: meta.title.trim(),
    shots: meta.shots.length,
    assets: meta.assets.length,
    seconds,
    width: positive(meta.width, 4096),
    height: positive(meta.height, 4096),
    frameRate: positive(meta.fps, 120),
    images,
    videos,
    audio,
    music: meta.music !== undefined,
    inventory,
    bytes,
    fileBytes: file.size,
  }
}
