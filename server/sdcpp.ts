import { mkdir, mkdtemp, lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { componentRoot } from './component-root.ts'
import { gpuResident } from './resident-worker.ts'
import { releaseManagedModels } from './comfy-service.ts'
import { releaseManagedH3 } from './h3-service.ts'
import { sdInstalled, sdMemory, invokeSd, trtStatus, type GPUInfo } from './sdcpp-runtime.ts'
import {
  hasSdWeights,
  hasSdEncoder,
  sdPlan,
  sdBudget,
  sdCompatible,
  sdLabels,
  type SdInput,
  type SdModel,
} from './sdcpp-workflow.ts'
import { sdVersion } from './sdcpp-pins.ts'
import type { Observer } from './local-video.ts'
import type { ComfyPreferences, ComfyProfile } from '../src/comfyPerformance.ts'
import { wanModel, wan14Model } from '../src/media.ts'
import type { ComfyModelStatus, ComfyStatus } from '../src/types.ts'

type Plan = ReturnType<typeof sdPlan>
type ImageContext = { key: 'klein' | 'zimage'; profile: ComfyProfile; gpu: GPUInfo }

export function sdImageKey(model: unknown, pref: ComfyPreferences): ImageContext['key'] | undefined {
  if (!pref.localEngine || pref.localEngine === 'comfy' || pref.reuseWorkers === false) return
  if (model === 'flux-2-klein-4b') return 'klein'
  if (model === 'z-image-turbo') return 'zimage'
}

let last: string | undefined
const unavailable = '本机 C++ 引擎不可用，请运行 npm run local:sdcpp 并检查本机模型。'
const limited = '本机内存或显存余量不足，请先释放模型缓存。'
// Conservative budgets for the measured per-stage peaks. Keep room for the
// decoder, staging buffers and the desktop. Explicit selection also allows
// lower budgets (the CLI may then move more weights into system memory).
const budgets: Record<SdModel, { minimum: number; automatic: number; ram: number }> = {
  'flux-2-klein-4b': { minimum: 5, automatic: 9, ram: 9 },
  'z-image-turbo': { minimum: 6, automatic: 10, ram: 11 },
  [wanModel.id]: { minimum: 6, automatic: 11, ram: 13 },
  [wan14Model.id]: { minimum: 7, automatic: 10, ram: 17 },
}
const canUse = (gpu: GPUInfo, id: SdModel, profile: ComfyProfile, manual: boolean) => {
  try {
    const { vram, ram } = sdBudget(gpu, profile)
    const { minimum, automatic, ram: need } = budgets[id]
    return vram >= (manual ? minimum : automatic) && ram >= need
  } catch {
    return false
  }
}

// Automatic policy is intentionally conservative. Prefer warmed, matching
// ComfyUI workflows and the original sampler when they are available.
export function useCpp(pref: ComfyPreferences, id: SdModel, comfy: boolean, gpu: GPUInfo | undefined) {
  if (
    !gpu ||
    !Object.hasOwn(sdLabels, id) ||
    pref.localEngine === 'comfy' ||
    !canUse(gpu, id, pref.comfyProfile ?? 'balanced', pref.localEngine === 'sdcpp')
  )
    return false
  return pref.localEngine === 'sdcpp' || !comfy
}

export async function accelerationStatus(comfy: ComfyStatus, pref: ComfyPreferences) {
  const ok = await sdInstalled()
  const gpu = ok ? (gpuResident.imageMemory() ?? (await sdMemory())) : undefined
  const ids = (Object.keys(sdLabels) as SdModel[]).filter((id) => gpu && hasSdWeights(id))
  const candidates = ids.filter((id) => useCpp(pref, id, false, gpu))
  const names = ids.map((id) => sdLabels[id]).join('、')
  const waiting = ids
    .filter((id) => !candidates.includes(id))
    .map((id) => sdLabels[id])
    .join('、')
  const detail = !ok
    ? '在组件目录运行 npm run local:sdcpp 安装。'
    : !gpu
      ? '未检测到可用的 NVIDIA 显卡。'
      : !ids.length
        ? '未找到兼容的本机权重。'
        : '已检测 ' +
          names +
          '。' +
          (waiting && pref.localEngine !== 'comfy' ? waiting + ' 的当前内存或显存预算不足。' : '') +
          'S2V、H3 和尾帧引导保留 ComfyUI。'
  const encoder =
    ok && gpu && !hasSdEncoder()
      ? ' C++ 生图缺少兼容编码器，可按需运行 npm run local:sdcpp -- --encoder（约 8.04 GB）。'
      : ''
  const hint =
    waiting && pref.localEngine !== 'comfy' && gpuResident.status()
      ? ' 可在空闲时释放常驻组件，再刷新状态。'
      : ''
  const state = {
    sdcpp: { ready: !!ids.length, detail: detail + encoder + hint },
    tensorrt: trtStatus(),
    last,
  }
  const result: ComfyStatus = { ...comfy, images: { ...comfy.images }, videos: { ...comfy.videos } }
  const select = (id: SdModel, current: ComfyModelStatus | undefined) => {
    if (!useCpp(pref, id, !!current?.ready, gpu)) return current
    return {
      ...current,
      ready: true,
      engine: 'sdcpp' as const,
      ...(id === wan14Model.id && { firstLast: !!current?.ready && current.firstLast !== false }),
      detail: 'stable-diffusion.cpp · CUDA · ' + sdLabels[id] + (id === wanModel.id ? ' · Euler' : ''),
    }
  }
  for (const id of ids) {
    if (id === wan14Model.id || id === wanModel.id) {
      result.videos![id] = select(id, comfy.videos?.[id])
      if (id === wan14Model.id && hasSdWeights(id, true)) result.lightx2v = select(id, comfy.lightx2v)
    } else result.images![id] = select(id, comfy.images?.[id])
  }
  return { state, comfy: result }
}

function checkedRef(frame: Plan['refs'][number]) {
  if (
    !/^image\/(png|jpeg|webp)$/.test(frame.mime_type) ||
    !frame.data ||
    frame.data.length > 16 * 1024 * 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)
  )
    throw Error('请使用有效的 PNG、JPEG 或 WebP 图片。')
  return Buffer.from(frame.data, 'base64')
}

export async function runSd(plan: Plan, signal: AbortSignal, observer?: Observer, context?: ImageContext) {
  signal.throwIfAborted()
  const dir = join(componentRoot, '.local', 'jobs')
  await mkdir(dir, { recursive: true })
  if ((await realpath(dir)) !== dir) throw Error('本机任务目录无效。')
  const job = await mkdtemp(join(dir, 'sdcpp-'))
  try {
    const { recipe, refs, image } = plan
    const { w, h, sw, sh, frames, fps } = recipe
    const mediaArgs = [fps, sw, sh, w, h].map(String)
    for (const [index, ref] of refs.entries())
      await writeFile(join(job, 'source' + index), checkedRef(ref), { flag: 'wx' })
    if (refs.length) await invokeSd('prepare', [String(refs.length), ...mediaArgs], job, signal)
    await writeFile(join(job, 'prompt.txt'), plan.prompt, { flag: 'wx' })
    if (!image) await writeFile(join(job, 'negative.txt'), plan.negative, { flag: 'wx' })
    signal.throwIfAborted()
    observer?.local?.(recipe, {
      engine: 'sdcpp',
      engineVersion: sdVersion,
      sampler: recipe.sampler,
      steps: recipe.steps,
    })
    if (image && context) {
      const { key, profile, gpu } = context
      if (!(await sdInstalled())) throw Error(unavailable)
      const result = await gpuResident.run(
        key,
        { job: basename(job), seed: recipe.seed, w, h, refs: refs.length, ...sdBudget(gpu, profile) },
        signal,
        { cpp: { profile, gpu } },
      )
      if (!result.ok) throw Error(result.detail || '本机 C++ 生图进程未完成。')
    } else await invokeSd('generate', plan.args, job, signal)
    if (!image) await invokeSd('encode', [String(frames), ...mediaArgs], job, signal)
    const output = join(job, image ? 'output.png' : 'output.mp4')
    const st = await lstat(output)
    if (!st.isFile() || st.size < 64 || st.size > 128 * 1024 ** 2 || (await realpath(output)) !== output)
      throw Error('C++ 引擎没有生成有效的本机文件。')
    const data = await readFile(output, { signal })
    if (
      image
        ? data.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
          data.readUInt32BE(16) !== w ||
          data.readUInt32BE(20) !== h
        : data.toString('ascii', 4, 8) !== 'ftyp'
    )
      throw Error('C++ 引擎返回的格式或尺寸错误。')
    return data
  } finally {
    await rm(job, { recursive: true, force: true, maxRetries: 4 })
  }
}

export async function alternative(
  input: SdInput,
  seed: number,
  pref: ComfyPreferences | undefined,
  comfy: boolean,
  signal: AbortSignal,
  observer?: Observer,
) {
  signal.throwIfAborted()
  if (!pref?.localEngine) return
  const id = (input.model || wanModel.id) as SdModel
  const label = Object.hasOwn(sdLabels, id) ? sdLabels[id] : '专用工作流'
  const fallback = async (reason: string) => {
    await gpuResident.release()
    signal.throwIfAborted()
    last = label + (comfy ? ' · ComfyUI' : ' · 未就绪') + (reason ? ' · ' + reason : '')
    if (!comfy && reason) throw Error(reason + ' 请检查本机引擎或启动 ComfyUI。')
    return undefined
  }
  if (pref.localEngine === 'comfy' || (pref.localEngine === 'auto' && comfy)) return fallback('')
  if (!sdCompatible(input)) return fallback(pref.localEngine === 'sdcpp' ? '当前条件需要 ComfyUI。' : '')
  if (!hasSdWeights(id, 'lightx2v' in input && !!input.lightx2v) || !(await sdInstalled()))
    return fallback(pref.localEngine === 'sdcpp' ? unavailable : '')
  signal.throwIfAborted()
  const profile = pref.comfyProfile ?? 'balanced'
  const key =
    'refs' in input &&
    ['resident_worker.py', 'sdcpp_images.py'].every((file) =>
      existsSync(join(componentRoot, 'scripts', file)),
    )
      ? sdImageKey(id, pref)
      : undefined
  // Memory already owned by this same context is available to the next image.
  // On any model/profile change, unload first and take a fresh reading.
  const saved = key && gpuResident.capabilities(key)?.cpp
  const cached = saved?.profile === profile ? saved.gpu : undefined
  if (!cached) {
    await gpuResident.release()
    await Promise.all([releaseManagedModels(), releaseManagedH3()])
  }
  const gpu = cached ?? (await sdMemory())
  signal.throwIfAborted()
  if (!gpu || !useCpp(pref, id, comfy, gpu)) return fallback(limited)
  const plan = sdPlan(input, seed, sdBudget(gpu, profile))
  let mode = plan.image ? ' · 单次' : ''
  try {
    let result: Buffer
    if (key) {
      try {
        result = await runSd(plan, signal, observer, { key, profile, gpu })
        mode = cached ? ' · 复用' : ' · 常驻'
      } catch {
        signal.throwIfAborted()
        await gpuResident.release()
        // Older component directories may only have the CLI. Use a fresh
        // private job directory and the same seed before changing engines.
        result = await runSd(plan, signal, observer)
        mode = ' · 已回退单次'
      }
    } else result = await runSd(plan, signal, observer)
    last =
      label + ' · stable-diffusion.cpp' + mode + ' · ' + plan.recipe.steps + ' 步 · ' + plan.recipe.sampler
    return result
  } catch (error) {
    // Never retry a cancellation or a timed-out job, and never send local
    // material to a network provider as a fallback.
    signal.throwIfAborted()
    if (!comfy) {
      last = label + ' · stable-diffusion.cpp 未完成'
      throw error
    }
    return fallback('C++ 路径未完成，已回退。')
  }
}
