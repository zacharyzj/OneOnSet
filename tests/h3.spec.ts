import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { h3Model, wanModel } from '../src/media.ts'
import { testVideo } from './videoFixture.ts'

async function studio(page: Page, support = false, rejectLip = false, tail = false) {
  test.setTimeout(90000)
  page.setDefaultTimeout(12000)
  const { video, frame } = testVideo()
  const local = {
    ready: true,
    detail: 'Wan 可用',
    port: 8188,
    canStartH3: true,
    localRuns: true,
    videos: {
      [wanModel.id]: { ready: true, detail: 'Wan 已就绪' },
      [h3Model.id]: { ready: false, detail: '等待启动', h3Audio: false, h3Last: false, h3LastAudio: false },
    },
    images: { 'flux-2-klein-4b': { ready: true, detail: 'Klein 可用' } },
  }
  const requests: {
    model: string
    prompt: string
    resolution: string
    localRun: { seed: number }
    refs: { data: string }[]
    h3Speech?: string
    seconds: number
  }[] = []
  const starts: unknown[] = []
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname
    const reply = (value: unknown) => route.fulfill({ json: { value } })
    if (path === '/api/status')
      return reply({
        providers: { codex: { ready: false }, deepseek: { ready: false }, gemini: { ready: false } },
        keys: {},
        models: {},
        media: { comfyui: local },
      })
    if (path === '/api/start-comfy') {
      starts.push(route.request().postDataJSON())
      local.canStartH3 = false
      local.videos[h3Model.id] = {
        ready: true,
        detail: 'H3 已就绪',
        h3Audio: support,
        h3Last: tail,
        h3LastAudio: support && tail,
      }
      return reply(local)
    }
    if (path === '/api/sound-status') return reply({ speech: { ready: true, detail: '可用' } })
    if (path === '/api/sound' && route.request().postDataJSON().kind === 'speech') {
      return reply('data:audio/wav;base64,' + readFileSync('public/voices/kokoro-52.wav').toString('base64'))
    }
    if (rejectLip && path === '/api/sound' && route.request().postDataJSON().kind === 'timing')
      return reply({
        state: 'rejected',
        detail: '尾音后张口',
        mismatch: { kind: 'tail', start: 1.6, end: 2.1, detail: '尾音后张口' },
      })
    if (path === '/api/image') return reply(frame)
    if (path === '/api/video') {
      requests.push(route.request().postDataJSON())
      return reply(video)
    }
    if (path === '/api/local-video-status') {
      const { id } = route.request().postDataJSON()
      return reply({
        id,
        state: 'done',
        detail: '可取回',
        recipe: { fingerprint: id, workflowHash: 'fixture', inputs: {} },
      })
    }
    return route.abort()
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const click = (name: string) => button(name).click()
  const field = (name: string) => page.getByLabel(name, { exact: true })
  await page.goto('/')
  await button('本地工作区').waitFor()
  await page.getByTitle('生成设置').click()
  await field('视频生成分辨率').selectOption('720p')
  await field('视频生成模型').selectOption(h3Model.id)
  await expect(field('视频生成分辨率')).toHaveValue('720p')
  await expect(field('视频生成分辨率').locator('option')).toHaveText(['480p', '576p', '720p'])
  await field('视频生成分辨率').selectOption(support ? '720p' : '576p')
  await expect(field('视频采样模式')).toHaveCount(0)
  await click('检查接入')
  const service = field(h3Model.label)
  await expect(service).toContainText('本机视频待接入')
  await click('启动 H3 服务')
  await expect(service).toContainText('本机视频已就绪')
  await expect(service).toContainText(support ? '配音引导已就绪' : '未检测到 H3 配音引导')
  expect(starts).toEqual([{ h3: true }])
  await click('取消')
  await click('完成')
  await page.reload()
  await button('本地工作区').waitFor()
  await click('上传剧本')
  await click('粘贴文本')
  await field('剧本原文').fill(
    '第 1 集 雪坡\n场1-1 日 外 雪坡\n出场人物：橘猫（滑雪服）\n△ 橘猫背着兔子背包滑雪。',
  )
  await click('进入画布')
  await click('分析剧本')
  await click('确认形式')
  await click('制作分镜')
  await click('生成第 1 集分镜')
  await click('编辑分镜')
  await page.locator('.pr-strip button').first().click()
  const modal = page.getByRole('dialog', { name: '确认生成视频' })
  const guide = modal.getByRole('checkbox', { name: '用画内配音引导 H3' })
  return { click, button, field, modal, guide, frame, requests }
}

test('H3 在 Wan 就绪时可独立启动，缺少配音引导仍可生成、复用种子和后期校准', async ({ page }) => {
  const { click, button, modal, guide, frame, requests } = await studio(page)
  for (const stage of [0, 1]) {
    await click(stage ? '重新生成' : '生成视频')
    await expect(modal).toContainText('MiniMax H3 INT8 Turbo')
    await expect(modal).toContainText('未检测到 H3 配音引导')
    await expect(guide).toBeDisabled()
    await expect(modal.getByLabel(/导演检查口型并自动校准/)).toBeChecked()
    await expect(modal.getByLabel(/导演按镜头选用/)).toHaveCount(0)
    await modal.getByLabel('本机种子').selectOption(stage ? 'repeat' : 'fixed')
    if (!stage) await modal.getByLabel('指定种子').fill('9043')
    await modal.getByRole('button', { name: '确认生成', exact: true }).click()
    await expect.poll(() => requests.length, { timeout: 25000 }).toBe(stage + 1)
    await expect(button('停止')).toHaveCount(0, { timeout: 20000 })
    expect(requests[stage]).toMatchObject({
      model: h3Model.id,
      resolution: '576p',
      refs: [{ data: frame }],
      localRun: { seed: 9043 },
    })
    expect(requests[stage]).not.toHaveProperty('s2v')
    expect(requests[stage]).not.toHaveProperty('wanEnd')
    expect(requests[stage]).not.toHaveProperty('h3Speech')
  }
})

test('H3 默认使用画内对白干声，跳过旁白，关闭后只送首帧和文字，按项目记住开关', async ({ page }) => {
  const { click, button, field, modal, guide, requests } = await studio(page, true)
  async function dub(type: 'dialogue' | 'narration') {
    await click('配音与配乐')
    await field('配音类型').selectOption(type)
    await field('配音文本').fill(type === 'narration' ? '雪坡越来越陡。' : '快停下！')
    await click('生成配音')
    await expect(page.getByText('下载配音', { exact: true })).toBeVisible()
    await expect(button('生成配音')).toBeEnabled()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText('已保存', { exact: true })).toBeVisible()
  }
  async function render(n: number) {
    await modal.getByRole('button', { name: '确认生成', exact: true }).click()
    await expect.poll(() => requests.length, { timeout: 25000 }).toBe(n)
    await expect(button('停止')).toHaveCount(0, { timeout: 20000 })
    await expect(button('重新生成')).toBeEnabled()
    return requests[n - 1]
  }
  await dub('narration')
  await click('生成视频')
  await expect(guide).toBeDisabled()
  await expect(modal).toContainText('送入画内配音 0 镜')
  expect(await render(1)).not.toHaveProperty('h3Speech')
  await dub('dialogue')
  await click('重新生成')
  await expect(guide).toBeChecked()
  await expect(modal).toContainText('送入画内配音 1 镜')
  const request = await render(2)
  expect(request.resolution).toBe('720p')
  expect(request.h3Speech).toMatch(/^UklGR/)
  const wav = Buffer.from(request.h3Speech!, 'base64')
  expect(wav.subarray(8, 12).toString()).toEqual('WAVE')
  expect(wav.readUInt16LE(22)).toBe(1)
  expect(wav.readUInt32LE(24)).toBe(16000)
  expect(wav.length).toBe(44 + request.seconds * 32000)
  expect(wav.subarray(44).some((x) => x !== 0)).toBeTruthy()
  await click('重新生成')
  await guide.uncheck()
  await expect(modal).toContainText('送入画内配音 0 镜')
  expect(await render(3)).not.toHaveProperty('h3Speech')
  await expect(page.getByText('已保存', { exact: true })).toBeVisible()
  await page.reload()
  await click('分镜')
  await click('编辑分镜')
  await page.locator('.pr-strip button').first().click()
  await click('重新生成')
  await expect(guide).toBeEnabled()
  await expect(guide).not.toBeChecked()
})

test('H3 本机判定尾音未收口后只重投一次，原配音和首帧及种子不变', async ({ page }) => {
  const { click, button, field, modal, requests } = await studio(page, true, true)
  await click('配音与配乐')
  await field('配音类型').selectOption('dialogue')
  await field('配音文本').fill('快停下！')
  await click('生成配音')
  await expect(page.getByText('下载配音', { exact: true })).toBeVisible()
  await expect(button('生成配音')).toBeEnabled()
  await page.keyboard.press('Escape')
  await click('生成视频')
  await expect(modal.getByRole('checkbox', { name: /最多返工一次/ })).toBeChecked()
  await modal.getByRole('button', { name: '确认生成', exact: true }).click()
  await expect.poll(() => requests.length, { timeout: 30000 }).toBe(2)
  await expect(button('停止')).toHaveCount(0, { timeout: 20000 })
  expect(requests).toHaveLength(2)
  const [a, b] = requests
  expect(a.prompt).toContain('Visible speech')
  expect(a.h3Speech).toMatch(/^UklGR/)
  expect(b.prompt).toContain('Retake.')
  expect(b.prompt).toContain('sealed lips')
  expect(b.h3Speech).toBe(a.h3Speech)
  expect(a.resolution).toBe('720p')
  expect(b.resolution).toBe(a.resolution)
  expect(b.localRun.seed).toBe(a.localRun.seed)
  expect(b.refs).toEqual(a.refs)
})

for (const tail of [true, false])
  test(
    'H3 指定本镜尾帧 · ' + (tail ? '提交两张图后保留实际用图' : '节点不支持时阻止发送'),
    async ({ page }) => {
      const { click, modal, frame, requests, button } = await studio(page, false, false, tail)
      await click('指定尾帧')
      const ending = page.getByRole('dialog', { name: '指定镜头尾帧' })
      await ending.locator('input[type=file]').setInputFiles({
        name: 'end.png',
        mimeType: 'image/png',
        buffer: Buffer.from(frame.split(',')[1], 'base64'),
      })
      await ending.getByAltText('本镜尾帧').waitFor()
      await click('应用尾帧')
      await click('生成视频')
      await expect(modal).toContainText('本次 H3 有 1 镜使用指定尾帧')
      const submit = modal.getByRole('button', { name: '确认生成', exact: true })
      if (!tail) {
        await expect(modal).toContainText('未检测到 last_frame')
        await expect(submit).toHaveCount(0)
        await expect(modal.getByRole('button', { name: '检查接入' })).toBeVisible()
        expect(requests).toHaveLength(0)
        return
      }
      await submit.click()
      await expect.poll(() => requests.length, { timeout: 25000 }).toBe(1)
      await expect(button('停止')).toHaveCount(0, { timeout: 20000 })
      expect(requests[0]).toMatchObject({
        model: h3Model.id,
        h3End: true,
        refs: [{ data: frame }, { data: expect.stringMatching(/^data:image\//) }],
      })
      expect(requests[0]).not.toHaveProperty('wanEnd')
      await click('已指定尾帧 · 更换')
      await click('移除尾帧')
      await expect(button('指定尾帧')).toBeVisible()
      await page.locator('summary').filter({ hasText: '表演时间表与版本' }).click()
      await expect(page.getByAltText('实际尾帧')).toBeVisible()
      await expect(page.getByAltText('实际首帧')).toBeVisible()
    },
  )
