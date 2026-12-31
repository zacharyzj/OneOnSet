import { createHash, randomUUID, randomInt } from 'node:crypto'
import timers from 'node:timers/promises'
import { withDeadline } from './deadline.ts'
import { alternative } from './sdcpp.ts'
import {
  runLocalVideo,
  queryLocalVideo,
  RenderFailure,
  type Transport,
  type VideoInput,
  type Observer,
  type Environment,
} from './local-video.ts'
import { modelFetch } from './model-transport.ts'
import {
  installed,
  managedComfy,
  markManagedModels,
  releaseManagedModels,
  soundProfileAvailable,
} from './comfy-service.ts'
import { planWanAttention } from '../src/comfyPerformance.ts'
import { wanCapabilities, withWanAttention } from './wan-attention.ts'
import { comfyImageTimeout, comfyVideoTimeout } from '../src/timeouts.ts'
import {
  imageFiles,
  imageNodes,
  imageOutput,
  imageWorkflow,
  imageSmokeWorkflow,
  type ComfyImageModel,
} from './comfy-image-workflow.ts'
import type { ComfyModelStatus, ComfyStatus } from '../src/types.ts'
import { soundFiles, soundNodes, wanSoundWorkflow } from './wan-sound.ts'
import { checkedSoundInput, checkedSpeech } from './wan-input.ts'
import {
  wanSoundModel,
  comfyVideoModels,
  defaultVideoModel,
  wan14Model,
  wanModel,
  h3Model,
} from '../src/media.ts'
import { h3AudioNodes, h3AudioVae, h3Dimensions, h3Files, h3Nodes, h3Workflow } from './h3-workflow.ts'
import { h3Port, h3Profile, isManagedH3, markManagedH3, releaseManagedH3 } from './h3-service.ts'
import { videoOutput } from './video-graph.ts'
import {
  lightx2vFiles,
  wanFiles,
  wanNodes,
  wan14Files,
  wan14Nodes,
  wanSmokeWorkflow,
  wanWorkflow,
} from './comfy-workflow.ts'

const imageIds = Object.keys(imageFiles) as ComfyImageModel[]
const unavailable = '未检测到本机 ComfyUI，请启动服务后刷新状态。'
const ports = [8188, 8000, h3Port] as const
type Port = (typeof ports)[number]

// Only fixed loopback endpoints. Do not accept workflow JSON, URLs, headers,
// local paths, node names or server commands from the client.
async function local(port: Port, path: string, signal: AbortSignal, init: RequestInit = {}) {
  signal.throwIfAborted()
  try {
    const response = await modelFetch(
      'http://127.0.0.1:' + port + path,
      { ...init, credentials: 'omit' },
      signal,
    )
    if (response.ok || (response.status === 404 && path.endsWith('/cancel'))) return response
    await response.body?.cancel()
    if (path === '/prompt' && response.status === 400)
      throw new RenderFailure('ComfyUI 未接受工作流，请检查原生节点版本和模型文件。')
  } catch (err) {
    if (err instanceof RenderFailure) throw err
    signal.throwIfAborted()
    throw Error('本机 ComfyUI 连接中断，请检查运行窗口。')
  }
  throw Error(
    path === '/prompt'
      ? 'ComfyUI 未接受工作流，请检查原生节点版本和模型文件。'
      : '本机 ComfyUI 请求失败，请检查服务状态。',
  )
}

async function limited(response: Response, limit: number) {
  const error = Error('ComfyUI 返回的数据过大或为空。')
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw error
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) {
        await reader.cancel()
        throw error
      }
      chunks.push(value)
    }
  } catch {
    throw Error('本机 ComfyUI 返回的数据不完整或超过大小限制。')
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}

async function json(port: Port, path: string, signal: AbortSignal, init?: RequestInit) {
  const response = await local(port, path, signal, init)
  const bytes = await limited(response, path === '/object_info' ? 24 * 1024 * 1024 : 4 * 1024 * 1024)
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw Error('本机服务未返回有效的 ComfyUI 数据。')
  }
}

type Instance = Pick<ComfyStatus, 'port' | 'images' | 'videos' | 'lightx2v' | 'memory'>
async function probe(
  port: Port,
  signal: AbortSignal,
  env?: Map<Port, Environment>,
): Promise<Instance | undefined> {
  const stats = await json(port, '/system_stats', signal)
  if (!stats?.system?.comfyui_version || !Array.isArray(stats.devices)) return
  const gpu = stats.devices.find((d: { type?: string }) => d?.type === 'cuda')
  const version = (v: unknown) => (typeof v === 'string' ? v.slice(0, 120) : undefined)
  env?.set(port, {
    comfy: version(stats.system.comfyui_version) ?? '',
    python: version(stats.system.python_version)?.split(' ')[0],
    torch: version(stats.system.pytorch_version),
    gpu: version(gpu?.name),
  })
  const info = await json(port, '/object_info', signal)
  const attention = port === h3Port ? undefined : wanCapabilities(info, gpu?.name)
  function check(
    nodes: string[],
    files: { unet: string; clip: string; vae: string } | typeof wan14Files,
    fast = false,
  ) {
    const large = 'high' in files
    const sound = files === soundFiles
    const h3 = files === h3Files
    const install = sound
      ? '。请运行 npm run comfy:s2v 并刷新。'
      : fast
        ? '。请运行 npm run comfy:lightx2v 后刷新状态。'
        : large
          ? '。请运行 npm run comfy:14b 并重启本机 ComfyUI。'
          : ''
    const missing = nodes.filter((node) => !info?.[node]?.input)
    if (missing.length)
      return { port, ready: false, detail: 'ComfyUI 缺少节点 ' + missing.join('、') + install }
    const required = [
      ...(large
        ? [files.high, files.low].map((file) => ['UnetLoaderGGUF', 'unet_name', file])
        : [['UNETLoader', 'unet_name', files.unet]]),
      ['CLIPLoader', 'clip_name', files.clip],
      ['VAELoader', 'vae_name', files.vae],
      ...(h3
        ? [
            ['LoraLoaderModelOnly', 'lora_name', h3Files.turbo],
            ['CLIPLoader', 'type', 'minimax'],
            ['KSamplerSelect', 'sampler_name', 'res_multistep'],
            ['BasicScheduler', 'scheduler', 'simple'],
          ]
        : []),
      ...(sound
        ? [
            ['AudioEncoderLoader', 'audio_encoder_name', soundFiles.audio],
            ['LoraLoaderModelOnly', 'lora_name', soundFiles.fast],
          ]
        : []),
      ...(fast ? Object.values(lightx2vFiles).map((file) => ['LoraLoaderModelOnly', 'lora_name', file]) : []),
    ]
    const absent = required.filter(([node, field, file]) => {
      const meta = info[node].input.required?.[field]
      const names = Array.isArray(meta?.[0]) ? meta[0] : meta?.[1]?.options
      return !Array.isArray(names) || !names.includes(file)
    })
    if (absent.length)
      return {
        port,
        ready: false,
        detail: 'ComfyUI 缺少模型 ' + absent.map((row) => row[2]).join('、') + install,
      }
    if (h3) {
      const input = info.MiniMaxH3ImageToVideo.input
      if (!input.optional?.first_frame && !input.required?.first_frame)
        return { port, ready: false, detail: '请更新 ComfyUI，H3 节点缺少首帧输入。' }
      const vae = info.VAELoader.input.required.vae_name
      const files = Array.isArray(vae?.[0]) ? vae[0] : vae?.[1]?.options
      const h3Last = !!(input.optional?.last_frame ?? input.required?.last_frame)
      const guide = info.MiniMaxH3AddGuide?.input
      const h3TrimGuide =
        h3Last &&
        ['image', 'vae', 'frame_idx'].every((key) => !!(guide?.optional?.[key] ?? guide?.required?.[key]))
      const h3Audio =
        h3AudioNodes.every((name) => !!info[name]?.input) &&
        ['audio', 'audio_vae'].every((key) => !!(guide?.optional?.[key] ?? guide?.required?.[key])) &&
        Array.isArray(files) &&
        files.includes(h3AudioVae)
      const accepts = (name: string, keys: string[]) => {
        const portInput = info[name]?.input
        return keys.every((k) => portInput?.required?.[k] || portInput?.optional?.[k])
      }
      const h3Native =
        accepts('VAEDecodeAudio', ['samples', 'vae']) &&
        accepts('TrimAudioDuration', ['audio', 'start_index', 'duration']) &&
        accepts('CreateVideo', ['audio']) &&
        Array.isArray(files) &&
        files.includes(h3AudioVae)
      return {
        port,
        ready: true,
        h3Native,
        h3LastNative: h3Native && h3Last,
        h3Audio,
        h3Last,
        h3TrimGuide,
        h3LastAudio: h3Last && h3Audio,
        detail:
          '本机端口 ' +
          port +
          ' · 8 步 · 24 fps · ' +
          (h3Audio ? '支持配音引导' : h3Native ? '无配音引导' : '仅无声') +
          (h3Native ? ' · 支持原生对白' : '') +
          (h3Last ? ' · 支持指定尾帧' : ''),
      }
    }
    if (sound) {
      const optional = info.WanSoundImageToVideo.input.optional
      if (
        !optional?.control_video ||
        !optional?.ref_motion ||
        !optional?.audio_encoder_output ||
        !optional?.ref_image
      )
        return { port, ready: false, detail: '请升级 ComfyUI，S2V 输入不完整。' }
      const meta = info.LoraLoaderModelOnly.input.required.lora_name
      const loras = Array.isArray(meta?.[0]) ? meta[0] : meta?.[1]?.options
      const args = stats.system.argv
      const reserve = Array.isArray(args) ? args.indexOf('--reserve-vram') : -1
      const soundOptimized =
        reserve >= 0 && Number(args[reserve + 1]) >= 4.5 && args.includes('--disable-cuda-malloc')
      return {
        port,
        ready: true,
        soundOptimized,
        detail: '本机端口 ' + port + ' · 16 fps · 4 步' + (soundOptimized ? ' · 已预留推理显存' : ''),
        wanDeltas: [soundFiles.speechDelta, soundFiles.poseDelta].every((f) => loras?.includes(f)),
      }
    }
    const firstLast = large && !!info?.WanFirstLastFrameToVideo?.input?.optional?.end_image
    return {
      port,
      ready: true,
      detail: '本机端口 ' + port,
      ...(large ? { firstLast } : {}),
      ...(large || files === wanFiles ? { attention } : {}),
    }
  }
  // This is a point-in-time estimate from the service, including reclaimable
  // allocations. It is not the process's dedicated GPU memory usage.
  const memory =
    Number.isSafeInteger(gpu?.vram_free) &&
    Number.isSafeInteger(gpu?.vram_total) &&
    gpu.vram_total > 0 &&
    gpu.vram_free >= 0 &&
    gpu.vram_free <= gpu.vram_total
      ? {
          port,
          vramFree: gpu.vram_free,
          vramTotal: gpu.vram_total,
          ramFree:
            Number.isSafeInteger(stats.system.ram_free) && stats.system.ram_free >= 0
              ? stats.system.ram_free
              : undefined,
        }
      : undefined
  const h3 = check(h3Nodes, h3Files)
  if (port === h3Port) return { port, videos: { [h3Model.id]: h3 }, memory }
  const images = Object.fromEntries(imageIds.map((id) => [id, check(imageNodes[id], imageFiles[id])]))
  const hint =
    gpu && gpu.vram_free < 8 * 1024 ** 3 ? '，当前可用显存不足 8 GB，建议先释放显存并选择 480p。' : ''
  const video = check(wanNodes, wanFiles)
  const large = check(wan14Nodes, wan14Files)
  const lightx2v = check([...wan14Nodes, 'LoraLoaderModelOnly'], wan14Files, true)
  if (lightx2v.ready) lightx2v.detail = 'LightX2V 4 步 · ' + lightx2v.detail + hint
  if (video.ready) video.detail = wanModel.label + ' · ' + video.detail + hint
  if (large.ready) large.detail = wan14Model.label + ' · ' + large.detail + hint
  const videos = {
    [h3Model.id]: h3,
    [wanModel.id]: video,
    [wan14Model.id]: large,
    [wanSoundModel.id]: check(soundNodes, soundFiles),
  }
  return { port, images, videos, lightx2v, memory }
}

export async function comfyStatus(
  parent?: AbortSignal,
  env?: Map<Port, Environment>,
  preferH3Audio = false,
  preferH3End = false,
  preferH3Native = false,
): Promise<ComfyStatus> {
  parent?.throwIfAborted()
  const timeout = AbortSignal.timeout(12_000)
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
  const instances = env ?? new Map<Port, Environment>()
  const services = await Promise.all(
    ports.map((port) => probe(port, signal, instances).catch(() => undefined)),
  )
  // Only H3 may route to the private instance. Keep Wan and image
  // readiness/selection on their original ports.
  const results = services.slice(0, 2)
  parent?.throwIfAborted()
  const main = results.find(Boolean)
  const best = (choices: (ComfyModelStatus | undefined)[]) =>
    choices.find((s) => s?.ready) ?? choices.find(Boolean) ?? { ready: false, detail: unavailable }
  const images = Object.fromEntries(imageIds.map((id) => [id, best(results.map((r) => r?.images?.[id]))]))
  const videos = Object.fromEntries(
    comfyVideoModels.map(({ id }) => {
      const states = (id === h3Model.id ? [services[2], ...results] : results).map((r) => r?.videos?.[id])
      if (id === h3Model.id) {
        const guided = states.find((s) => s?.ready && s.h3Audio)
        const native = states.find((s) => s?.ready && s.h3Native)
        const endpoints = states.filter((s) => s?.ready && s.h3Last)
        const last = endpoints.find((s) => s?.h3TrimGuide) ?? endpoints[0]
        const nativeLast =
          endpoints.find((s) => s?.h3TrimGuide && s.h3Native) ?? endpoints.find((s) => s?.h3Native)
        const together =
          endpoints.find((s) => s?.h3TrimGuide && s.h3Audio) ?? endpoints.find((s) => s?.h3Audio)
        // A composite status is for display only. Never send attachments
        // unless one real port can honor the whole request.
        if (preferH3Native) return [id, (preferH3End ? nativeLast : native) ?? best(states)]
        if (preferH3Audio || preferH3End) {
          const exact = preferH3Audio && preferH3End ? together : preferH3End ? last : guided
          return [id, exact ?? best(states)]
        }
        const selected = best(states)
        let detail = selected.detail
        if (native && selected !== native) detail += ' · 原生对白使用端口 ' + native.port
        if (guided && selected !== guided) detail += ' · 配音引导使用端口 ' + guided.port
        if (last && selected !== last) detail += ' · 指定尾帧使用端口 ' + last.port
        return [
          id,
          {
            ...selected,
            detail,
            h3Audio: !!guided,
            h3Native: !!native,
            h3LastNative: !!nativeLast,
            h3Last: !!last,
            h3LastAudio: !!together,
            h3TrimGuide: !!last?.h3TrimGuide,
          },
        ]
      }
      if (id === wanSoundModel.id) {
        // Prefer the dedicated S2V instance only for that model. Never
        // strand a usable weight patch or change where 5B/I2V is sent.
        const score = (s?: ComfyModelStatus) =>
          s?.ready ? (s.wanDeltas ? 2 : 0) + (s.soundOptimized ? 1 : 0) : 0
        states.sort((a, b) => score(b) - score(a))
      }
      return [id, best(states)]
    }),
  )
  // An older ComfyUI may still be serving 5B on 8188. Only offer an
  // isolated 8000 instance if the registered local A14B set is complete.
  const canStart14 = !!results[0] && !results[1] && !videos[wan14Model.id].ready && installed(true)
  // The model and both LoRAs must be visible together on a single port.
  const lightx2v = best(results.filter((r) => r?.videos?.[wan14Model.id]?.ready).map((r) => r?.lightx2v))
  const managed = managedComfy()
  const video = videos[defaultVideoModel.id]
  video.detail = defaultVideoModel.label + ' · ' + video.detail
  return {
    ready: video.ready,
    detail: video.detail,
    model: video.ready ? defaultVideoModel.id : undefined,
    // The ordinary ComfyUI service can be started independently for image
    // generation. The dedicated H3 port belongs only to its video entry.
    port: main?.port,
    localRuns: true,
    managed,
    memory: managed
      ? results.find((r) => r?.memory?.port === managed.port)?.memory
      : (main?.memory ?? services[2]?.memory),
    images,
    videos,
    canStart14,
    canStartH3: !instances.has(h3Port) && !videos[h3Model.id].ready && !!h3Profile(),
    canStartSound: !results[1] && !videos[wanSoundModel.id].soundOptimized && soundProfileAvailable(),
    lightx2v: videos[wan14Model.id].ready ? lightx2v : videos[wan14Model.id],
  }
}

export async function assertH3Idle(instances: Map<Port, Environment>, signal: AbortSignal) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)])
  await Promise.all(
    [...instances.keys()].map(async (port) => {
      const queue = await json(port, '/queue', timeout)
      if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending))
        throw Error('无法确认 ' + port + ' 的本机队列状态，已暂停 H3。')
      if (queue.queue_running.length || queue.queue_pending.length)
        throw Error('本机 ' + port + ' 仍有任务在排队或渲染，请完成后再使用 H3。')
    }),
  )
}

async function upload(
  port: Port,
  frame: NonNullable<VideoInput['frame']>,
  token: string,
  signal: AbortSignal,
) {
  const ext = frame.mime_type === 'audio/wav' ? 'wav' : /^image\/(png|jpeg|webp)$/.exec(frame.mime_type)?.[1]
  if (
    !ext ||
    !frame.data ||
    frame.data.length > 16 * 1024 * 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)
  )
    throw Error('ComfyUI 首帧需要 PNG、JPEG 或 WebP 图片。')
  const bytes = Buffer.from(frame.data, 'base64')
  // LoadImage keys its cache on the filename. Always upload (without
  // overwrite) so Comfy can verify the bytes or replace a removed input.
  // Never change the naming contract of externally operated instances.
  const service = managedComfy()
  const cache =
    (service?.port === port && (service.profile === 'balanced' || service.profile === 'performance')) ||
    isManagedH3(port)
  const name = cache ? createHash('sha256').update(bytes).digest('hex') : token
  const filename = 'muxu_' + name + '.' + ext
  const form = new FormData()
  form.append('image', new Blob([bytes], { type: frame.mime_type }), filename)
  form.append('type', 'input')
  const result = await json(port, '/upload/image', signal, { method: 'POST', body: form })
  if (result?.name !== filename || result?.subfolder || result?.type !== 'input')
    throw Error('ComfyUI 首帧上传未确认。')
  return filename
}

function resultFile(record: any, token: string, png: boolean) {
  if (record?.status?.status_str === 'error' || record?.status?.status_str === 'failed') {
    if (
      /outofmemory|out of memory|allocation on device|cuda error.*memory/i.test(
        JSON.stringify(record.status.messages),
      )
    ) {
      throw new RenderFailure(
        png
          ? '本机图片生成内存不足，请释放显存再重试。'
          : '本机显存或内存不足。请释放显存，尝试 480p 和 3 秒镜头。',
      )
    }
    throw new RenderFailure(
      png ? '本机图片生成失败，请查看 ComfyUI 运行日志。' : '本机视频生成失败，请查看 ComfyUI 运行日志。',
    )
  }
  const output = record?.outputs?.[png ? imageOutput : videoOutput]
  if (!output && !record?.status?.completed) return
  for (const items of [output?.images, output?.videos, output?.gifs]) {
    if (!Array.isArray(items)) continue
    for (const f of items) {
      if (
        f?.type === 'output' &&
        f.subfolder === 'muxu' &&
        typeof f.filename === 'string' &&
        f.filename.startsWith(token + '_') &&
        (png ? /^[a-zA-Z0-9_-]{1,160}\.png$/ : /^[a-zA-Z0-9_-]{1,160}\.mp4$/).test(f.filename)
      )
        return f.filename as string
    }
  }
  throw new RenderFailure(
    png ? '未找到本次 ComfyUI 生成的 PNG 文件。' : '未找到本次 ComfyUI 生成的 MP4 文件。',
  )
}

async function prepareInstance(port: Port) {
  // Preserve the allocator and cached nodes on the selected port.
  await Promise.all([
    port === h3Port ? undefined : releaseManagedH3(),
    port === managedComfy()?.port ? undefined : releaseManagedModels(),
  ])
}

async function execute(
  input: VideoInput,
  signal: AbortSignal,
  smoke = false,
  seed = randomInt(0, 2 ** 32),
  observer?: Observer,
) {
  signal.throwIfAborted()
  const model = comfyVideoModels.find((item) => item.id === (input.model || defaultVideoModel.id))
  if (!model) throw Error('不支持的本机视频模型。')
  const h3 = model.id === h3Model.id
  if (h3 && !input.frame) throw Error('MiniMax H3 需要首帧，请先生成或指定一张图片。')
  if (h3 && input.lowNoiseStrength !== undefined) throw Error('MiniMax H3 仅支持标准图生视频请求。')
  if (h3) h3Dimensions(input)
  if (input.lightx2v && model.id !== wan14Model.id) throw Error('LightX2V 仅适用于 Wan 2.2 I2V A14B。')
  if (input.endFrame && model.id !== wan14Model.id && !h3)
    throw Error('仅 Wan 2.2 I2V A14B 和 MiniMax H3 支持指定尾帧。')
  if (model.id === wan14Model.id && !input.frame)
    throw Error('Wan 2.2 I2V A14B 需要一张首帧，请先设置首帧或使用 FLUX.2 Klein 自动合成。')
  const s2v = model.id === wanSoundModel.id
  if (s2v && (!input.frame || smoke || (input.resolution && input.resolution !== '480p')))
    throw Error('S2V 需要参考图和 480p 分辨率。')
  if (!s2v && input.s2v !== undefined) throw Error('仅本机 S2V 接收音频与姿态。')
  const controls = s2v ? checkedSoundInput(input.s2v, input.seconds) : undefined
  const env = new Map<Port, Environment>()
  const snapshot = await comfyStatus(
    signal,
    env,
    input.h3Speech !== undefined,
    h3 && !!input.endFrame,
    input.h3Native,
  )
  const state = input.lightx2v ? snapshot?.lightx2v : snapshot?.videos?.[model.id]
  signal.throwIfAborted()
  if (h3 && !state?.ready) throw Error(state?.detail || 'MiniMax H3 未就绪。')
  if (!smoke && !input.requireOptimizedSound) {
    const cpp = await alternative(input, seed, input.preferences, !!state?.ready, signal, observer)
    if (cpp) return cpp
  }
  const port = ports.find((n) => n === state?.port)
  if (!state?.ready || !port) throw Error(state?.detail || unavailable)
  if (input.h3Native && !(input.endFrame ? state.h3LastNative : state.h3Native))
    throw Error(
      '本机 H3 原生对白缺少音频解码、裁剪节点或音频 VAE，指定尾帧也需同一端口支持。请改用配音引导。',
    )
  if (h3 && input.endFrame && input.h3Speech !== undefined && !state.h3LastAudio)
    throw Error('H3 指定尾帧和配音引导需要同一端口同时支持，请关闭其中一项或更新服务。')
  if (h3 && input.endFrame && !state.h3Last)
    throw Error('本机 MiniMax H3 缺少 last_frame 输入，请更新 ComfyUI 或移除本镜尾帧。')
  if (input.h3Speech !== undefined && !state.h3Audio)
    throw Error(
      'H3 配音引导需要同一端口支持 MiniMaxH3AddGuide、LoadAudio 和 ' + h3AudioVae + '，已停止提交。',
    )
  if (input.requireOptimizedSound && (!s2v || port !== 8000 || !state.soundOptimized))
    throw Error('S2V 对照实验需要 8000 端口上的优化实例，已停止提交。')
  const environment = env.get(port)
  const profile = snapshot.managed?.port === port ? snapshot.managed.profile : undefined
  if (environment && profile) environment.profile = profile
  if (environment) environment.soundOptimized = state.soundOptimized
  if (input.endFrame && !h3 && !state.firstLast)
    throw Error('当前 ComfyUI 缺少 WanFirstLastFrameToVideo，请更新组件或关闭本镜尾帧。')
  if (controls && (controls.speechStrength || controls.poseStrength) && !state.wanDeltas)
    throw Error('请运行 npm run comfy:s2v 安装权重增量，或将权重恢复为原始值。')
  if (h3) await assertH3Idle(env, signal)
  await prepareInstance(port)
  const token = randomUUID()
  const image = input.frame ? await upload(port, input.frame, token, signal) : undefined
  const endImage = input.endFrame ? await upload(port, input.endFrame, randomUUID(), signal) : undefined
  if (h3) {
    if (!image) throw Error('MiniMax H3 首帧上传失败。')
    const audio =
      input.h3Speech === undefined
        ? undefined
        : await upload(port, { mime_type: 'audio/wav', data: input.h3Speech }, randomUUID(), signal)
    const graph = h3Workflow({
      image,
      endImage,
      trimGuide: state.h3TrimGuide,
      nativeVoice: input.h3Native,
      audio,
      prefix: 'muxu/' + token,
      prompt: input.prompt,
      ratio: input.ratio,
      seconds: input.seconds,
      resolution: input.resolution,
      seed,
    })
    await assertH3Idle(env, signal)
    return submit(port, token, graph, signal, false, observer, environment)
  }
  if (controls && image) {
    const send = (data: string, mime_type = 'image/png') =>
      upload(port, { mime_type, data }, randomUUID(), signal)
    const audio = controls.speech ? await send(controls.speech, 'audio/wav') : undefined
    const pose = controls.pose ? await send(controls.pose) : undefined
    const motion = controls.motion ? await send(controls.motion) : undefined
    const graph = wanSoundWorkflow({
      seed,
      prompt: input.prompt,
      seconds: input.seconds,
      ratio: input.ratio,
      image,
      prefix: 'muxu/' + token,
      audio,
      pose,
      motion,
      speechStrength: controls.speechStrength,
      poseStrength: controls.poseStrength,
    })
    return submit(port, token, graph, signal, false, observer, environment)
  }
  const brief = {
    model: model.id,
    lightx2v: input.lightx2v,
    prompt: input.prompt,
    seed,
    prefix: 'muxu/' + token,
    image,
    endImage,
    lowNoiseStrength: input.lowNoiseStrength,
  }
  const graph = smoke
    ? wanSmokeWorkflow(brief)
    : wanWorkflow({ ...brief, ratio: input.ratio, seconds: input.seconds, resolution: input.resolution })
  const backend = smoke
    ? 'native'
    : planWanAttention(
        state,
        snapshot.managed,
        input.wanAttention,
        model.id === wan14Model.id,
        input.ratio,
        input.seconds,
        input.resolution,
      ).backend
  if (environment) environment.wanAttention = backend
  return submit(port, token, withWanAttention(graph, backend), signal, false, observer, environment)
}

type ImageInput = {
  preferences?: VideoInput['preferences']
  model: ComfyImageModel
  prompt: string
  ratio: string
  refs: NonNullable<VideoInput['frame']>[]
}
export async function comfyImage(input: ImageInput, signal: AbortSignal, smoke = false) {
  if (input.refs.length > (input.model === 'z-image-turbo' ? 0 : 2))
    throw Error('Z-Image Turbo 仅支持文生图，FLUX.2 Klein 最多使用两张参考图。')
  return withDeadline(signal, comfyImageTimeout, 'ComfyUI 图片生成', async (deadline) => {
    const state = (await comfyStatus(deadline)).images?.[input.model]
    deadline.throwIfAborted()
    const seed = randomInt(0, 2 ** 32)
    if (!smoke) {
      const cpp = await alternative(input, seed, input.preferences, !!state?.ready, deadline)
      if (cpp) return 'data:image/png;base64,' + cpp.toString('base64')
    }
    const port = ports.find((p) => p === state?.port)
    if (!state?.ready || !port) throw Error(state?.detail || '请确认本机图片模型是否已安装。')
    await prepareInstance(port)
    const token = randomUUID()
    const images: string[] = []
    for (const frame of input.refs) images.push(await upload(port, frame, randomUUID(), deadline))
    const brief = {
      model: input.model,
      prompt: input.prompt,
      seed,
      prefix: 'muxu/' + token,
      images,
      ratio: input.ratio,
    }
    const graph = smoke ? imageSmokeWorkflow(brief) : imageWorkflow(brief)
    const bytes = await submit(port, token, graph, deadline, true)
    return 'data:image/png;base64,' + bytes.toString('base64')
  })
}

async function submit(
  port: Port,
  token: string,
  graph: object,
  signal: AbortSignal,
  png: boolean,
  observer?: Observer,
  environment?: Environment,
) {
  let job = token
  try {
    observer?.before(port, token, graph, environment)
    markManagedModels(port)
    markManagedH3(port)
    const response = await json(port, '/prompt', signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt_id: token, client_id: randomUUID(), prompt: graph }),
    })
    if (
      typeof response?.prompt_id !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(response.prompt_id)
    )
      throw Error('ComfyUI 没有返回可用的任务编号。')
    job = response.prompt_id
    observer?.accepted(job)
    while (true) {
      const history = await json(port, '/history/' + job, signal)
      const filename = resultFile(history?.[job], token, png)
      if (filename) return await download(port, filename, signal, png)
      await timers.setTimeout(1600, undefined, { signal })
    }
  } finally {
    if (signal.aborted && !observer) {
      // This route only cancels our job. Never fall back to a global interrupt.
      await local(port, '/api/jobs/' + job + '/cancel', AbortSignal.timeout(5000), { method: 'POST' })
        .then((r) => r.body?.cancel())
        .catch(() => {})
    }
  }
}

async function download(port: Port, filename: string, signal: AbortSignal, png: boolean) {
  const query = new URLSearchParams({ filename, subfolder: 'muxu', type: 'output' })
  const file = await local(port, '/view?' + query, signal)
  const mime = file.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (png) {
    if (mime && mime !== 'image/png' && mime !== 'application/octet-stream') {
      await file.body?.cancel()
      throw Error('本机图片格式错误，请确认输出为 PNG。')
    }
    const bytes = await limited(file, 32 * 1024 * 1024)
    if (
      bytes.length < 57 ||
      bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
      bytes.toString('hex', bytes.length - 12) !== '0000000049454e44ae426082' ||
      !bytes.readUInt32BE(16) ||
      !bytes.readUInt32BE(20) ||
      !bytes.includes('IDAT')
    )
      throw Error('本机 PNG 文件损坏。')
    return bytes
  }
  if (mime && mime !== 'video/mp4' && mime !== 'application/octet-stream') {
    await file.body?.cancel()
    throw Error('本机视频格式错误，请确认输出为 MP4。')
  }
  const bytes = await limited(file, 128 * 1024 * 1024)
  if (
    bytes.length < 32 ||
    bytes.toString('ascii', 4, 8) !== 'ftyp' ||
    !/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(bytes.toString('ascii', 8, 12))
  )
    throw Error('本机视频格式错误，请确认 H.264 编码器可用。')
  return bytes
}

async function queuedJob(port: Port, job: string, signal: AbortSignal) {
  const queue = await json(port, '/queue', signal)
  if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending))
    throw Error('本机任务队列暂时不可用。')
  return [queue.queue_running, queue.queue_pending].some((group) =>
    group.some((item: unknown) => Array.isArray(item) && item[1] === job),
  )
}

async function videoFromHistory(port: Port, job: string, token: string, signal: AbortSignal) {
  const history = await json(port, '/history/' + job, signal)
  if (!history || typeof history !== 'object' || Array.isArray(history))
    throw Error('本机任务历史暂时不可用。')
  if (!Object.keys(history).length) return
  const filename = resultFile(history[job], token, false)
  if (!filename) throw Error('本机任务历史尚不完整。')
  return download(port, filename, signal, false)
}

const transport: Transport = {
  async inspect({ port, job, token }, signal) {
    const video = await videoFromHistory(port, job, token, signal)
    if (video) return video
    return (await queuedJob(port, job, signal)) ? 'pending' : 'unknown'
  },
  async cancel(remote) {
    const { port, job } = remote
    const response = await local(port, '/api/jobs/' + job + '/cancel', AbortSignal.timeout(5000), {
      method: 'POST',
    })
    await response.body?.cancel()
    if (response.status !== 404) return
    // A missing cancel route can also return 404. Read history last to catch
    // jobs leaving the queue just as the cancellation request arrived.
    const signal = AbortSignal.timeout(8000)
    const queued = await queuedJob(port, job, signal)
    const video = await videoFromHistory(port, job, remote.token, signal)
    if (video) return video
    if (queued) throw Error('原任务仍在本机队列中。')
  },
}

export function localVideoStatus(
  request: { id?: unknown; action?: unknown },
  signal: AbortSignal = new AbortController().signal,
) {
  return queryLocalVideo(request, signal, transport)
}

// Older clients and standalone callers retain the original cancellation path.
export async function comfyVideo(input: VideoInput, signal: AbortSignal, seed?: number) {
  if (
    input.h3Native !== undefined &&
    (input.h3Native !== true ||
      (input.model || defaultVideoModel.id) !== h3Model.id ||
      input.h3Speech !== undefined ||
      input.s2v !== undefined)
  )
    throw Error('原生对白仅适用于本机 H3，不能同时使用配音引导。')
  if (input.h3Speech !== undefined) {
    if ((input.model || defaultVideoModel.id) !== h3Model.id) throw Error('配音引导仅适用于 MiniMax H3。')
    checkedSpeech(input.h3Speech, input.seconds, 'H3')
  }
  if (input.localRun !== undefined) {
    if (seed !== undefined) throw Error('请仅在本机任务中设置种子。')
    return runLocalVideo(input, signal, transport, (parent, fixed, observer) =>
      withDeadline(parent, comfyVideoTimeout, 'ComfyUI 视频生成', (deadline) =>
        execute(input, deadline, false, fixed, observer),
      ),
    )
  }
  return withDeadline(signal, comfyVideoTimeout, 'ComfyUI 视频生成', async (deadline) => {
    const bytes = await execute(input, deadline, false, seed)
    return 'data:video/mp4;base64,' + bytes.toString('base64')
  })
}

// Local CLI diagnostic only. No API request can change the workflow into a
// test render, pass an arbitrary graph or choose a different destination.
export function comfySmoke(
  signal: AbortSignal,
  frame?: VideoInput['frame'],
  model?: string,
  lightx2v = false,
) {
  return execute(
    {
      prompt: '白色背景，蓝色小球在桌上缓缓滚向右侧，固定机位。',
      seconds: 3,
      ratio: '16:9',
      frame,
      model,
      lightx2v,
    },
    signal,
    true,
  )
}
