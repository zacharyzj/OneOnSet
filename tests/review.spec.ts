import { test, expect, type Page } from '@playwright/test'
import { createCanvas } from '@napi-rs/canvas'
import { ArrayBufferTarget, Muxer } from 'webm-muxer'
import { makeProject, presets } from '../src/project.ts'

// Real VP8 plus optional 20 ms stereo Opus silence packets. No external media,
// renderer, provider, FFmpeg installation or user workspace is needed.
function sample(ms: number, audio = true, colour = '#174454') {
  const target = new ArrayBufferTarget()
  const canvas = createCanvas(240, 136),
    ctx = canvas.getContext('2d')
  const muxer = new Muxer({
    target,
    video: { codec: 'V_VP8', width: 240, height: 136, frameRate: 10 },
    ...(audio ? { audio: { codec: 'A_OPUS', numberOfChannels: 2, sampleRate: 48000 } } : {}),
  })
  const header = Uint8Array.from([...Buffer.from('OpusHead'), 1, 2, 0, 0, 128, 187, 0, 0, 0, 0, 0])
  for (let at = 0; at <= ms; at += 20) {
    if (at % 100 === 0) {
      ctx.fillStyle = colour
      ctx.fillRect(0, 0, 240, 136)
      ctx.fillStyle = '#e5c885'
      ctx.beginPath()
      ctx.arc(20 + (200 * at) / ms, 68, 12, 0, 2 * Math.PI)
      ctx.fill()
      const webp = canvas.toBuffer('image/webp', 90)
      const off = webp.indexOf('VP8 ')
      muxer.addVideoChunkRaw(webp.subarray(off + 8, off + 8 + webp.readUint32LE(off + 4)), 'key', at * 1000)
    }
    if (audio && at < ms)
      muxer.addAudioChunkRaw(
        Uint8Array.of(248, 255, 254),
        'key',
        at * 1000,
        at === 0
          ? { decoderConfig: { codec: 'opus', sampleRate: 48000, numberOfChannels: 2, description: header } }
          : undefined,
      )
  }
  muxer.finalize()
  return Buffer.from(target.buffer)
}

async function setup(page: Page) {
  test.setTimeout(90000)
  page.setDefaultTimeout(12000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/api/**', (route) =>
    route.request().url().endsWith('/api/status')
      ? route.fulfill({ json: { value: { providers: {}, keys: {}, models: {} } } })
      : route.abort(),
  )
  await page.goto('/')
  await page.getByRole('button', { name: '本地工作区' }).waitFor()
  const p = makeProject({
    title: '回看测试',
    prompt: '',
    audience: '',
    style: presets[0],
    ratio: '16:9',
    references: [],
    agents: { writer: 'demo', director: 'demo', analyst: 'demo' },
    episodes: [{ title: '雪夜', body: '院中灯火', outline: '', shots: [] }],
  })
  await page.evaluate(
    async ({ p, a, b }) => {
      const media = (s: string) =>
        new Blob([Uint8Array.from(atob(s), (c) => c.charCodeAt(0))], { type: 'video/webm' })
      p.episodes[0].shotSource = p.episodes[0].body
      p.episodes[0].shots = ['院门', '门边', '回廊'].map((scene, i) => ({
        id: 'shot-' + i,
        scene,
        description: scene + '的灯光',
        camera: '全景',
        dialogue: '',
        characters: [],
        video: media(a),
        seconds: 2,
        videoSource: 'comfyui',
        takeState: 'uncertain',
        alternative: i === 1 ? { video: media(b), takeState: 'approved', videoSource: 'comfyui' } : undefined,
      }))
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open('muxu-studio')
        r.onsuccess = () => resolve(r.result)
        r.onerror = () => reject(r.error)
      })
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('projects', 'readwrite')
        tx.objectStore('projects').put({ ...p, videoDefaultsVersion: 2 })
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
      db.close()
      sessionStorage.setItem('lastProject', p.id)
    },
    { p, a: sample(2000).toString('base64'), b: sample(3000, true, '#4b3354').toString('base64') },
  )
  const dialog = page.getByRole('dialog', { name: '审片与对比' })
  const click = (name: string) => dialog.getByRole('button', { name, exact: true }).click()
  const open = async () => {
    await page.reload()
    await page.locator('.canvas .tools [aria-label="剪辑"]').click()
    await page.getByRole('button', { name: '审片与对比' }).click()
    await expect(dialog).toBeVisible()
  }
  await open()
  const seek = async (value: string) => {
    const field = dialog.getByLabel('跳转时码')
    await field.fill(value)
    await field.press('Enter')
  }
  const load = async (which: string, data: Buffer) =>
    dialog
      .getByLabel('载入 ' + which + ' 版')
      .setInputFiles({ name: 'same.webm', mimeType: 'video/webm', buffer: data })
  const videos = () =>
    dialog.locator('video').evaluateAll((els) =>
      els.map((v) => ({
        pos: (v as HTMLVideoElement).currentTime,
        muted: (v as HTMLVideoElement).muted,
        paused: (v as HTMLVideoElement).paused,
      })),
    )
  const play = dialog.getByRole('button', { name: '播放审片' })
  return { dialog, open, click, seek, load, videos, errors, play }
}
test('同屏时码、镜内进度、单路监听、保留位置与时码记录，连看前后镜后可恢复', async ({ page }) => {
  const { dialog, click, seek, videos, errors, open, play } = await setup(page)
  await click('审片下一镜')
  await expect(play).toBeEnabled()
  await expect(dialog.locator('video')).toHaveCount(2)
  await seek('00:01')
  await expect.poll(async () => (await videos()).map((v) => v.pos)).toEqual([1, 1])
  await dialog.getByLabel('对齐方式').selectOption('progress')
  await expect.poll(async () => (await videos())[1].pos).toBeCloseTo(1.5, 1)
  await dialog.getByLabel('监听版本').selectOption('B')
  await expect.poll(async () => (await videos()).map((v) => v.muted)).toEqual([true, false])
  await click('播放审片')
  await expect.poll(async () => (await videos())[0].pos).toBeGreaterThan(1.3)
  await click('暂停审片')
  const [a, b] = await videos()
  expect(Math.abs(a.pos * 1.5 - b.pos)).toBeLessThan(0.12)
  await dialog.getByLabel('对齐方式').selectOption('time')
  await seek('1.1')
  await dialog.getByLabel('审片意见').fill('检查门边脚步声')
  await click('记录问题')
  await expect(dialog.getByText('检查门边脚步声')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('comparison.png') })
  await click('交换版本')
  await expect.poll(async () => (await videos()).map((v) => v.pos)).toEqual([1.1, 1.1])
  await click('已修正')
  await expect(dialog.getByText(/已修正 ·/)).toBeVisible()
  await click('关闭')
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const r = indexedDB.open('muxu-studio')
          r.onsuccess = () => resolve(r.result)
          r.onerror = () => reject(r.error)
        })
        const status = await new Promise<string>((resolve, reject) => {
          const r = db
            .transaction('projects')
            .objectStore('projects')
            .get(sessionStorage.getItem('lastProject')!)
          r.onsuccess = () => resolve(r.result.episodes[0].reviewBook?.issues[0]?.result?.state)
          r.onerror = () => reject(r.error)
        })
        db.close()
        return status
      }),
    )
    .toBe('fixed')
  await open()
  await click('审片下一镜')
  await expect(dialog.getByText('检查门边脚步声')).toBeVisible()
  await expect(dialog.getByText(/本版待复核/)).toBeVisible()
  await click('保留原样')
  await expect(dialog.getByText(/保留原样 ·/)).toBeVisible()
  await click('交换版本')
  await expect(dialog.getByText(/^已修正 ·/)).toBeVisible()
  await click('重开')
  await expect(dialog.getByText(/本版待复核/)).toBeVisible()
  await click('交换版本')
  await expect(dialog.getByText(/^保留原样 ·/)).toBeVisible()
  await click('连看前后镜')
  await expect(dialog.getByLabel('审片镜头')).toHaveValue('0')
  await expect(dialog.getByLabel('审片镜头')).toHaveValue('2', { timeout: 10000 })
  await expect(play).toBeEnabled({ timeout: 6000 })
  await click('审片上一镜')
  await click('恢复通过版')
  await expect(dialog).not.toBeVisible()
  expect(errors).toEqual([])
})
test('整片听审只记可听连续区间，片尾缺失、同名换片和无音轨不会得到通过记录', async ({ page }) => {
  const { dialog, click, seek, load, errors, play, open } = await setup(page)
  await click('整片听审')
  const master = sample(11200)
  await load('A', master)
  await expect(play).toBeEnabled()
  await expect(dialog.getByText('待听审', { exact: true })).toBeVisible()
  await expect(dialog.locator('video')).toBeHidden()
  await seek('00:10')
  await click('播放审片')
  await expect(play).toBeEnabled({ timeout: 5000 })
  await expect(dialog.getByRole('button', { name: '第 2 段 可确认' })).toBeVisible()
  await click('确认已听 1 段')
  await expect(dialog.getByText('已确认 1 / 2 段')).toBeVisible()
  await expect(dialog.getByText('已完成听审')).toHaveCount(0)
  await click('跳到漏听处')
  await expect(dialog.getByLabel('跳转时码')).toHaveValue('00:00.000')
  await click('播放审片')
  await expect(dialog.getByRole('button', { name: '第 1 段 可确认' })).toBeVisible({ timeout: 18000 })
  await expect(play).toBeEnabled()
  await click('确认已听 1 段')
  await expect(dialog.getByText('已完成听审')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('listening.png') })
  await load('A', sample(11200, true, '#481840'))
  await expect(dialog.getByText('已确认 0 / 2 段')).toBeVisible()
  await load('A', sample(1300, false))
  await expect(dialog.getByText('已确认 0 / 1 段')).toBeVisible()
  await seek('0')
  await click('播放审片')
  await expect(play).toBeEnabled({ timeout: 5000 })
  await expect(dialog.getByText(/尚未检测到解码的音轨/)).toBeVisible()
  await expect(dialog.getByRole('button', { name: '暂无可确认段落' })).toBeDisabled()
  await click('关闭')
  await open()
  await click('整片听审')
  await load('A', master)
  await expect(dialog.getByText('已完成听审')).toBeVisible()
  expect(errors).toEqual([])
})
test('成片对比需确认镜头映射，时长不同不猜；换 B 版保留 A 版时码', async ({ page }) => {
  const { dialog, click, seek, load, videos, errors, play } = await setup(page)
  await click('成片对比')
  await load('A', sample(6000))
  await expect(play).toBeEnabled()
  await click('关联分镜')
  await click('确认关联')
  await expect(dialog.getByText('已对齐 3 镜')).toBeVisible()
  await seek('03.1')
  await expect(dialog.getByRole('button', { name: '回到第 2 镜' })).toBeVisible()
  await load('B', sample(5300))
  await expect(dialog.getByText('时长与工程不符')).toBeVisible()
  await expect.poll(async () => (await videos()).map((v) => v.pos)).toEqual([3.1, 3.1])
  await load('B', sample(6000, true, '#4b3354'))
  await click('关联分镜')
  await click('确认关联')
  await dialog.getByLabel('对齐方式').selectOption('shots')
  await expect.poll(async () => (await videos()).map((v) => v.pos)).toEqual([3.1, 3.1])
  await dialog.getByLabel('审片意见').fill('这里要切回门口')
  await click('记录问题')
  await click('镜头对比')
  await expect(dialog.getByLabel('审片镜头')).toHaveValue('1')
  await expect(dialog.getByLabel('跳转时码')).toHaveValue('00:01.100')
  await expect(dialog.getByText('这里要切回门口')).toBeVisible()
  await click('成片对比')
  await expect(dialog.getByLabel('跳转时码')).toHaveValue('00:03.100')
  await page.setViewportSize({ width: 820, height: 780 })
  await expect.poll(() => dialog.evaluate((v) => v.scrollWidth - v.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: test.info().outputPath('narrow.png') })
  expect(errors).toEqual([])
})

test('成片验收需要同版连续切点、各镜与三遍独立原速证据，拒绝跳播并在重开后保留', async ({ page }) => {
  const { dialog, open, click, load, errors } = await setup(page)
  const movie = sample(6000)
  const approval = dialog.getByRole('button', { name: '保存已验收成片' })
  const panel = dialog.getByRole('region', { name: '成片验收' })
  const pass = panel.getByRole('button', { name: '通过', exact: true })
  const video = panel.getByLabel('验收播放')
  const bind = async () => {
    await click('成片验收')
    await load('A', movie)
    await click('关联分镜')
    await click('确认关联')
    await expect(approval).toBeDisabled()
  }
  await bind()
  const note = panel.getByLabel('本项审查依据')
  await note.fill('从左到右完整运动。')
  await expect(pass).toBeDisabled()
  await click('原速连播')
  await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(0.15)
  await video.evaluate((v) => {
    ;(v as HTMLVideoElement).currentTime = 1.75
  })
  await expect(panel.getByRole('alert')).toBeVisible()
  await expect(pass).toBeDisabled()
  for (const [i, text] of [
    '第一镜移动',
    '切点 1 连看',
    '第二镜移动',
    '切点 2 连看',
    '第三镜移动',
    '画面完整',
    '原声片段未跳过',
    '声画同版',
  ].entries()) {
    await note.fill(text)
    await click('原速连播')
    if (i === 6) await expect(video).toBeHidden()
    await expect(pass).toBeEnabled({ timeout: 11000 })
    if (i === 0 || i === 2) {
      const end = i === 0 ? 2 : 4
      // Playing through the boundary must not leave the next shot on screen.
      await expect
        .poll(() =>
          video.evaluate((v, end) => {
            const player = v as HTMLVideoElement
            return (
              player.paused && !player.seeking && player.currentTime >= end - 0.1 && player.currentTime < end
            )
          }, end),
        )
        .toBe(true)
    }
    if (i === 1) {
      await click('存疑')
      await expect(pass).toBeDisabled()
      await click('原速连播')
      await expect(pass).toBeEnabled({ timeout: 7000 })
      await note.fill('复看切点前后确认两端动作')
    }
    await pass.click()
    await expect(panel.getByText(i + 1 + ' / 8 项通过')).toBeVisible()
  }
  await expect(approval).toBeEnabled()
  const [download] = await Promise.all([page.waitForEvent('download'), approval.click()])
  expect(download.suggestedFilename()).toMatch(/已验收.*webm$/)
  await open()
  await click('成片验收')
  await load('A', movie)
  await expect(approval).toBeEnabled()
  await load('A', sample(6000, true, '#801911'))
  await click('关联分镜')
  await click('确认关联')
  await expect(approval).toBeDisabled()
  await expect(panel.getByText('0 / 8 项通过')).toBeVisible()
  await note.fill('第 1 镜缺动作')
  await click('不通过')
  await expect(panel.getByText(/已保留本版问题/)).toBeVisible()
  await expect(approval).toBeDisabled()
  expect(errors).toEqual([])
})
