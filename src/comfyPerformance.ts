import { samplingSize, sizes } from './wanDimensions.ts'
import type { ComfyModelStatus, ComfyStatus } from './types.ts'

// These are the only performance preferences a client may store or request.
// Node names and flags stay on the server.
export const comfyProfiles = {
  balanced: '均衡',
  performance: '性能',
  low: '低显存',
} as const
export type ComfyProfile = keyof typeof comfyProfiles
export const defaultComfyProfile: ComfyProfile = 'balanced'
export const wanAttentionOptions = {
  auto: '随模式',
  native: '原生注意力',
  int8: 'Comfy Kitchen INT8',
  sol: 'Sol 稀疏注意力',
} as const
export type WanAttention = keyof typeof wanAttentionOptions
export type WanBackend = Exclude<WanAttention, 'auto'>
export type WanCapabilities = { int8: boolean; sol: boolean }
export const localEngines = { auto: '自动选择', comfy: 'ComfyUI', sdcpp: 'stable-diffusion.cpp' } as const
export const postBackends = { auto: '自动选择', native: 'PyTorch', tensorrt: 'TensorRT' } as const
export type LocalEngine = keyof typeof localEngines
export type PostBackend = keyof typeof postBackends
export type ComfyPreferences = {
  comfyProfile?: ComfyProfile
  wanAttention?: WanAttention
  reuseWorkers?: boolean
  localEngine?: LocalEngine
  postBackend?: PostBackend
}
export function isLocalEngine(value: unknown): value is LocalEngine {
  return typeof value === 'string' && Object.hasOwn(localEngines, value)
}
export function isPostBackend(value: unknown): value is PostBackend {
  return typeof value === 'string' && Object.hasOwn(postBackends, value)
}
export function isComfyProfile(value: unknown): value is ComfyProfile {
  return typeof value === 'string' && Object.hasOwn(comfyProfiles, value)
}
export function isWanAttention(value: unknown): value is WanAttention {
  return typeof value === 'string' && Object.hasOwn(wanAttentionOptions, value)
}

export function chosenAttention(
  profile: ComfyProfile | 's2v' | undefined,
  choice: WanAttention = 'auto',
): WanBackend {
  if (choice !== 'auto') return choice
  return profile === 'performance' ? 'int8' : 'native'
}

export const solMinTokens = 12288

// Both the confirmation view and the server use the padded sampling grid.
export function wanBackend(
  choice: WanBackend,
  capabilities: WanCapabilities | undefined,
  large: boolean,
  ratio: string,
  seconds: number,
  resolution = '480p',
): WanBackend {
  if (choice === 'native' || !capabilities?.[choice]) return 'native'
  if (choice === 'int8') return choice
  if (!Object.hasOwn(sizes, ratio) || (resolution !== '480p' && resolution !== '720p')) return 'native'
  const [w, h] = sizes[ratio][resolution]
  const [width, height] = samplingSize(w, h, large)
  const stride = large ? 16 : 32
  const tokens = (width / stride) * (height / stride) * (seconds * (large ? 4 : 6) + 1)
  return tokens >= solMinTokens ? 'sol' : 'native'
}

export function readComfyPreferences(data: Record<string, unknown>): ComfyPreferences {
  const { comfyProfile, wanAttention, reuseWorkers, localEngine, postBackend } = data
  if (comfyProfile !== undefined && !isComfyProfile(comfyProfile)) throw Error('请选择有效的本机推理模式。')
  if (wanAttention !== undefined && !isWanAttention(wanAttention)) throw Error('请选择有效的 Wan 注意力。')
  if (reuseWorkers !== undefined && typeof reuseWorkers !== 'boolean')
    throw Error('请确认是否复用本机音视频组件。')
  if (localEngine !== undefined && !isLocalEngine(localEngine)) throw Error('请选择有效的本机生成引擎。')
  if (postBackend !== undefined && !isPostBackend(postBackend)) throw Error('请选择有效的后期推理引擎。')
  return {
    ...(comfyProfile && { comfyProfile }),
    ...(wanAttention && { wanAttention }),
    ...(reuseWorkers !== undefined && { reuseWorkers }),
    ...(localEngine && { localEngine }),
    ...(postBackend && { postBackend }),
  }
}

export function planWanAttention(
  service: ComfyModelStatus,
  managed: ComfyStatus['managed'],
  choice: WanAttention | undefined,
  large: boolean,
  ratio: string,
  seconds: number,
  resolution?: string,
) {
  const profile = managed && managed.port === service.port ? managed.profile : undefined
  const requested = chosenAttention(profile, choice)
  const backend = wanBackend(requested, service.attention, large, ratio, seconds, resolution)
  const reason =
    requested === backend || requested === 'native'
      ? ''
      : service.attention?.[requested]
        ? '序列较短'
        : '服务不支持所选加速'
  return { backend, reason }
}
