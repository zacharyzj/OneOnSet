import { comfyVideoModels, h3Model, wan14Model } from './media.ts'
import type { ComfyVideoModel, Shot } from './types.ts'

// A portable description of the selected negative. Do not serialize a job,
// workflow, machine path, token or provider configuration into a final cut.
export type TakeSource = {
  v: 1
  model: ComfyVideoModel
  seed?: number
  engine?: 'comfyui' | 'sdcpp'
  engineVersion?: string
  resolution?: string
  steps?: number
  sampler?: string
  width?: number
  height?: number
  fps?: number
  frames?: number
  audio?: boolean
  nativeVoice?: boolean
  continued?: boolean
  end?: boolean
  lightx2v?: boolean
  frameHash?: string
  endFrameHash?: string
  outputHash?: string
  workflowHash?: string
  previousHash?: string
  edit?: { first: number; count: number; cutHash: string; superres?: boolean }
}
export type TakeFrames = { first?: Blob; end?: Blob }
export const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
export const intIn = (n: unknown, min: number, max = Number.MAX_SAFE_INTEGER): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max

export function validSourceData(value: unknown): value is TakeSource {
  const s = record(value)
  const model = comfyVideoModels.find((m) => m.id === s.model)
  if (
    s.v !== 1 ||
    !model ||
    Object.keys(s).some(
      (k) =>
        ![
          'v',
          'model',
          'seed',
          'engine',
          'engineVersion',
          'previousHash',
          'resolution',
          'steps',
          'sampler',
          'width',
          'height',
          'fps',
          'frames',
          'audio',
          'nativeVoice',
          'continued',
          'end',
          'lightx2v',
          'frameHash',
          'endFrameHash',
          'outputHash',
          'workflowHash',
          'edit',
        ].includes(k),
    )
  )
    return false
  if (s.seed !== undefined && !intIn(s.seed, 0)) return false
  if (s.engine !== undefined && s.engine !== 'comfyui' && s.engine !== 'sdcpp') return false
  if (
    s.engineVersion !== undefined &&
    (typeof s.engineVersion !== 'string' || !/^[a-zA-Z0-9._+-]{1,64}$/.test(s.engineVersion))
  )
    return false
  if (
    s.resolution !== undefined &&
    (typeof s.resolution !== 'string' || !model.resolutions.includes(s.resolution))
  )
    return false
  if (s.sampler !== undefined && (typeof s.sampler !== 'string' || !/^[a-zA-Z0-9_+-]{1,40}$/.test(s.sampler)))
    return false
  for (const key of ['width', 'height', 'steps', 'frames', 'fps']) {
    const max = key === 'fps' ? 240 : key === 'frames' ? 864000 : key === 'steps' ? 1000 : 16384
    if (s[key] !== undefined && !intIn(s[key], 1, max)) return false
  }
  for (const k of ['outputHash', 'frameHash', 'endFrameHash', 'workflowHash', 'previousHash'])
    if (s[k] !== undefined && !isDigest(s[k])) return false
  for (const k of ['audio', 'nativeVoice', 'continued', 'end', 'lightx2v'])
    if (s[k] !== undefined && typeof s[k] !== 'boolean') return false
  if (
    (s.nativeVoice && (model.id !== h3Model.id || s.audio)) ||
    (s.endFrameHash && !s.end) ||
    (s.end && model.id !== h3Model.id && model.id !== wan14Model.id) ||
    (s.lightx2v !== undefined && model.id !== wan14Model.id)
  )
    return false
  if (s.edit !== undefined) {
    const e = record(s.edit)
    if (
      Object.keys(e).some((k) => !['first', 'count', 'cutHash', 'superres'].includes(k)) ||
      !isDigest(e.cutHash) ||
      !intIn(e.first, 0, 864000) ||
      !intIn(e.count, 1, 864000) ||
      (typeof s.frames === 'number' && e.first + e.count > s.frames) ||
      (e.superres !== undefined && typeof e.superres !== 'boolean')
    )
      return false
  }
  return true
}

export function graphInput(graph: unknown, key: string, type: string) {
  const n = record(record(graph)[key])
  return n.class_type === type ? record(n.inputs) : {}
}
export function graphSpecs(graph: unknown, h3: boolean) {
  const size = graphInput(graph, h3 ? '124' : '12', 'ImageScale')
  const batch = graphInput(graph, h3 ? '123' : '11', 'ImageFromBatch')
  const video = graphInput(graph, h3 ? '91' : '13', 'CreateVideo')
  const advanced = graphInput(graph, '9', 'KSamplerAdvanced')
  const scheduler = h3
    ? graphInput(graph, '9', 'BasicScheduler')
    : advanced.steps
      ? advanced
      : graphInput(graph, '9', 'KSampler')
  const name = h3 ? graphInput(graph, '17', 'KSamplerSelect').sampler_name : scheduler.sampler_name
  return {
    width: intIn(size.width, 1, 16384) ? size.width : undefined,
    height: intIn(size.height, 1, 16384) ? size.height : undefined,
    frames: intIn(batch.length, 1, 864000) ? batch.length : undefined,
    fps: intIn(video.fps, 1, 240) ? video.fps : undefined,
    steps: intIn(scheduler.steps, 1, 1000) ? scheduler.steps : undefined,
    sampler: typeof name === 'string' && /^[a-zA-Z0-9_+-]{1,40}$/.test(name) ? name : undefined,
  }
}

export function takeSource(s: Partial<Shot>): TakeSource | undefined {
  const run = s.renderRun
  if (!run) {
    if (!validSourceData(s.capture)) return
    if (s.capture.edit && s.capture.edit.cutHash !== s.processed?.cutHash)
      return { ...s.capture, edit: undefined }
    return s.capture
  }
  const model = comfyVideoModels.find((m) => m.id === run.model)
  if (!model) return
  const recipe = run.recipe,
    env = recipe?.environment,
    inputs = recipe?.inputs
  const specs = graphSpecs(recipe?.workflow, model.id === h3Model.id)
  const value: TakeSource = {
    v: 1,
    model: model.id,
    seed: intIn(run.seed, 0) ? run.seed : undefined,
    resolution: model.resolutions.includes(run.resolution) ? run.resolution : undefined,
    engine: env?.engine === 'sdcpp' ? 'sdcpp' : 'comfyui',
    engineVersion:
      env?.engineVersion && /^[a-zA-Z0-9._+-]{1,64}$/.test(env.engineVersion) ? env.engineVersion : undefined,
    previousHash: isDigest(run.previousHash) ? run.previousHash : undefined,
    ...specs,
    width: specs.width ?? (intIn(s.quality?.width, 1, 16384) ? s.quality.width : undefined),
    height: specs.height ?? (intIn(s.quality?.height, 1, 16384) ? s.quality.height : undefined),
    steps: intIn(env?.steps, 1, 1000) ? env.steps : specs.steps,
    sampler: env?.sampler && /^[a-zA-Z0-9_+-]{1,40}$/.test(env.sampler) ? env.sampler : specs.sampler,
    lightx2v: model.id === wan14Model.id ? run.lightx2v : undefined,
    end: run.end,
    audio: run.h3Audio,
    ...(run.h3Native ? { nativeVoice: true } : {}),
    continued: run.h3Continued,
    frameHash: isDigest(inputs?.frame) ? inputs.frame : undefined,
    endFrameHash: run.end && isDigest(inputs?.endFrame) ? inputs.endFrame : undefined,
    outputHash: isDigest(recipe?.outputHash) ? recipe.outputHash : undefined,
    workflowHash: isDigest(recipe?.workflowHash) ? recipe.workflowHash : undefined,
  }
  return validSourceData(value) ? value : undefined
}

export function takeHash(s?: Partial<Shot>) {
  const hash = s?.renderRun?.recipe?.outputHash ?? s?.capture?.outputHash ?? s?.videoHash
  return isDigest(hash) ? hash : undefined
}
export function takeReference(s?: Partial<Shot>) {
  const digest = takeHash(s)
  return s?.renderRun?.id ?? (digest ? 'sha256:' + digest : undefined)
}

export function frameBlob(data?: string) {
  const prefix = data?.match(/^data:(image\/(?:png|jpe?g|webp));base64,/i)
  if (!data || !prefix || data.length > 24 * 1024 ** 2) return
  try {
    const raw = atob(data.slice(prefix[0].length))
    if (raw.length) return new Blob([Uint8Array.from(raw, (c) => c.charCodeAt(0))], { type: prefix[1] })
  } catch {
    /* A legacy placeholder is not a reference image. */
  }
}
export function takeFrames(s: Partial<Shot>) {
  return s.renderRun?.frames ?? s.takeFrames
}

// Earlier importers filled these fields with fixed defaults. Only recognize
// their complete signature, never change the project's next-render settings.
export function legacyCutFields(
  s: Pick<Shot, 'capture' | 'renderRun' | 'videoSource' | 'videoLightx2v' | 'processed' | 'ambience'>,
) {
  const post = s.processed
  if (
    s.capture ||
    s.renderRun ||
    s.videoSource !== 'comfyui' ||
    s.videoLightx2v !== true ||
    !s.ambience ||
    !post?.deflicker ||
    !post.interpolate ||
    !post.upscale ||
    post.backend ||
    post.restoreFaces ||
    post.operationsKnown !== undefined
  )
    return
  return {
    videoLightx2v: undefined,
    processed: { ...post, operationsKnown: false, deflicker: false, interpolate: false, upscale: false },
  }
}
