import { readCutForArchive } from './cutImport.ts'
import { cutSources } from './cutSources.ts'
import { maxCutBytes } from './finalCutInfo.ts'
import { matchReceipts, type ReceiptFile } from './matchReceipts.ts'
import { record } from './takeSource.ts'

// Import validation ignores unfamiliar keys. Do not promote those keys (e.g.
// local jobs, arbitrary URLs, foreign credentials or a forged capture) to V2.
function fields(input: unknown, names: string) {
  const data = record(input)
  const kept: Record<string, unknown> = {}
  for (const key of names.split(' ')) {
    const v = data[key]
    if (
      typeof v === 'string' ||
      typeof v === 'number' ||
      typeof v === 'boolean' ||
      (Array.isArray(v) && v.every((x) => typeof x === 'number' || typeof x === 'string'))
    )
      kept[key] = v
  }
  return kept
}

function portableHeader(input: unknown) {
  const data = record(input)
  const meta = fields(
    data,
    'title episode body outline audience style ratio fps width height sourceId completeAssets music musicHash musicPrompt audioSHA256 bakedCaptions captionLines endingSource samples',
  )
  if (data.subtitles) {
    const options = fields(data.subtitles, 'enabled')
    if (record(data.subtitles).shots !== undefined) options.shots = {}
    meta.subtitles = options
  }
  meta.assets = (data.assets as unknown[]).map((asset) =>
    fields(asset, 'kind variant name description episodes image hash sourceHash'),
  )
  const clips = (data.shots as Record<string, unknown>[]).map((shot) => {
    const clip = fields(
      shot,
      'scene camera description characters expectation seconds dialogue sourceShots prompt duration beatCue transition voiceDirection intonation ' +
        'frame frameHash raw rawHash cut cutHash fx fxHash speech speechHash voice speaker line ' +
        'frames sourceFrames sourceIn sourceTake startFrame title rawSource sourceHashes',
    )
    clip.cues = (shot.cues as unknown[]).map((cue) => fields(cue, 'start end text kind'))
    return clip
  })
  meta.shots = clips
  return { meta, clips }
}

// Create a new, independently importable cut. Preserve the original media
// bytes and source project link, assign a fresh cut ID to protect local edits.
export async function enrichCut(file: Blob, files: ReceiptFile[], signal: AbortSignal) {
  const head = await file.slice(0, 12).arrayBuffer()
  if (head.byteLength !== 12 || new TextDecoder().decode(head.slice(0, 8)) !== 'MUXUCUT1')
    throw Error('请先选择旧版 MUXUCUT1 定稿。')
  const defaults = { agents: { writer: 'codex', director: 'codex', analyst: 'codex' } } as const
  const p = await readCutForArchive(file, defaults, signal)
  const offset = 12 + new DataView(head).getUint32(8, true)
  const { meta, clips } = portableHeader(JSON.parse(await file.slice(12, offset).text()))
  const matches = await matchReceipts(p.episodes[0].shots, files, signal)
  if (!matches.size) throw Error('没有同时匹配底片、首帧和所需尾帧的生成回执，未创建新包。')
  const tails = new Map<string, Blob>()
  let edits = 0
  for (const [i, { capture, end }] of matches) {
    const clip = clips[i]
    clip.rawHash = capture.outputHash
    clip.frameHash = capture.frameHash
    clip.capture = capture
    if (end) tails.set(capture.endFrameHash!, end)
    if (capture.edit) {
      clip.cutHash = capture.edit.cutHash
      edits++
    }
  }
  meta.cutId = crypto.randomUUID()
  meta.tailFrames = [...tails].map(([hash, blob]) => ({ hash, size: blob.size }))
  cutSources(meta, true)
  const json = new TextEncoder().encode(JSON.stringify(meta))
  const prefix = new TextEncoder().encode('MUXUCUT2    ')
  new DataView(prefix.buffer).setUint32(8, json.length, true)
  const result = new Blob([prefix, json, file.slice(offset), ...tails.values()])
  if (json.length > 2 * 1024 ** 2 || result.size > maxCutBytes)
    throw Error('补录后超过定稿容量，请使用工作区归档。')
  signal.throwIfAborted()
  return { file: result, shots: clips.length, matched: matches.size, tails: tails.size, edits }
}
