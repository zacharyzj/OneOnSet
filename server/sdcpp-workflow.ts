import { join } from 'node:path'
import { statSync } from 'node:fs'
import { imageFiles, imageWorkflow } from './comfy-image-workflow.ts'
import { lightx2vFiles, wanWorkflow, wan14Files, wanFiles, sizes, samplingSize } from './comfy-workflow.ts'
import { wanModel, wan14Model } from '../src/media.ts'
import { sdModels, type GPUInfo } from './sdcpp-runtime.ts'
import type { ComfyProfile } from '../src/comfyPerformance.ts'
import type { VideoInput } from './local-video.ts'
import type { ComfyImageModel } from '../src/types.ts'

export type SdImage = {
  model: ComfyImageModel
  prompt: string
  ratio: string
  refs: NonNullable<VideoInput['frame']>[]
}
export type SdInput = SdImage | VideoInput
export type SdModel = ComfyImageModel | typeof wanModel.id | typeof wan14Model.id
export const sdLabels: Record<SdModel, string> = {
  'flux-2-klein-4b': 'Klein',
  'z-image-turbo': 'Z-Image',
  [wanModel.id]: 'Wan 5B',
  [wan14Model.id]: 'A14B',
}
// The pinned CUDA build has been tested with these local file variants.
// Don't substitute a similarly named model from an unrelated installation.
const bytes: Record<string, number> = {
  'wan2.2_ti2v_5B_fp16.safetensors': 9999658848,
  'wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors': 1226977424,
  'wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors': 1226977424,
  'Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf': 9651728896,
  'flux-2-klein-4b-fp8.safetensors': 4070624520,
  'Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf': 9651728896,
  'qwen_3_4b.safetensors': 8044982048,
  'z_image_turbo_int8_convrot.safetensors': 6201001296,
  'flux2-vae.safetensors': 336211292,
  'wan2.2_vae.safetensors': 1409400960,
  'wan_2.1_vae.safetensors': 253815318,
  'umt5_xxl_fp8_e4m3fn_scaled.safetensors': 6735906897,
  'ae.safetensors': 335304388,
}
export function sdWeights(id: SdModel, fast = false) {
  const image = id === 'flux-2-klein-4b' || id === 'z-image-turbo'
  const large = id === wan14Model.id
  // This CUDA build does not support the blockwise scales of Qwen FP8
  // mixed. Keep the installed diffusion weights and change only the encoder.
  const files = large
    ? { ...wan14Files, unet: wan14Files.low }
    : image
      ? {
          ...imageFiles[id],
          clip: 'qwen_3_4b.safetensors',
        }
      : wanFiles
  const selected = {
    unet: join(sdModels, 'diffusion_models', files.unet),
    clip: join(sdModels, 'text_encoders', files.clip),
    vae: join(sdModels, 'vae', files.vae),
    high: large ? join(sdModels, 'diffusion_models', wan14Files.high) : undefined,
    loras: large && fast ? join(sdModels, 'loras') : undefined,
  }
  return selected
}

function knownWeight(path: string) {
  try {
    const st = statSync(path)
    return st.isFile() && st.size === bytes[path.split(/[\\/]/).at(-1)!]
  } catch {
    return false
  }
}

export function hasSdEncoder() {
  return knownWeight(sdWeights('flux-2-klein-4b').clip)
}

export function hasSdWeights(id: SdModel, fast = false) {
  if (!Object.hasOwn(sdLabels, id)) return false
  const { unet, clip, vae, high, loras } = sdWeights(id, fast)
  const paths = [
    unet,
    clip,
    vae,
    ...(high ? [high] : []),
    ...(loras ? Object.values(lightx2vFiles).map((f) => join(loras, f)) : []),
  ]
  return paths.every(knownWeight)
}

export function sdCompatible(input: SdInput) {
  // sd-cli parses LoRA directives in prompts. Only the server may insert
  // the two known LightX2V files, never an arbitrary local path from a prompt.
  if (!input.prompt?.trim() || /[\0]|<\s*lora\s*:/i.test(input.prompt)) return false
  if ('refs' in input)
    return (
      (input.model === 'flux-2-klein-4b' && input.refs.length <= 2) ||
      (input.model === 'z-image-turbo' && !input.refs.length)
    )
  if (
    input.s2v ||
    input.h3Native ||
    input.h3Speech !== undefined ||
    input.lowNoiseStrength !== undefined ||
    input.endFrame
  )
    return false
  if (input.model === wan14Model.id) return !!input.frame
  return (!input.model || input.model === wanModel.id) && !input.lightx2v
}

export function sdBudget(gpu: GPUInfo, profile: ComfyProfile) {
  const free = Math.min(gpu.total, gpu.free)
  const cap = profile === 'low' ? 7.5 : profile === 'balanced' ? 11 : 13
  const vram = Math.min(cap, Math.floor((free - 1.5) * 4) / 4)
  const ram = Math.min(28, Math.floor(gpu.availableRAM - 4))
  if (vram < 5 || ram < 6) throw Error('当前显存或系统内存余量较少，请先释放模型缓存。')
  return { vram, ram }
}

export function sdPlan(input: SdInput, seed: number, budget: ReturnType<typeof sdBudget>) {
  if (!sdCompatible(input)) throw Error('此工作流需要 ComfyUI。')
  const image = 'refs' in input
  const id = (input.model || wanModel.id) as SdModel
  const large = id === wan14Model.id
  const fast = large && !image && !!input.lightx2v
  const klein = id === 'flux-2-klein-4b'
  const files = sdWeights(id, fast)
  const refs = image ? input.refs : input.frame ? [input.frame] : []
  let sw: number, sh: number, w: number, h: number
  let negative = ''
  if (image) {
    const graph = imageWorkflow({
      model: input.model,
      prompt: input.prompt,
      ratio: input.ratio,
      seed,
      images: refs.map((_, i) => 'input' + i + '.png'),
    })
    sw = w = Number(graph['6'].inputs.width)
    sh = h = Number(graph['6'].inputs.height)
  } else {
    const graph = wanWorkflow({
      model: id,
      prompt: input.prompt,
      ratio: input.ratio,
      seed,
      image: input.frame ? 'input0.png' : undefined,
      resolution: input.resolution,
      seconds: input.seconds,
      lightx2v: fast,
    })
    negative = String(graph['6'].inputs.text)
    ;[w, h] = sizes[input.ratio][input.resolution === '720p' ? '720p' : '480p']
    ;[sw, sh] = samplingSize(w, h, large)
  }
  const fps = image ? 0 : large ? 16 : 24
  const frames = image ? 1 : input.seconds * fps
  const steps = image ? (klein ? 4 : 8) : large ? (fast ? 4 : 20) : 30
  const cfg = image || fast ? 1 : large ? 3.5 : refs.length ? 4 : 5
  const sampler = image && !klein ? 'res_multistep' : 'euler'
  const scheduler = klein ? 'flux2' : 'simple'
  const shift = klein ? undefined : image ? 3 : fast ? 5 : large || !refs.length ? 8 : 5
  const prompt =
    input.prompt +
    (fast ? ' <lora:|high_noise|' + lightx2vFiles.high + ':1> <lora:' + lightx2vFiles.low + ':1>' : '')
  const vram = large ? Math.min(budget.vram, 9.5) : budget.vram
  const args = [
    '-M',
    image ? 'img_gen' : 'vid_gen',
    '--diffusion-model',
    files.unet,
    image ? '--llm' : '--t5xxl',
    files.clip,
    '--vae',
    files.vae,
    ...(files.high
      ? ['--high-noise-diffusion-model', files.high, '--high-noise-steps', String(steps / 2)]
      : []),
    ...(files.loras ? ['--lora-model-dir', files.loras] : []),
    '--backend',
    'cuda0',
    '--max-vram',
    String(vram),
    '--max-ram',
    String(budget.ram),
    '--mmap',
    '--disable-prefetch',
    '--attn-type',
    'flash',
    '--rng',
    'cpu',
    '-t',
    '6',
    '--disable-image-metadata',
    '--prompt-file',
    'prompt.txt',
    '-W',
    String(sw),
    '-H',
    String(sh),
    '-s',
    String(seed),
    '--steps',
    String(large ? steps / 2 : steps),
    '--cfg-scale',
    String(cfg),
    '--sampling-method',
    sampler,
    '--scheduler',
    scheduler,
    ...(shift ? ['--flow-shift', String(shift)] : []),
    ...refs.flatMap((_, i) => [image ? '--ref-image' : '--init-img', 'input' + i + '.png']),
    ...(!image
      ? [
          '--negative-prompt-file',
          'negative.txt',
          '--video-frames',
          String(frames + 1),
          '--fps',
          String(fps),
          '--vae-tiling',
          '--vae-tile-size',
          '512',
          '--output-begin-idx',
          '0',
        ]
      : []),
    '--output',
    image ? 'output.png' : 'frame_%03d.png',
  ]
  // Keep source paths, raw arguments and image bytes out of the persisted recipe.
  const recipe = {
    engine: 'sdcpp',
    model: id,
    steps,
    cfg,
    sampler,
    scheduler,
    shift,
    seed,
    fast,
    sw,
    sh,
    w,
    h,
    fps,
    frames,
    refs: refs.length,
    attention: 'flash',
    vramBudgetGiB: vram,
  }
  return { args, prompt, negative, image, refs, recipe }
}
