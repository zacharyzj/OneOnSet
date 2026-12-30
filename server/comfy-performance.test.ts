import assert from 'node:assert/strict'
import { test } from 'node:test'
import { comfyArgs, restartComfy } from './comfy-service.ts'
import { ComfyMemory, idleComfyQueue } from './comfy-memory.ts'
import { renderLocal, renderWhenIdle } from './local-render.ts'
import { wanWorkflow, wan14Model, type Graph } from './comfy-workflow.ts'
import { wanCapabilities, withWanAttention } from './wan-attention.ts'
import {
  defaultComfyProfile,
  planWanAttention,
  readComfyPreferences,
  wanBackend,
  type ComfyProfile,
} from '../src/comfyPerformance.ts'

const signal = new AbortController().signal
const shot = { prompt: '湖上的帆船', seed: 2231, ratio: '16:9', seconds: 3 }
const gpu = 'cuda:0 NVIDIA GeForce RTX 4080 : cudaMallocAsync'
const capabilities = { int8: true, sol: true }

test('普通模式恢复 GPU 文本编码，低显存与 S2V 保持原参数及隔离选项', () => {
  const args = (profile: ComfyProfile, sound = false) => comfyArgs('test-comfy', 8188, sound, profile)
  const balanced = args('balanced')
  const fast = args('performance')
  const low = args('low')
  const sound = args('performance', true)
  assert.equal(defaultComfyProfile, 'balanced')
  assert.deepEqual(comfyArgs('test-comfy'), balanced)
  assert.deepEqual(sound, args('low', true))
  assert.deepEqual(sound, args('balanced', true))
  for (const list of [balanced, fast, low, sound]) {
    assert.equal(list[list.indexOf('--listen') + 1], '127.0.0.1')
    for (const flag of ['--offline', '--disable-all-custom-nodes', '--disable-metadata'])
      assert.ok(list.includes(flag))
    assert.equal(list[list.indexOf('--reserve-vram') + 1], list === sound ? '4.5' : '1.5')
    assert.equal(list.includes('--disable-cuda-malloc'), list === sound)
    for (const flag of ['--lowvram', '--cache-none'])
      assert.equal(list.includes(flag), list === low || list === sound)
    for (const flag of ['--disable-dynamic-vram', '--disable-async-offload', '--disable-pinned-memory'])
      assert.equal(list.includes(flag), list !== fast)
    assert.ok(!list.includes('--cache-lru') && !list.includes('--cache-classic'))
    assert.ok(!list.includes('--gpu-only'))
  }
  assert.throws(() => args('--cpu' as ComfyProfile), /推理模式/)
})

test('设置仅接受固定枚举，拒绝给启动参数或节点注入任意值', () => {
  assert.deepEqual(readComfyPreferences({ model: 'x' }), {})
  const prefs = { comfyProfile: 'low', wanAttention: 'int8' }
  assert.deepEqual(readComfyPreferences({ ...prefs, apiKey: 'x', extra: true }), prefs)
  for (const value of ['constructor', '__proto__', 'toString', '--gpu-only', null, false, ['auto'], 1]) {
    assert.throws(() => readComfyPreferences({ comfyProfile: value }), /推理模式/)
    assert.throws(() => readComfyPreferences({ wanAttention: value }), /注意力/)
  }
})

test('按目标服务探测 CUDA 和节点可选值，兼容两种 Comfy 组合框', () => {
  const base = { model: ['MODEL'] }
  const sparse = {
    ...base,
    selection: [
      'COMFY_DYNAMICCOMBO_V3',
      { options: [{ key: 'sol-attn', inputs: { required: { tau: ['FLOAT'] } } }] },
    ],
    start_percent: ['FLOAT'],
    end_percent: ['FLOAT'],
    dense_blocks: ['STRING'],
    min_tokens: ['INT'],
    extra_tokens: ['INT'],
    sink_conditioning: ['COMBO', { options: ['exact_kv_and_rows'] }],
    verbose: ['BOOLEAN'],
  }
  const info = (attention: unknown[]) => ({
    ModelAttentionBackend: { input: { required: { ...base, attention } } },
    BlockSparseAttention: { input: { required: sparse } },
  })
  const supported = ['pytorch attention', 'comfy kitchen attention']
  assert.deepEqual(wanCapabilities(info([supported]), gpu), capabilities)
  assert.deepEqual(wanCapabilities(info(['COMBO', { options: supported }]), gpu), capabilities)
  assert.deepEqual(wanCapabilities(info([supported]), 'CPU'), { int8: false, sol: false })
  assert.deepEqual(wanCapabilities(info([['pytorch attention']]), gpu), { int8: false, sol: true })
  assert.deepEqual(wanCapabilities({}, gpu), { int8: false, sol: false })
  sparse.selection = ['COMFY_DYNAMICCOMBO_V3', { options: [] }]
  assert.equal(wanCapabilities(info([supported]), gpu).sol, false)
})

test('随模式取实际运行的端口和档位，短序列或缺能力回退，并保留手动原生覆盖', () => {
  const service = { ready: true, port: 8188, detail: '', attention: capabilities }
  const fast = { port: 8188, profile: 'performance' as const }
  const plan = (choice?: 'native' | 'sol' | 'int8', port = 8188) =>
    planWanAttention(service, { ...fast, port }, choice, false, '16:9', 3)
  assert.deepEqual(plan(), { backend: 'int8', reason: '' })
  assert.equal(plan('native').backend, 'native')
  assert.equal(plan(undefined, 8000).backend, 'native')
  assert.equal(plan('int8', 8000).backend, 'int8')
  assert.deepEqual(plan('sol'), { backend: 'native', reason: '序列较短' })
  assert.match(
    planWanAttention({ ...service, attention: undefined }, fast, 'sol', true, '16:9', 3).reason,
    /不支持/,
  )
  assert.equal(wanBackend('sol', capabilities, false, '16:9', 3, '720p'), 'sol')
  assert.equal(wanBackend('sol', capabilities, false, '9:16', 3, '720p'), 'sol')
  assert.equal(wanBackend('sol', capabilities, false, '1:1', 3, '720p'), 'native')
  assert.equal(wanBackend('sol', capabilities, false, '16:9', 5), 'sol')
  assert.equal(wanBackend('sol', capabilities, true, '16:9', 3), 'sol')
  assert.equal(wanBackend('int8', undefined, false, '16:9', 3), 'native')
})

test('5B、A14B 双阶段、首尾帧、四步 LoRA 只替换模型输入，采样轨迹和步数不变', () => {
  for (const args of [
    shot,
    { ...shot, image: 'a.png' },
    ...[false, true].map((lightx2v) => ({
      ...shot,
      image: 'a.png',
      endImage: 'b.png',
      model: wan14Model,
      lightx2v,
    })),
  ]) {
    const raw = wanWorkflow(args)
    const before = structuredClone(raw)
    assert.equal(withWanAttention(raw, 'native'), raw)
    for (const mode of ['int8', 'sol'] as const) {
      const graph = withWanAttention(raw, mode)
      const restored = structuredClone(graph)
      for (const [sample, patch] of [
        ['9', '31'],
        ['17', '32'],
      ]) {
        if (!raw[sample]) {
          assert.equal(graph[patch], undefined)
          continue
        }
        assert.deepEqual(graph[sample].inputs.model, [patch, 0])
        assert.deepEqual(graph[patch].inputs.model, raw[sample].inputs.model)
        if (mode === 'int8') assert.equal(graph[patch].inputs.attention, 'comfy kitchen attention')
        else {
          assert.equal(graph[patch].inputs.selection, 'sol-attn')
          assert.equal(graph[patch].inputs['selection.tau'], 1.3)
          assert.equal(graph[patch].inputs.min_tokens, 12288)
        }
        restored[sample].inputs.model = restored[patch].inputs.model
        delete restored[patch]
      }
      assert.deepEqual(restored, before)
      assert.deepEqual(raw, before)
    }
  }
  for (const class_type of ['MiniMaxH3AddGuide', 'WanSoundImageToVideo']) {
    const foreign: Graph = { '8': { class_type, inputs: {} } }
    assert.throws(() => withWanAttention(foreign, 'int8'), /仅适用/)
  }
})

test('跨进程按需卸载一次，队列忙、网络故障、卸载失败时保留重试机会', async (t) => {
  const memory = new ComfyMemory()
  const calls: string[] = []
  let response: unknown = { queue_running: [{}], queue_pending: [] }
  let freeStatus = 500
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(new URL(url).pathname)
    assert.equal(init.redirect, 'error')
    if (url.endsWith('/queue')) {
      if (response === null) throw Error('unreachable')
      return Response.json(response)
    }
    assert.equal(url, 'http://127.0.0.1:8188/free')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(String(init.body)), { unload_models: true, free_memory: true })
    return new Response('', { status: freeStatus })
  })
  await memory.release(8188)
  assert.deepEqual(calls, [])
  memory.used()
  for (response of [response, { queue_running: [], queue_pending: [{}] }, {}, null])
    await memory.release(8188)
  assert.deepEqual(calls, Array(4).fill('/queue'))
  response = { queue_running: [], queue_pending: [] }
  assert.equal(await idleComfyQueue(8188, signal), true)
  assert.equal(await memory.release(8188), 'failed')
  freeStatus = 200
  assert.equal(await memory.release(8188), 'requested')
  assert.equal(await memory.release(8188), 'empty')
  assert.equal(calls.filter((path) => path === '/free').length, 2)
  memory.used()
  const stale = memory.release(8188)
  memory.used()
  await stale
  assert.equal(calls.filter((path) => path === '/free').length, 2)
  await memory.release(8188)
  assert.equal(calls.filter((path) => path === '/free').length, 3)
})

test('工作室有渲染或排队任务就拒绝切换，取消后能恢复，外部进程不可重启', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  const rendering = renderLocal(signal, () => gate)
  const queued = renderLocal(AbortSignal.abort(), async () => assert.fail())
  const cancelled = assert.rejects(queued, /abort/i)
  await assert.rejects(
    renderWhenIdle(signal, async () => assert.fail()),
    /正在生成/,
  )
  finish()
  await Promise.all([rendering, cancelled])
  assert.equal(await renderWhenIdle(signal, async () => 42), 42)
  await assert.rejects(restartComfy('performance', signal), /工作室启动/)
})
