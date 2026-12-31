import { test, expect, type Page } from '@playwright/test'
import type { Connections } from '../src/api.ts'
import type { ComfyStatus } from '../src/types.ts'

async function setup(page: Page, managed?: ComfyStatus['managed'], running = true, accelerated = false) {
  const comfyui: ComfyStatus = {
    ready: running,
    canStart: !running,
    port: running ? 8188 : undefined,
    detail: running ? '已就绪' : '待启动',
    managed,
    memory: running
      ? { port: 8188, vramFree: 7 * 2 ** 30, vramTotal: 16 * 2 ** 30, ramFree: 11 * 2 ** 30 }
      : undefined,
  }
  const offline = { ready: false, detail: '未连接' }
  const state: Connections = {
    providers: { codex: offline, deepseek: offline, gemini: offline },
    keys: { gemini: false, deepseek: false },
    models: {},
    comfyProfile: 'balanced',
    wanAttention: 'auto',
    media: { comfyui },
  }
  const changes: Record<string, unknown>[] = []
  const launches: Record<string, unknown>[] = []
  if (accelerated) {
    state.workers = {
      cpu: { model: 'Kokoro', idleSeconds: 60, busy: false },
      cpuQueue: 0,
      gpuQueue: 0,
      gpu: undefined,
    }
    state.acceleration = {
      sdcpp: { ready: true, detail: '已检测 Klein、Z-Image、Wan 5B、A14B。' },
      tensorrt: '检测到本机引擎 · RIFE、Real-ESRGAN。',
    }
    comfyui.lightx2v = { ready: true, engine: 'sdcpp', detail: 'stable-diffusion.cpp' }
    comfyui.videos = { 'wan2.2-i2v-a14b-q4-k-m': comfyui.lightx2v }
  }
  let busy = false
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (path === '/api/config') {
      const data = req.postDataJSON()
      changes.push(data)
      Object.assign(state, data)
    }
    if (path === '/api/free-workers') {
      expect(req.postDataJSON()).toEqual({})
      if (busy)
        return route.fulfill({
          status: 400,
          json: { error: '本机正在生成或排队，请等任务完成后再释放常驻组件。' },
        })
      if (state.workers) state.workers.cpu = undefined
      return route.fulfill({ json: { value: '已释放工作室常驻的本机组件。' } })
    }
    if (path === '/api/free-comfy') {
      expect(req.postDataJSON()).toEqual({})
      return route.fulfill({ json: { value: '已请求释放模型缓存，下次生成会重新加载模型。' } })
    }
    if (path === '/api/start-comfy') {
      launches.push(req.postDataJSON())
      if (busy)
        return route.fulfill({
          status: 400,
          json: { error: '本机正在生成或排队，请等任务完成后再切换模式。' },
        })
      Object.assign(comfyui, {
        canStart: false,
        ready: true,
        port: 8188,
        managed: { port: 8188, profile: state.comfyProfile },
      })
      return route.fulfill({ json: { value: comfyui } })
    }
    if (path === '/api/status' || path === '/api/config') return route.fulfill({ json: { value: state } })
    return route.fulfill({ status: 400, json: { error: '本次测试不调用外部服务' } })
  })
  const open = async () => {
    await page.getByRole('button', { name: '本地工作区' }).click()
    await expect(page.getByRole('dialog', { name: '模型接入设置' })).toBeVisible()
    await page.locator('summary').filter({ hasText: '其他本机视频模型' }).click()
  }
  await page.goto('/')
  await open()
  const service = page.getByLabel('本机 ComfyUI')
  const profile = service.getByLabel('本机推理模式')
  const attention = service.getByLabel('Wan 注意力')
  const restart = service.getByRole('button', { name: '应用并重启本机服务' })
  return {
    changes,
    launches,
    service,
    profile,
    attention,
    restart,
    open,
    setBusy: (v: boolean) => {
      busy = v
    },
  }
}

test('托管 ComfyUI · 运行与待启用档位分离，拒绝打断任务，切换不提交未保存的密钥', async ({ page }) => {
  const { profile, attention, service, changes, launches, setBusy, restart, open } = await setup(page, {
    port: 8188,
    profile: 'balanced',
  })
  await expect(profile).toHaveValue('balanced')
  await expect(attention).toHaveValue('auto')
  await expect(service).toContainText('估计可用显存 7.0 / 16.0 GiB')
  await expect(service).toContainText('可用内存 11.0 GiB')
  await expect(service).toContainText('等其他渲染完成')
  await service.getByRole('button', { name: '释放模型缓存' }).click()
  await expect(service.getByRole('status')).toContainText('已请求释放模型缓存')
  expect(changes).toHaveLength(0)
  expect(launches).toHaveLength(0)
  await expect(restart).toHaveCount(0)
  await page.getByLabel('DeepSeek API Key').fill('fake-key-draft')
  await profile.selectOption('performance')
  await attention.selectOption('sol')
  await expect(service).toContainText('当前仍为均衡')
  await expect(service).toContainText('短镜头')
  await service.screenshot({ path: test.info().outputPath('preferences.png') })
  setBusy(true)
  await restart.click()
  await expect(page.getByRole('alert')).toContainText('正在生成')
  await expect(service).toContainText('运行中 · 均衡')
  expect(changes).toEqual([{ comfyProfile: 'performance', wanAttention: 'sol' }])
  expect(launches).toEqual([{ restart: true }])
  setBusy(false)
  await restart.click()
  await expect(service).toContainText('运行中 · 性能')
  await expect(restart).toHaveCount(0)
  await expect(page.getByLabel('DeepSeek API Key')).toHaveValue('fake-key-draft')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  const settings = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('muxu.service-models.v2') || '{}'),
  )
  expect(settings).toEqual({ comfyProfile: 'performance', wanAttention: 'sol' })
  await page.reload()
  await open()
  await expect(profile).toHaveValue('performance')
  await expect(attention).toHaveValue('sol')
  expect(launches).toHaveLength(2)
})

test('冷启动应用当前选择，保存只记设置', async ({ page }) => {
  const { profile, attention, changes, service, launches, restart } = await setup(page, undefined, false)
  await profile.selectOption('low')
  await attention.selectOption('native')
  await service.getByRole('button', { name: '启动本机 ComfyUI' }).click()
  await expect(service).toContainText('运行中 · 低显存')
  await expect(restart).toHaveCount(0)
  expect(launches).toEqual([{}])
  expect(changes).toEqual([{ comfyProfile: 'low', wanAttention: 'native' }])
  await profile.selectOption('balanced')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.getByRole('dialog', { name: '模型接入设置' })).not.toBeVisible()
  expect(launches).toHaveLength(1)
  expect(changes.at(-1)).toEqual({ comfyProfile: 'balanced' })
})
test('本机引擎和组件复用独立保存，空闲释放不提交表单，C++ 状态无需 ComfyUI 端口', async ({ page }) => {
  const { changes, open, service, setBusy, launches } = await setup(page, undefined, false, true)
  const card = page.getByLabel('本机批量与推理引擎')
  const engine = card.getByLabel('图片与视频引擎')
  const backend = card.getByLabel('补帧与超分引擎')
  const reuse = card.getByRole('checkbox')
  const release = card.getByRole('button', { name: '释放常驻组件' })
  await expect(card).toContainText('Kokoro 待用')
  await expect(card).toContainText('Real-ESRGAN')
  await expect(service).toContainText('LightX2V 4 步加速已就绪 · C++')
  await expect(service).not.toContainText('undefined')
  await expect(engine).toHaveValue('auto')
  await expect(backend).toHaveValue('auto')
  await expect(reuse).toBeChecked()
  await page.getByLabel('DeepSeek API Key').fill('draft-only-test')
  await engine.selectOption('sdcpp')
  await backend.selectOption('native')
  await reuse.uncheck()
  setBusy(true)
  await release.click()
  await expect(card.getByRole('alert')).toContainText('正在生成')
  setBusy(false)
  await release.click()
  await expect(card.getByRole('status')).toContainText('已释放')
  await expect(card).toContainText('没有常驻组件')
  expect(changes).toHaveLength(0)
  expect(launches).toHaveLength(0)
  await expect(page.getByLabel('DeepSeek API Key')).toHaveValue('draft-only-test')
  await page.getByLabel('DeepSeek API Key').fill('')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.getByRole('dialog', { name: '模型接入设置' })).not.toBeVisible()
  const options = { postBackend: 'native', localEngine: 'sdcpp', reuseWorkers: false }
  expect(changes.at(-1)).toMatchObject(options)
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('muxu.service-models.v2') || '{}')),
  ).toMatchObject(options)
  await page.reload()
  await open()
  await expect(engine).toHaveValue('sdcpp')
  await expect(backend).toHaveValue('native')
  await expect(reuse).not.toBeChecked()
  for (const width of [1280, 760, 390]) {
    await page.setViewportSize({ width, height: 760 })
    expect(await card.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
    await card.screenshot({ path: test.info().outputPath('acceleration-' + width + '.png') })
  }
})
for (const optimized of [false, true]) {
  test((optimized ? 'S2V 专用' : '外部服务') + ' 只显示状态，不可被切换模式重启', async ({ page }) => {
    await page.setViewportSize({ width: 760, height: 640 })
    const { service, restart, profile } = await setup(
      page,
      optimized ? { port: 8000, profile: 's2v' } : undefined,
    )
    await profile.selectOption('performance')
    await expect(service).toContainText(optimized ? 'S2V 专用' : '外部服务')
    await expect(service.getByRole('button', { name: '释放模型缓存' })).toHaveCount(0)
    await expect(restart).toHaveCount(0)
    expect(await service.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  })
}
