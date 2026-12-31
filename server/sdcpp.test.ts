import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { wan14Model, wanModel, wanSoundModel, h3Model } from '../src/media.ts'
import { readComfyPreferences } from '../src/comfyPerformance.ts'
import { sdPlan, sdBudget, sdCompatible } from './sdcpp-workflow.ts'
import { alternative, sdImageKey, useCpp } from './sdcpp.ts'
import { runtimeStamp, verifyRuntime } from './sdcpp-runtime.ts'

const gpu = { total: 16, free: 14.75, availableRAM: 42, arch: 8.9 }
const prompt = '窗边的小猫\n--output fake.png'
const budget = sdBudget(gpu, 'balanced')
const frame = { mime_type: 'image/png', data: 'REDACTED' }
const base = { model: wanModel.id, ratio: '16:9', seconds: 3, prompt, frame }
const ac = new AbortController()
const signal = ac.signal

test('引擎只接受公开选项，调用者无法指定二进制、权重或推理参数', () => {
  assert.deepEqual(
    readComfyPreferences({
      postBackend: 'native',
      localEngine: 'comfy',
      reuseWorkers: false,
      cli: 'evil',
      path: 'evil',
    }),
    { postBackend: 'native', localEngine: 'comfy', reuseWorkers: false },
  )
  for (const bad of [{ localEngine: 'constructor' }, { postBackend: 'custom' }, { reuseWorkers: 1 }])
    assert.throws(() => readComfyPreferences(bad))
  for (const value of ['<lora:unknown:1>', '< Lora:|high_noise|aaa:1>', 'xxx\0bad', ' '])
    assert.equal(sdCompatible({ ...base, prompt: value }), false)
  assert.equal(sdCompatible({ ...base, model: '__proto__' }), false)
  const plan = sdPlan({ ...base, model: wan14Model.id, lightx2v: true }, 123, budget)
  assert.ok(!plan.args.includes(prompt) && !plan.args.includes('fake.png'))
  assert.deepEqual(
    plan.args.filter((x) => x === '--output'),
    ['--output'],
  )
  assert.ok(plan.args.includes('frame_%03d.png') && plan.args.includes('negative.txt'))
  assert.equal(plan.prompt.match(/<lora:/g)?.length, 2)
  assert.match(plan.prompt, /\|high_noise\|wan2\.2_i2v_lightx2v_4steps_lora_v1_high_noise/)
  assert.doesNotMatch(JSON.stringify(plan.recipe), /REDACTED|fake\.png|\\|\.local|safetensors|gguf/)
})

test('Wan 采样网格、专家步数、时长和画幅按项目约定生成，禁用无法等价转换的控制项', () => {
  const five = sdPlan(base, 65535, budget)
  const fourteen = { ...base, model: wan14Model.id }
  const quick = sdPlan({ ...fourteen, lightx2v: true }, 123, budget)
  assert.deepEqual(
    [
      five.recipe.sw,
      five.recipe.sh,
      five.recipe.w,
      five.recipe.h,
      five.recipe.frames,
      five.recipe.fps,
      five.recipe.steps,
      five.recipe.cfg,
    ],
    [864, 480, 854, 480, 72, 24, 30, 4],
  )
  assert.deepEqual(
    [
      quick.recipe.sw,
      quick.recipe.sh,
      quick.recipe.w,
      quick.recipe.h,
      quick.recipe.frames,
      quick.recipe.fps,
      quick.recipe.steps,
      quick.recipe.cfg,
    ],
    [832, 480, 854, 480, 48, 16, 4, 1],
  )
  assert.equal(quick.args[quick.args.indexOf('--video-frames') + 1], '49')
  assert.equal(quick.args[quick.args.indexOf('--steps') + 1], '2')
  assert.equal(quick.args[quick.args.indexOf('--high-noise-steps') + 1], '2')
  const full = sdPlan({ ...fourteen, ratio: '9:16', resolution: '720p', seconds: 5 }, 0, budget)
  assert.deepEqual(
    [full.recipe.steps, full.recipe.fps, full.recipe.w, full.recipe.h, full.recipe.frames],
    [20, 16, 720, 1280, 80],
  )
  assert.equal(full.args.includes('--lora-model-dir'), false)
  assert.throws(() => sdPlan({ ...base, ratio: 'constructor' }, 0, budget))
  assert.throws(() => sdPlan({ ...base, seconds: 1.5 }, 0, budget))
  assert.throws(() => sdPlan({ ...base, resolution: '4K' }, 0, budget))
  for (const job of [
    { ...fourteen, endFrame: frame },
    { ...fourteen, frame: undefined },
    { ...base, lightx2v: true },
    { ...fourteen, lowNoiseStrength: 0.5 },
    { ...base, h3Speech: 'bad' },
    { ...base, model: undefined },
    { ...base, model: h3Model.id },
    { ...base, model: wanSoundModel.id },
  ]) {
    assert.equal(sdCompatible(job), false)
    assert.throws(() => sdPlan(job, 0, budget), /ComfyUI/)
  }
})

test('C++ 只在启用复用且模型匹配时保留图片常驻进程', () => {
  assert.equal(sdImageKey('flux-2-klein-4b', { localEngine: 'auto' }), 'klein')
  assert.equal(sdImageKey('z-image-turbo', { localEngine: 'sdcpp' }), 'zimage')
  for (const other of [wanModel.id, 'klein', 'constructor', {}, undefined])
    assert.equal(sdImageKey(other, { localEngine: 'sdcpp' }), undefined)
  for (const localEngine of ['auto', 'sdcpp'] as const)
    assert.equal(sdImageKey('flux-2-klein-4b', { localEngine, reuseWorkers: false }), undefined)
  assert.equal(sdImageKey('z-image-turbo', { localEngine: 'comfy' }), undefined)
})

test('Klein 与 Z-Image 复用原画幅、步数、参考图上限，只在本机准备素材', () => {
  const klein = { model: 'flux-2-klein-4b' as const, prompt, ratio: '16:9', refs: [frame, frame] }
  const z = { ...klein, model: 'z-image-turbo' as const, refs: [] }
  assert.ok(!sdCompatible({ ...klein, refs: [frame, frame, frame] }))
  assert.ok(!sdCompatible({ ...z, refs: [frame] }))
  const a = sdPlan(klein, 0, budget)
  const b = sdPlan(z, 0, budget)
  assert.equal(a.args.filter((s) => s === '--ref-image').length, 2)
  assert.deepEqual(
    [a.recipe.steps, a.recipe.w, a.recipe.h, b.recipe.steps, b.recipe.w, b.recipe.h],
    [4, 1280, 720, 8, 1280, 720],
  )
  assert.ok(a.args.some((s) => s.endsWith('qwen_3_4b.safetensors')))
  assert.equal(a.args.includes('REDACTED'), false)
  assert.equal(b.args.includes('--ref-image'), false)
  assert.throws(() => sdPlan(z, -1, budget))
})

test('设备预算、原生优先和回退不需要访问云端', async () => {
  assert.deepEqual(budget, { vram: 11, ram: 28 })
  assert.equal(sdBudget(gpu, 'low').vram, 7.5)
  assert.equal(sdBudget({ ...gpu, free: 10.2 }, 'performance').vram, 8.5)
  assert.throws(() => sdBudget({ ...gpu, free: 5 }, 'low'))
  assert.equal(useCpp({ localEngine: 'comfy' }, wanModel.id, false, gpu), false)
  assert.equal(useCpp({ localEngine: 'auto' }, wanModel.id, true, gpu), false)
  assert.equal(useCpp({ localEngine: 'auto' }, 'flux-2-klein-4b', false, gpu), true)
  assert.equal(useCpp({ localEngine: 'sdcpp' }, wanModel.id, true, gpu), true)
  assert.equal(useCpp({ localEngine: 'sdcpp' }, wan14Model.id, true, { ...gpu, free: 6 }), false)
  assert.equal(useCpp({ localEngine: 'sdcpp' }, wanModel.id, true, undefined), false)
  const busy = { ...gpu, free: 9.75 }
  assert.equal(useCpp({ localEngine: 'auto' }, wan14Model.id, false, busy), false)
  assert.equal(useCpp({ localEngine: 'sdcpp' }, wan14Model.id, false, busy), true)
  assert.equal(useCpp({ localEngine: 'auto' }, wanModel.id, false, { ...gpu, availableRAM: 10 }), false)
  assert.equal(useCpp({ localEngine: 'auto', comfyProfile: 'low' }, 'z-image-turbo', false, gpu), false)
  const cancelled = AbortSignal.abort(Error('已停止'))
  await assert.rejects(alternative(base, 1, { localEngine: 'sdcpp' }, true, cancelled), /已停止/)
  const end = { ...base, model: wan14Model.id, endFrame: frame }
  assert.equal(await alternative(end, 1, { localEngine: 'sdcpp' }, true, signal), undefined)
  await assert.rejects(alternative(end, 1, { localEngine: 'sdcpp' }, false, signal), /ComfyUI/)
  assert.equal(await alternative(base, 1, undefined, true, signal), undefined)
})

test('启动前检查完整的 C++ 文件集合、哈希和变更，无关附加动态库使引擎失效', async (t) => {
  const dir = await mkdtemp(join(process.cwd(), '.muxu-cpp-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pins = { 'sd-cli.exe': [3, createHash('sha256').update('abc').digest('hex')] as const }
  const binary = join(dir, 'sd-cli.exe')
  await writeFile(binary, 'abc')
  const stamp = runtimeStamp(dir, pins)
  await verifyRuntime(dir, stamp, pins)
  await writeFile(binary, 'xyz')
  await assert.rejects(verifyRuntime(dir, runtimeStamp(dir, pins), pins), /校验/)
  await writeFile(join(dir, 'other.dLl'), 'xxx')
  assert.throws(() => runtimeStamp(dir, pins), /动态库/)
})
