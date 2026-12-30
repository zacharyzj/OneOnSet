import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
import { ResidentSlot, type ResidentKey } from './resident-worker.ts'
import {
  localWorkerStatus,
  releaseLocalWorkers,
  renderCPU,
  renderLocal,
  renderWhenIdle,
} from './local-render.ts'

const signal = new AbortController().signal
const script = String.raw`
let seq=0
require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const [id,...parts]=line.split(' ')
 const req=JSON.parse(parts.join(' '))
 if(req.crash)process.exit(2)
 if(req.hold)return
 if(req.noise)console.log("irrelevant")
 const result={id:+id+(req.wrong?1:0),ok:!req.bad,detail:String(++seq)}
 console.log("ONEONSET/1 "+JSON.stringify(result))
})
`
function fake(idle = 30000) {
  const children: ChildProcess[] = []
  const keys: ResidentKey[] = []
  const slot = new ResidentSlot(idle, (key) => {
    assert.ok(
      children.every((c) => c.exitCode !== null || c.signalCode !== null),
      'previous worker still running',
    )
    const c = spawn(process.execPath, ['-e', script], { windowsHide: true, stdio: 'pipe' })
    children.push(c)
    keys.push(key)
    return c
  })
  return { slot, keys, children }
}

test('CPU 与 GPU 各自串行，取消排队和任务失败互不阻塞，忙碌时拒绝回收', async () => {
  let unlock!: () => void
  const hold = new Promise<void>((r) => {
    unlock = r
  })
  const events: string[] = []
  const reject = new AbortController()
  const a = renderLocal(signal, async () => {
    events.push('gpu start')
    await hold
    events.push('gpu end')
  })
  const b = renderCPU(signal, async () => {
    events.push('cpu start')
    await pause(15)
    events.push('cpu end')
    throw Error('cpu')
  })
  const cancelled = renderCPU(reject.signal, async () => events.push('bad'))
  const last = renderCPU(signal, async () => events.push('cpu last'))
  const all = Promise.allSettled([b, cancelled, last])
  reject.abort()
  try {
    await assert.rejects(releaseLocalWorkers(), /正在生成/)
    await assert.rejects(
      renderWhenIdle(signal, async () => {}),
      /正在生成/,
    )
    const results = await all
    assert.deepEqual(
      results.map((r) => r.status),
      ['rejected', 'rejected', 'fulfilled'],
    )
    assert.deepEqual(events, ['gpu start', 'cpu start', 'cpu end', 'cpu last'])
    assert.equal(localWorkerStatus().gpuQueue, 1)
    assert.equal(localWorkerStatus().cpuQueue, 0)
  } finally {
    unlock()
    await a
  }
  assert.equal(events.at(-1), 'gpu end')
  await releaseLocalWorkers()
})

test('常驻组件按模型复用，切换前退出，异常协议与崩溃均可恢复', async (t) => {
  const { slot, keys } = fake()
  t.after(() => slot.shutdown())
  const caps = { ready: true, resident: 1 }
  assert.equal((await slot.run('qwen', { text: 'two lines\n你好', noise: true }, signal, caps)).detail, '1')
  assert.equal(slot.capabilities('qwen'), caps)
  assert.equal(slot.capabilities('design'), undefined)
  assert.equal((await slot.run('qwen', {}, signal)).detail, '2')
  assert.equal(slot.status()?.model, 'Qwen3-TTS 0.6B')
  assert.equal((await slot.run('design', {}, signal)).detail, '1')
  assert.equal(slot.capabilities('qwen'), undefined)
  assert.equal((await slot.run('design', { bad: true }, signal)).ok, false)
  assert.equal(slot.status(), undefined)
  for (const mode of ['wrong', 'crash']) {
    await assert.rejects(slot.run('clone', { [mode]: true }, signal), /异常退出/)
    assert.equal(slot.status(), undefined)
  }
  assert.equal((await slot.run('latent', {}, signal)).detail, '1')
  await Promise.all([slot.release(), slot.release()])
  assert.deepEqual(keys, ['qwen', 'design', 'clone', 'clone', 'latent'])
})

test('C++ 生图显存预算只关联成功的原进程，状态不暴露内部参数', async (t) => {
  const { slot, keys } = fake()
  t.after(() => slot.shutdown())
  const gpu = { total: 16, free: 13, availableRAM: 34, arch: 8.9 }
  await slot.run('klein', {}, signal, { cpp: { profile: 'balanced', gpu } })
  assert.equal(slot.imageMemory(), gpu)
  assert.deepEqual(slot.status(), { model: 'Klein · C++', busy: false, idleSeconds: 30 })
  await slot.release('klein')
  assert.equal(slot.capabilities('klein')?.cpp?.profile, 'balanced')
  assert.equal(slot.capabilities('zimage'), undefined)
  await slot.release('zimage')
  assert.equal(slot.imageMemory(), undefined)
  assert.equal((await slot.run('zimage', { bad: true }, signal, { cpp: { profile: 'low', gpu } })).ok, false)
  assert.equal(slot.imageMemory(), undefined)
  assert.deepEqual(keys, ['klein', 'zimage'])
})

test('超时自动退出，生成期间不释放，主动取消等待退出后再启动', async (t) => {
  const { slot, children } = fake(60)
  t.after(() => slot.shutdown())
  const controller = new AbortController()
  const job = slot.run('music', { hold: true }, controller.signal)
  await pause(150)
  assert.equal(slot.status()?.busy, true)
  await assert.rejects(slot.release(), /正在生成/)
  controller.abort(Error('取消本项'))
  await assert.rejects(job, /取消本项/)
  assert.equal(slot.status(), undefined)
  await slot.run('music', {}, signal)
  for (let i = 0; i < 100 && children[1].exitCode === null; i++) await pause(25)
  assert.equal(children[1].exitCode, 0)
  assert.equal(slot.status(), undefined)
})
