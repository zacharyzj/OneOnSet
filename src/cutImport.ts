import { planAmbience } from './ambience.ts'
import { stampVoice } from './shotTimeline.ts'
import { voiceKey } from './characterVoice.ts'
import { defaultVideoAgent, h3Model, wan14Model } from './media.ts'
import { cutSources } from './cutSources.ts'
import { isDigest } from './takeSource.ts'
import { makeProject, presets, ratios } from './project.ts'
import { parseImportedShots, parseResult } from './skills.ts'
import { voices, offscreen, type SubtitleEdit } from './sound.ts'
import type { Project } from './types.ts'
import type { ArchiveProject } from './store.ts'

// A local edit may use different engines per shot. Each binary part follows the previous
// part, with no paths, URLs or compression. IDs and agent settings stay local.
const mb = 1024 * 1024
const maxClips = 240
const invalid = '成片工程格式不正确或文件不完整。'
function check(ok: unknown): asserts ok {
  if (!ok) throw Error(invalid)
}
function row(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}
function str(value: unknown) {
  check(typeof value === 'string')
  return value
}
function number(value: unknown, min: number, max: number) {
  check(typeof value === 'number' && value >= min && value <= max)
  return value
}
function size(value: unknown, max: number) {
  check(Number.isSafeInteger(value))
  return number(value, 1, max)
}
function captions(input: unknown, seconds: number): SubtitleEdit | undefined {
  check(Array.isArray(input) && input.length <= 50)
  if (!input.length) return
  let end = 0
  const cues = input.map((item) => {
    const cue = row(item)
    const start = number(cue.start, end, seconds)
    end = number(cue.end, start, seconds)
    const text = str(cue.text)
    check(start < end && text.trim() && text.length <= 600)
    return { text, start, end }
  })
  return { text: cues.map((c) => c.text).join('\n'), start: cues[0].start, end, cues }
}

type CutDefaults = Pick<Project, 'agents' | 'agentOptions'>
export async function readCut(file: Blob, defaults: CutDefaults) {
  return decodeCut(file, defaults)
}

// Keep PNGs as their original binary parts for the archive. Never write an intermediate
// project into the user's workspace or inflate images into stored data URLs.
export async function readCutForArchive(
  file: Blob,
  defaults: CutDefaults,
  signal: AbortSignal,
): Promise<ArchiveProject> {
  const bucket = { assets: new Map<string, Blob>(), frames: new Map<string, Blob>(), signal }
  const project = await decodeCut(file, defaults, bucket)
  signal.throwIfAborted()
  return {
    ...project,
    videoDefaultsVersion: 2,
    versions: [],
    messages: [],
    assets: project.assets.map((a) => ({ ...a, image: bucket.assets.get(a.id) })),
    episodes: project.episodes.map((e) => ({
      ...e,
      shots: e.shots.map((s) => ({
        ...s,
        firstFrame: bucket.frames.get(s.id),
        ...(s.capture?.endFrameHash
          ? { [s.capture.model === h3Model.id ? 'h3EndFrame' : 'wanEndFrame']: s.takeFrames?.end }
          : {}),
      })),
    })),
  }
}
async function decodeCut(
  file: Blob,
  defaults: CutDefaults,
  bucket?: { assets: Map<string, Blob>; frames: Map<string, Blob>; signal: AbortSignal },
) {
  bucket?.signal.throwIfAborted()
  if (file.size > 768 * mb) throw Error('成片工程超过 768 MB，请按集拆分后再导入。')
  const header = await file.slice(0, 12).arrayBuffer()
  const decoder = new TextDecoder()
  const version = decoder.decode(header.slice(0, 8))
  check(header.byteLength === 12 && (version === 'MUXUCUT1' || version === 'MUXUCUT2'))
  let cursor = 12 + size(new DataView(header).getUint32(8, true), 2 * mb)
  check(cursor < file.size)
  let meta
  try {
    meta = row(JSON.parse(await file.slice(12, cursor).text()))
  } catch {
    throw Error(invalid)
  }

  async function part(length: unknown, type: 'audio/wav' | 'video/mp4' | 'image/png', expected?: unknown) {
    bucket?.signal.throwIfAborted()
    const count = size(length, (type === 'image/png' ? 12 : 128) * mb)
    check(count >= 12 && cursor + count <= file.size)
    // Copy from the chosen file so moving it afterwards won't break the project.
    const data = await file.slice(cursor, cursor + count).arrayBuffer()
    cursor += count
    if (expected !== undefined) {
      const sha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (n) =>
        n.toString(16).padStart(2, '0'),
      ).join('')
      if (typeof expected !== 'string' || sha !== expected.toLowerCase())
        throw Error('定稿工程内的素材与原始清单不符，已停止读取。')
    }
    const tag = (offset: number) => decoder.decode(data.slice(offset, offset + 4))
    if (type === 'video/mp4') check(tag(4) === 'ftyp')
    if (type === 'audio/wav') check(tag(0) === 'RIFF' && tag(8) === 'WAVE')
    if (type === 'image/png')
      check(new Uint8Array(data)[0] === 137 && tag(1) === 'PNG\r' && tag(4) === '\r\n\x1a\n')
    return new Blob([data], { type })
  }
  let images = 0
  async function png(length: unknown, expected: unknown, id: string, to?: Map<string, Blob>) {
    const image = await part(length, 'image/png', expected)
    images += image.size
    check(images <= 96 * mb)
    if (to) {
      to.set(id, image)
      return undefined
    }
    return pngUrl(image)
  }
  async function pngUrl(image: Blob) {
    const bytes = new Uint8Array(await image.arrayBuffer())
    let data = ''
    for (let i = 0; i < bytes.length; i += 24576)
      data += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)))
    return 'data:image/png;base64,' + data
  }

  const style = presets.find((s) => s.name === meta.style)
  const ratio = str(meta.ratio)
  check(style && ratios.includes(ratio))
  const clips = meta.shots
  const assets = meta.assets
  check(Array.isArray(clips) && clips.length <= maxClips && Array.isArray(assets) && assets.length <= 500)
  const { captures, tails } = cutSources(meta, version === 'MUXUCUT2')
  const project = makeProject({
    title: str(meta.title) + ' · 成片',
    prompt: '',
    audience: str(meta.audience),
    agents: defaults.agents,
    style,
    ratio,
    references: [],
    episodes: [{ title: str(meta.episode), outline: str(meta.outline), body: str(meta.body), shots: [] }],
  })
  project.agentOptions = defaults.agentOptions
  // Only use the external IDs for navigation. Never use them as database keys.
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
  if (typeof meta.sourceId === 'string' && uuid.test(meta.sourceId)) project.sourceProjectId = meta.sourceId
  project.cutId = typeof meta.cutId === 'string' && uuid.test(meta.cutId) ? meta.cutId : crypto.randomUUID()
  const source = captures[0]
  const uniform =
    source &&
    source.resolution &&
    captures.every(
      (c) =>
        c?.model === source.model && c.resolution === source.resolution && c.lightx2v === source.lightx2v,
    )
  project.mediaAgents = {
    image: { provider: 'comfyui', model: 'flux-2-klein-4b' },
    video: uniform
      ? { provider: 'comfyui', model: source.model, resolution: source.resolution, lightx2v: source.lightx2v }
      : defaultVideoAgent(),
  }
  if (meta.completeAssets === true && assets.some((asset) => row(asset).image === undefined))
    throw Error('成片工程的资产图片不完整，请检查导出文件。')
  if (assets.length) {
    Object.assign(project, parseResult(project, 'analyze', 0, JSON.stringify({ assets })))
    for (const [i, asset] of project.assets.entries()) {
      const length = row(assets[i]).image
      if (length !== undefined) asset.image = await png(length, row(assets[i]).hash, asset.id, bucket?.assets)
    }
  }
  const ep = project.episodes[0]
  ep.shots = parseImportedShots(clips, project.shotLength)
  ep.shotSource = ep.body
  // Older cuts omit this setting. Keep their default and remap only the
  // validated per-clip cues below, never a foreign shot-ID map.
  const settings = meta.subtitles
  const disabled =
    settings && typeof settings === 'object' && 'enabled' in settings && settings.enabled === false
  ep.subtitles = { enabled: !disabled, shots: {} }
  const cast = new Map<string, string>()
  for (const [i, shot] of ep.shots.entries()) {
    const clip = row(clips[i])
    // Optional provenance only. Source numbers may exceed the number of
    // clips after assembly. Avoid inventing a partial map from invalid data.
    const sources = clip.sourceShots
    if (
      Array.isArray(sources) &&
      sources.length > 0 &&
      sources.length <= maxClips &&
      sources.every((n) => Number.isSafeInteger(n) && n > 0)
    )
      shot.sourceShots = sources
    const capture = captures[i]
    if (capture) {
      const first = await part(clip.frame, 'image/png', clip.frameHash)
      images += first.size
      check(images <= 96 * mb)
      if (bucket) bucket.frames.set(shot.id, first)
      else shot.firstFrame = await pngUrl(first)
      shot.takeFrames = { first }
      shot.capture = capture
      shot.videoLightx2v = capture.lightx2v
      if (capture.model === h3Model.id) shot.videoH3End = capture.end
      if (capture.model === wan14Model.id) shot.videoWanEnd = capture.end
    } else shot.firstFrame = await png(clip.frame, clip.frameHash, shot.id, bucket?.frames)
    shot.video = await part(clip.raw, 'video/mp4', clip.rawHash)
    shot.videoSource = 'comfyui'
    if (isDigest(clip.rawHash)) shot.videoHash = clip.rawHash
    shot.videoPrompt = str(clip.prompt)
    const seconds = number(clip.duration, 0.1, shot.seconds)
    shot.processed = {
      seconds,
      fps: size(meta.fps, 120),
      width: size(meta.width, 4096),
      height: size(meta.height, 4096),
      operationsKnown: false,
      cutHash: typeof clip.cutHash === 'string' ? clip.cutHash.toLowerCase() : undefined,
      deflicker: false,
      interpolate: false,
      upscale: false,
      video: await part(clip.cut, 'video/mp4', clip.cutHash),
    }
    if (clip.speech !== undefined) {
      const voice = str(clip.voice)
      const speaker = str(clip.speaker)
      check(Object.hasOwn(voices, voice))
      if (speaker) cast.set(voiceKey(speaker), voice)
      const bound =
        speaker &&
        project.assets.some((a) => a.kind === 'character' && voiceKey(a.name) === voiceKey(speaker))
      shot.dubbing = stampVoice(shot, {
        text: str(clip.line),
        voice: bound ? 'cast:' + voiceKey(speaker) : voice,
        voiceVersion: voice,
        narration: offscreen(shot.dialogue),
        audio: await part(clip.speech, 'audio/wav', clip.speechHash),
      })
    }
    const { fingerprint, labels } = planAmbience(ep, i)
    shot.ambience = { fingerprint, labels, volume: 1, audio: await part(clip.fx, 'audio/wav', clip.fxHash) }
    const edit = captions(clip.cues, seconds)
    if (edit) ep.subtitles.shots[shot.id] = edit
  }
  project.characterVoices = Object.fromEntries(
    [...cast].map(([name, voice]) => [name, { kind: 'preset', voice }]),
  )
  if (meta.music !== undefined)
    ep.music = {
      audio: await part(meta.music, 'audio/wav', meta.musicHash),
      volume: 1,
      prompt: str(meta.musicPrompt),
    }
  for (const { hash, size } of tails) {
    const end = await part(size, 'image/png', hash)
    const data = bucket ? undefined : await pngUrl(end)
    for (const shot of ep.shots) {
      if (shot.capture?.endFrameHash !== hash) continue
      shot.takeFrames = { ...shot.takeFrames, end }
      if (shot.capture.model === h3Model.id) shot.h3EndFrame = data
      else shot.wanEndFrame = data
    }
  }
  bucket?.signal.throwIfAborted()
  check(cursor === file.size)
  return project
}
