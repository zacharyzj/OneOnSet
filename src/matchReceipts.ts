import { sha256 } from './archiveFormat.ts'
import { h3Model } from './media.ts'
import { inputIdentity, workflowIdentity } from './renderIdentity.ts'
import {
  frameBlob,
  graphInput,
  graphSpecs,
  intIn,
  isDigest,
  record,
  validSourceData,
  type TakeSource,
} from './takeSource.ts'
import type { Shot } from './types.ts'

type Media = Pick<
  Shot,
  'video' | 'processed' | 'sourceShots' | 'capture' | 'renderRun' | 'takeFrames' | 'pendingRun'
> & { firstFrame?: string | Blob }
export type ReceiptFile = { path: string; data: Blob }
export type SourceMatch = { capture: TakeSource; first: Blob; end?: Blob }
const oneMB = 1024 ** 2
const isName = (n: unknown): n is string => typeof n === 'string' && /^[\p{L}\p{N}_-]{1,100}$/u.test(n)
const isLink = (v: unknown, id: string) => Array.isArray(v) && v[0] === id && v[1] === 0
// Fixed, local producer format. Do not interpret filenames in JSON or execute
// workflow nodes. Only accept recognized inputs and an unambiguous hash match.
async function receipt(data: unknown) {
  const r = record(data),
    nested = r.recipe !== undefined,
    recipe = nested ? record(r.recipe) : r,
    g = recipe.workflow
  const inputs = record(recipe.inputs),
    frame = inputs.frame
  const model = graphInput(g, '6', 'UNETLoader')
  const lora = graphInput(g, '121', 'LoraLoaderModelOnly')
  const h3 = graphInput(g, '104', 'MiniMaxH3ImageToVideo')
  const seed = graphInput(g, '15', 'RandomNoise').noise_seed
  const scale = graphInput(g, '119', 'ImageScale')
  if (
    r.state !== 'done' ||
    !isName(r.name) ||
    !isDigest(recipe.outputHash) ||
    !isDigest(frame) ||
    !intIn(seed, 0) ||
    model.unet_name !== 'minimax_h3_fl2va_pruned_int8_convrot.safetensors' ||
    lora.lora_name !== 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors' ||
    !isLink(h3.first_frame, '119') ||
    !isLink(scale.image, '114') ||
    !graphInput(g, '114', 'LoadImage').image
  )
    return
  if (nested) {
    if (
      recipe.model !== h3Model.id ||
      (recipe.h3Native !== undefined && recipe.h3Native !== true) ||
      (recipe.h3Native === true
        ? inputs.speech !== undefined ||
          !isLink(graphInput(g, '91', 'CreateVideo').audio, '303') ||
          !isLink(graphInput(g, '303', 'TrimAudioDuration').audio, '302') ||
          !isLink(graphInput(g, '302', 'VAEDecodeAudio').samples, '14')
        : graphInput(g, '91', 'CreateVideo').audio !== undefined) ||
      recipe.seed !== seed ||
      r.seed !== seed ||
      !isDigest(recipe.fingerprint) ||
      r.fingerprint !== recipe.fingerprint ||
      !isDigest(recipe.workflowHash) ||
      record(r.inputs).frame !== frame ||
      record(r.inputs).endFrame !== inputs.endFrame ||
      record(r.inputs).speech !== inputs.speech ||
      (inputs.speech !== undefined && !isDigest(inputs.speech)) ||
      (await sha256(new Blob([inputIdentity(recipe)]))) !== recipe.fingerprint ||
      (await sha256(new Blob([workflowIdentity(record(g))]))) !== recipe.workflowHash
    )
      return
  } else {
    if (graphInput(g, '114', 'LoadImage').image !== 'frame_' + frame + '.png') return
    // Earlier stand-alone scripts used the run fingerprint in their save prefix.
    const prefix = graphInput(g, '90', 'SaveVideo').filename_prefix
    if (
      r.fingerprint !== undefined &&
      (!isDigest(r.fingerprint) || (typeof prefix === 'string' && !prefix.endsWith(r.fingerprint)))
    )
      return
  }
  const specs = graphSpecs(g, true)
  if (
    !specs.width ||
    !specs.height ||
    !specs.frames ||
    specs.fps !== 24 ||
    specs.steps !== 8 ||
    graphInput(g, '123', 'ImageFromBatch').batch_index !== 0
  )
    return
  const resolution = nested ? recipe.resolution : Math.min(specs.width, specs.height) + 'p'
  if (typeof resolution !== 'string') return
  let endFrameHash: string | undefined
  if (h3.last_frame !== undefined) {
    if (!isLink(h3.last_frame, '129')) return
    if (nested) {
      const scale = graphInput(g, '129', 'ImageScale')
      if (
        !isDigest(inputs.endFrame) ||
        !isLink(scale.image, '128') ||
        !graphInput(g, '128', 'LoadImage').image
      )
        return
      endFrameHash = inputs.endFrame
    } else {
      const last = graphInput(g, '129', 'LoadImage').image
      if (typeof last !== 'string') return
      endFrameHash = /^last_([a-f0-9]{64})\.png$/.exec(last)?.[1]
      if (!endFrameHash) return
    }
  } else if (inputs.endFrame !== undefined) return
  const capture: TakeSource = {
    v: 1,
    model: h3Model.id,
    engine: 'comfyui',
    seed,
    ...specs,
    resolution,
    end: !!endFrameHash,
    frameHash: frame,
    endFrameHash,
    outputHash: recipe.outputHash,
    audio: nested ? !!inputs.speech : undefined,
    ...(nested && recipe.h3Native ? { nativeVoice: true } : {}),
    workflowHash: isDigest(recipe.workflowHash) ? recipe.workflowHash : undefined,
  }
  return validSourceData(capture) ? { name: r.name, capture } : undefined
}

async function editSource(
  shot: Media,
  source: TakeSource,
  name: string,
  edl: unknown,
  side: unknown,
  start: number,
) {
  const cut = shot.processed,
    e = record(edl),
    stamp = record(side),
    info = record(stamp.info)
  if (
    !cut ||
    cut.operationsKnown !== false ||
    !intIn(e.first, 0) ||
    !intIn(e.count, 1) ||
    !isName(e.key) ||
    e.src !== name ||
    stamp.source !== source.outputHash ||
    stamp.width !== cut.width ||
    !intIn(e.board, 1) ||
    (shot.sourceShots?.length && !shot.sourceShots.includes(e.board)) ||
    e.start !== start ||
    !source.frames ||
    e.first + e.count > source.frames ||
    cut.fps !== source.fps ||
    Math.abs(cut.seconds * cut.fps - e.count) > 0.02 ||
    !['first', 'count', 'start', 'key', 'src', 'board'].every((k) => info[k] === e[k])
  )
    return
  const cutHash = await sha256(cut.video)
  if (cut.cutHash && cut.cutHash !== cutHash) return
  const sr = stamp.superres
  return {
    first: e.first,
    count: e.count,
    cutHash,
    superres: typeof sr === 'number' && sr > 0 && sr <= 1 && isDigest(stamp.srmodel) ? true : undefined,
  }
}

export function acceptsReceipt(path: string) {
  return /^(?:editlist\.json|clips\/[\p{L}\p{N}_-]{1,100}\.receipt\.json|shots\/[\p{L}\p{N}_-]{1,100}\.json|frames\/[^/\\]{1,150}\.png)$/u.test(
    path,
  )
}
export async function matchReceipts(
  shots: Media[],
  files: ReceiptFile[],
  signal: AbortSignal,
  progress?: (n: number) => void,
) {
  const byHash = new Map<string, NonNullable<Awaited<ReturnType<typeof receipt>>> | null>()
  const frames = new Map<string, Blob>()
  const stamps = new Map<string, unknown>()
  const seen = new Set<string>()
  let edits: unknown[] = [],
    jsonBytes = 0,
    images = 0
  for (const { path, data } of files) {
    signal.throwIfAborted()
    if (!acceptsReceipt(path)) continue
    if (seen.has(path) || seen.size >= 1600) throw Error('请选择单集的回执目录。')
    seen.add(path)
    if (path.startsWith('frames/')) {
      if (data.size > 12 * oneMB || data.size < 12) continue
      images += data.size
      if (images > 256 * oneMB) throw Error('参考图过多，请仅选择本集目录。')
      const buffer = await data.arrayBuffer()
      if (![137, 80, 78, 71, 13, 10, 26, 10].every((x, i) => new Uint8Array(buffer)[i] === x)) continue
      // Detach the image from the selected external file before persisting it.
      const png = new Blob([buffer], { type: 'image/png' })
      frames.set(await sha256(png), png)
      continue
    }
    if (data.size > oneMB) continue
    jsonBytes += data.size
    if (jsonBytes > 24 * oneMB) throw Error('回执过多，请仅选择本集目录。')
    let item: unknown
    try {
      item = JSON.parse(await data.text())
    } catch {
      continue
    }
    if (path === 'editlist.json') {
      if (Array.isArray(item) && item.length === shots.length) edits = item
      continue
    }
    if (path.startsWith('shots/')) {
      stamps.set(path.slice(6, -5), item)
      continue
    }
    const match = await receipt(item)
    if (!match) continue
    const hash = match.capture.outputHash!
    byHash.set(hash, byHash.has(hash) ? null : match)
  }
  const results = new Map<number, SourceMatch>()
  let start = 0
  for (const [i, shot] of shots.entries()) {
    signal.throwIfAborted()
    progress?.(i + 1)
    const at = start
    const cut = shot.processed
    start += cut ? Math.round(cut.seconds * cut.fps) : NaN
    if (
      !byHash.size ||
      shot.renderRun ||
      shot.capture ||
      shot.pendingRun ||
      !shot.video ||
      shot.video.size > 128 * oneMB
    )
      continue
    const match = byHash.get(await sha256(shot.video))
    if (!match) continue
    const first = shot.firstFrame instanceof Blob ? shot.firstFrame : frameBlob(shot.firstFrame)
    if (!first || match.capture.frameHash !== (await sha256(first))) continue
    const end = match.capture.endFrameHash ? frames.get(match.capture.endFrameHash) : undefined
    if (match.capture.end && !end) continue
    const edit = await editSource(
      shot,
      match.capture,
      match.name,
      edits[i],
      stamps.get(String(record(edits[i]).key)),
      at,
    )
    results.set(i, { capture: { ...match.capture, edit }, first, end })
  }
  signal.throwIfAborted()
  return results
}
