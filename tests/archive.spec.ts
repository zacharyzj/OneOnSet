import { test, expect, type Page } from '@playwright/test'
import { makeProject, presets } from '../src/project.ts'
import { archiveRoot, blockBytes } from '../src/archiveProtocol.ts'

async function setup(page: Page, pausedReview = false) {
  await page.route('**/api/status', (r) =>
    r.fulfill({ json: { value: { providers: {}, keys: {}, models: {} } } }),
  )
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: () => navigator.storage.getDirectory(),
      configurable: true,
    })
  })
  await page.goto('/')
  const cloud = page.getByRole('button', { name: '云归档', exact: true })
  await expect(cloud).toBeEnabled()
  const project = makeProject({
    title: '桥上人家',
    prompt: '春日小河',
    audience: '全年龄',
    ratio: '9:16',
    style: presets[1],
    references: [],
    agents: { writer: 'demo', director: 'demo', analyst: 'demo' },
    episodes: [{ title: '第一集', outline: '', body: '听见水声', shots: [] }],
  })
  await page.evaluate(
    async ({ p, pausedReview }) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('muxu-studio')
        r.onsuccess = () => resolve(r.result)
      })
      const tx = db.transaction('projects', 'readwrite')
      const voice = {
        kind: 'reference',
        authorized: true,
        text: '自有测试录音',
        id: 'v',
        audio: new Blob(['voice-test'], { type: 'audio/wav' }),
      }
      tx.objectStore('projects').put({
        ...p,
        revision: 'original',
        ...(pausedReview
          ? { scriptReview: { questionIndex: 0, start: 1, end: 1, next: 1, outline: false } }
          : {}),
        characterVoices: { 白云: voice },
        videoDefaultsVersion: 2,
      })
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
      db.close()
    },
    { p: project, pausedReview },
  )
  await page.reload()
  await cloud.click()
  const panel = page.getByRole('dialog', { name: '云归档' })
  await expect(panel).toBeVisible()
  return panel
}
async function records(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open('muxu-studio')
      request.onsuccess = () => resolve(request.result)
    })
    const projects = await new Promise<any[]>((resolve) => {
      const r = db.transaction('projects').objectStore('projects').getAll()
      r.onsuccess = () => resolve(r.result)
    })
    db.close()
    return Promise.all(
      projects.map(async (p) => ({
        id: p.id,
        title: p.title,
        voice: await p.characterVoices?.白云?.audio.text(),
      })),
    )
  })
}
function makeCut(sourceId: string, bad = false) {
  const shot = {
    id: 's01',
    scene: '河边',
    characters: ['船夫'],
    camera: '侧拍',
    seconds: 5,
    description: '船夫在河上划船',
    dialogue: '',
    frame: 12,
    raw: 12,
    cut: 12,
    fx: 12,
    duration: 2,
    prompt: 'A boat',
    cues: [],
    ...(bad ? { cutHash: '0'.repeat(64) } : {}),
  }
  const header = Buffer.from(
    JSON.stringify({
      sourceId,
      title: '桥上人家 V3',
      ratio: '9:16',
      style: '卡通雪地',
      episode: '新剪辑',
      body: '河上',
      outline: '行船',
      audience: '',
      assets: [],
      shots: [shot],
      width: 1080,
      height: 1920,
      fps: 24,
      subtitles: { enabled: false },
    }),
  )
  const size = Buffer.alloc(4)
  size.writeUInt32LE(header.length)
  return {
    name: '桥上人家-V3.muxucut',
    mimeType: 'application/octet-stream',
    buffer: Buffer.concat([
      Buffer.from('MUXUCUT1'),
      size,
      header,
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]),
      Buffer.from('0000ftypisom0000ftypisomRIFF1234WAVE'),
    ]),
  }
}
test('独立定稿仅保存本版媒体，排除全量附件、参考声音和历史，无释放入口', async ({ page }) => {
  const contents = new Map<string, Buffer>()
  const connected = { id: 'scoped', kind: 'openlist', label: '测试挂载' }
  await page.route('**/api/openlist', (r) =>
    r.fulfill({
      json: {
        value: { phase: 'running', drive: '资源库', port: 45934, version: 'test', received: 0, total: 1 },
      },
    }),
  )
  await page.route('**/api/archive', (r) =>
    r.fulfill({
      json: {
        value:
          r.request().postDataJSON().action === 'connect' ? { connected, keys: [] } : [...contents.keys()],
      },
    }),
  )
  await page.route('**/api/archive-data', async (r) => {
    const h = r.request().headers(),
      k = h['x-archive-object']
    if (h['x-archive-operation'] === 'write') {
      const data = r.request().postDataBuffer()!
      expect(data.toString()).not.toMatch(/voice-test|private-attachment/)
      contents.set(k, data)
      await r.fulfill({ status: 204 })
    } else await r.fulfill({ contentType: 'application/octet-stream', body: contents.get(k) })
  })
  const panel = await setup(page)
  const [before] = await records(page)
  await panel.getByText('连接已授权云盘').click()
  await expect(panel.getByLabel('归档范围')).toHaveValue('workspace')
  await panel
    .locator('.archive-extra input[type=file]')
    .first()
    .setInputFiles({ name: 'private.txt', mimeType: 'text/plain', buffer: Buffer.from('private-attachment') })
  const picker = panel.getByLabel('选取成片工程文件')
  await picker.setInputFiles(makeCut(crypto.randomUUID()))
  await expect(panel.getByRole('alert')).toContainText('不属于所选项目')
  await expect(panel.getByText('开始归档')).toBeDisabled()
  await picker.setInputFiles(makeCut(before.id, true))
  await expect(panel.getByLabel('归档范围')).toHaveValue('manual')
  await panel.getByText('开始归档').click()
  await expect(panel.getByRole('alert')).toContainText('原始清单')
  expect(contents.size).toBe(0)
  await picker.setInputFiles(makeCut(before.id))
  await expect(panel.getByText('素材约 48 B')).toBeVisible()
  await panel.getByText('查看素材清单').click()
  const inventory = panel.getByRole('region', { name: '逐镜素材明细' })
  await expect(inventory).toContainText('河边')
  await expect(inventory.locator('tbody td')).toHaveText(['12 B', '12 B', '12 B', '12 B'])
  await expect(panel.getByText('添加文件', { exact: true })).toHaveCount(0)
  await panel.getByText('开始归档').click()
  await expect(panel.getByText('云端归档校验通过')).toBeVisible()
  await expect(panel.getByText('释放本地项目')).toHaveCount(0)
  await expect(panel.locator('.archive-done')).toContainText('0 个附件')
  const commits = [...contents.keys()].filter((k) => k.startsWith('v-'))
  expect(commits).toHaveLength(1)
  expect(JSON.parse(contents.get(commits[0])!.toString())).toMatchObject({
    title: '桥上人家 V3 · 成片',
    shots: 1,
    bytes: 48,
    attachments: 0,
  })
  await panel.getByText('查看版本').click()
  await panel.getByText('恢复副本').click()
  await expect(panel).toBeHidden()
  await page.reload()
  const after = await records(page)
  expect(after).toHaveLength(2)
  expect(after).toContainEqual(before)
  expect(after.find((p) => p.id !== before.id)).toMatchObject({
    title: '桥上人家 V3 · 成片（归档恢复）',
    voice: undefined,
  })
})

test('非同源请求和伪造的本地路径不能读取定稿文件', async ({ request, baseURL }) => {
  const data = { sourceId: crypto.randomUUID(), key: '../release/private.muxucut' }
  for (const target of ['/api/archive-cuts', '/api/archive-cut-file']) {
    expect(
      (await request.post(target, { headers: { Origin: 'https://other.invalid' }, data })).status(),
    ).toBe(403)
  }
  const headers = { Origin: baseURL! }
  expect((await request.post('/api/archive-cut-file', { headers, data })).status()).toBe(400)
  const list = await request.post('/api/archive-cuts', { headers, data })
  expect(await list.json()).toEqual({ value: [] })
})

test('本地文件夹可验证并恢复项目，外部附件独立下载，保留原始版本', async ({ page }) => {
  const panel = await setup(page)
  await panel.getByText('客户端文件夹').click()
  await panel.getByText('选择归档文件夹').click()
  await expect(panel.getByLabel('本机项目')).toContainText('桥上人家')
  await panel.getByLabel('版本备注').fill('第一剪')
  await panel
    .locator('.archive-extra input[type=file]')
    .first()
    .setInputFiles({ name: '镜头.txt', mimeType: 'text/plain', buffer: Buffer.from('剪辑备注') })
  await panel.getByText('开始归档').click()
  await expect(panel.getByText('本地归档校验通过')).toBeVisible()
  await expect(panel.getByText('释放本地项目')).toHaveCount(0)
  await panel.getByText('继续归档').click()
  await panel.getByLabel('版本备注').fill('第二剪')
  await panel.getByText('开始归档').click()
  await panel.getByText('查看版本').click()
  await expect(panel.locator('article')).toHaveCount(2)
  await expect(panel.locator('article').first()).toContainText('第二剪')
  const version = panel.locator('article').filter({ hasText: '第一剪' })
  await version.getByText('校验', { exact: true }).click()
  await expect(panel.getByRole('status')).toContainText('完整性校验通过')
  await version.getByRole('button', { name: '附件 1' }).click()
  const download = page.waitForEvent('download')
  await panel.getByLabel('下载 镜头.txt').click()
  expect((await download).suggestedFilename()).toBe('镜头.txt')
  await panel.getByText('返回版本').click()
  await version.getByText('恢复副本').click()
  await expect(panel).toBeHidden()
  await page.reload()
  const copies = await records(page)
  expect(copies.map((p) => p.title).sort()).toEqual(['桥上人家', '桥上人家（归档恢复）'])
  expect(new Set(copies.map((p) => p.id)).size).toBe(2)
  expect(copies.every((p) => p.voice === 'voice-test')).toBeTruthy()
})
test('损坏分块无法写入工作区，其他版本仍在列表中', async ({ page }) => {
  const panel = await setup(page)
  await panel.getByText('客户端文件夹').click()
  await panel.getByText('选择归档文件夹').click()
  await panel.getByText('开始归档').click()
  await panel.getByText('查看版本').click()
  const before = await records(page)
  await page.evaluate(async (name) => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(name)
    for await (const [key, entry] of (
      dir as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }
    ).entries()) {
      if (!key.startsWith('b-')) continue
      const w = await entry.createWritable()
      await w.write('damaged')
      await w.close()
    }
  }, archiveRoot)
  await panel.getByText('恢复副本').click()
  await expect(panel.getByRole('alert')).toContainText('校验失败')
  expect(await records(page)).toEqual(before)
  await expect(panel.locator('article')).toHaveCount(1)
})
test('分块保存大附件时逐块校验，导出的文件可独立读取', async ({ page }) => {
  const panel = await setup(page)
  await panel.getByText('客户端文件夹').click()
  await panel.getByText('选择归档文件夹').click()
  const bytes = Buffer.alloc(blockBytes + 193, 42)
  bytes[blockBytes] = 19
  await panel
    .locator('.archive-extra input[type=file]')
    .first()
    .setInputFiles({ name: '成片.mp4', mimeType: 'video/mp4', buffer: bytes })
  await panel.getByText('开始归档').click()
  await panel.getByText('查看版本').click()
  await panel.getByRole('button', { name: '附件 1' }).click()
  await panel.getByLabel('下载 成片.mp4').click()
  await expect(panel.getByRole('status')).toContainText('已保存至')
  const dir = (await panel.getByRole('status').innerText()).split('/').at(-1)!
  const summary = await page.evaluate(async (name) => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle(name)
    const saved = await (await folder.getFileHandle('成片.mp4')).getFile()
    const tail = new Uint8Array(await saved.slice(-194).arrayBuffer())
    return [saved.size, tail[0], tail[1], tail[193]]
  }, dir)
  expect(summary).toEqual([bytes.length, 42, 19, 42])
})

async function direct(page: Page, pausedReview = false) {
  const content = new Map<string, Buffer>()
  const connected = { id: 'isolated-test', kind: 'alipan', label: '测试账号' }
  const token = 'sample-credential'
  await page.route('**/api/archive', (r) => {
    const input = r.request().postDataJSON()
    return r.fulfill({
      json: {
        value:
          input.action === 'connect'
            ? {
                id: connected.id,
                qr: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAOFSZr8AAAAASUVORK5CYII=',
              }
            : input.action === 'poll'
              ? { connected }
              : [...content.keys()],
      },
    })
  })
  await page.route('**/api/archive-data', async (r) => {
    const h = r.request().headers()
    expect(h['x-archive-session']).toBe(connected.id)
    const key = h['x-archive-object']
    if (h['x-archive-operation'] === 'write') {
      const bytes = r.request().postDataBuffer()!
      expect(bytes.toString()).not.toContain(token)
      content.set(key, bytes)
      await r.fulfill({ status: 204 })
    } else if (content.has(key))
      await r.fulfill({ contentType: 'application/octet-stream', body: content.get(key) })
    else await r.fulfill({ status: 400, json: { error: '测试缺失' } })
  })
  const panel = await setup(page, pausedReview)
  await panel.getByText('开放平台扫码').click()
  await panel.getByLabel('应用 ID').fill('demo')
  await panel.getByLabel('应用密钥').fill(token)
  await panel.getByText('获取二维码').click()
  await expect(panel.getByAltText('阿里云盘授权二维码')).toBeVisible()
  await panel.getByText('开始归档').click()
  await expect(panel.getByText('云端归档校验通过')).toBeVisible()
  if (!pausedReview) await panel.getByText('释放本地项目').click()
  return { content, token, panel }
}

test('暂停的逐集审阅允许保存快照，但不允许释放本机项目', async ({ page }) => {
  const { panel } = await direct(page, true)
  await expect(panel.getByText('释放本地项目')).toHaveCount(0)
  await expect(panel.getByText(/本次保留本机项目/)).toBeVisible()
  expect(await records(page)).toHaveLength(1)
})

test('扫码直传、版本保护、显式释放及从空工作区恢复', async ({ page }) => {
  const { content, token, panel } = await direct(page)
  const release = panel.getByText('校验并释放')
  await expect(release).toBeDisabled()
  await panel.getByLabel('确认释放').fill('确认释放')
  const block = [...content.keys()].find((k) => k.startsWith('b-'))!
  const original = content.get(block)!
  content.set(block, Buffer.from('bad'))
  await release.click()
  await expect(panel.getByRole('alert')).toContainText('校验失败')
  expect(await records(page)).toHaveLength(1)
  content.set(block, original)
  await release.click()
  await expect(panel.getByText(/已从本机工作区移除项目/)).toBeVisible()
  expect(await records(page)).toHaveLength(0)
  await panel.getByText('历史版本', { exact: false }).first().click()
  await panel.getByText('恢复副本').click()
  await expect(panel).toBeHidden()
  expect((await records(page))[0].voice).toEqual('voice-test')
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(token)
})

test('归档后出现并发修改无法释放，关闭窗口断开远程会话', async ({ page }) => {
  const { panel } = await direct(page)
  await panel.getByLabel('确认释放').fill('确认释放')
  // An independent tab commits a revision while this tab reads the verified copy back.
  const change = async () =>
    page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('muxu-studio')
        r.onsuccess = () => resolve(r.result)
      })
      const tx = db.transaction('projects', 'readwrite')
      const store = tx.objectStore('projects')
      const request = store.getAll()
      request.onsuccess = () =>
        store.put({ ...request.result[0], title: '另一窗口的修改', revision: 'other-revision' })
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
      db.close()
    })
  await page.route(
    '**/api/archive-data',
    async (r) => {
      await change()
      await r.fallback()
    },
    { times: 1 },
  )
  await panel.getByText('校验并释放').click()
  await expect(panel.getByRole('alert')).toContainText('其他窗口已更改')
  expect((await records(page)).map((x) => x.title)).toEqual(['另一窗口的修改'])
  const disconnected = page.waitForRequest(
    (r) => r.url().endsWith('/api/archive') && r.postDataJSON().action === 'disconnect',
  )
  await panel.getByRole('button', { name: '关闭' }).click()
  await disconnected
  await page.getByRole('button', { name: '云归档', exact: true }).click()
  await expect(panel.getByText('直接扫码')).toHaveAttribute('aria-pressed', 'true')
})

test('真实服务只接受同源归档操作，拒绝非法对象及未知会话', async ({ request, baseURL }) => {
  const origin = baseURL!
  const target = '/api/archive'
  const data = { action: 'target' }
  expect((await request.post(target, { headers: { Origin: 'https://other.invalid' }, data })).status()).toBe(
    403,
  )
  expect((await request.post(target, { headers: { Origin: origin }, data })).status()).toBe(200)
  const raw = '/api/archive-data'
  const headers = {
    Origin: origin,
    'Content-Type': 'application/octet-stream',
    'X-Archive-Session': 'missing',
    'X-Archive-Operation': 'read',
  }
  expect(
    (await request.post(raw, { headers: { ...headers, Origin: 'https://other.invalid' } })).status(),
  ).toBe(403)
  const invalid = await request.post(raw, { headers: { ...headers, 'X-Archive-Object': '../foo' } })
  expect(invalid.status()).toBe(400)
  expect((await invalid.json()).error).toContain('文件名')
  const missing = await request.post(raw, {
    headers: { ...headers, 'X-Archive-Object': 'b-' + '0'.repeat(64) + '.bin' },
  })
  expect(missing.status()).toBe(400)
  expect((await missing.json()).error).toContain('已过期')
})

test('OpenList 按需安装、扫码、重连，模型设置也能管理同一组件', async ({ page }) => {
  const actions: string[] = []
  let phase = 'missing'
  let drive = ''
  const id = 'private-demo'
  const code =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAOFSZr8AAAAASUVORK5CYII='
  await page.route('**/api/openlist', (r) => {
    const { action } = r.request().postDataJSON()
    if (action !== 'status') actions.push(action)
    if (action === 'install') phase = 'installed'
    if (action === 'start') phase = 'running'
    if (action === 'stop') {
      phase = 'installed'
      drive = ''
    }
    return r.fulfill({
      json: {
        value: {
          version: '4.2.10',
          phase,
          drive,
          total: 59999218,
          received: 0,
          port: phase === 'running' ? 50001 : undefined,
        },
      },
    })
  })
  await page.route('**/api/archive', (r) => {
    const command = r.request().postDataJSON()
    const connected = { kind: 'openlist', id, label: '阿里云盘 · 备份盘（OpenList）' }
    let value: unknown = []
    if (command.action === 'connect' && command.login) {
      expect(command).toEqual({ action: 'connect', kind: 'openlist', login: true, drive: 'backup' })
      value = { id, qr: code }
    } else if (command.action === 'poll') {
      drive = '备份盘'
      value = { connected }
    } else if (command.action === 'connect') {
      expect(command.login).toBe(false)
      value = { connected, keys: [] }
    }
    return r.fulfill({ json: { value } })
  })
  const panel = await setup(page)
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  await expect(button('安装并启动')).toBeEnabled()
  expect(actions).toEqual([])
  await button('安装并启动').click()
  await expect(button('获取登录二维码')).toBeEnabled()
  expect(actions).toEqual(['install', 'start'])
  await panel.getByLabel('云盘类型').selectOption('backup')
  await button('获取登录二维码').click()
  await expect(panel.getByAltText('阿里云盘授权二维码')).toBeVisible()
  await expect(panel.locator('.archive-path')).toContainText('备份盘')
  await button('切换存储').click()
  await button('连接已授权云盘').click()
  await expect(panel.locator('.archive-path')).toContainText('备份盘')
  await button('关闭').click()
  await page.getByRole('button', { name: '本地工作区' }).click()
  const settings = page.getByRole('dialog', { name: '模型接入设置' })
  await settings.getByText('OpenList 本机组件', { exact: false }).click()
  await settings.getByText('停止并退出账号').click()
  await expect(settings.getByRole('button', { name: '启动', exact: true })).toBeEnabled()
  expect(actions).toEqual(['install', 'start', 'stop'])
})
test('WebDAV 可浏览中文目录，失败不写入项目，切换后清除密码', async ({ page }) => {
  const observed: string[] = []
  const endpoint = 'http://127.0.0.1:5244/dav/'
  const password = 'synthetic-test-only'
  const name = '云 & 星 #2'
  let reject = true
  await page.route('**/api/archive', (route) => {
    const d = route.request().postDataJSON()
    if (d.action === 'disconnect') return route.fulfill({ json: { value: true } })
    expect(d.kind).toBe('webdav')
    expect(d.endpoint).toBe(endpoint)
    expect(d.username).toBe('tester')
    expect(d.password).toBe(password)
    observed.push(d.action + '/' + d.path)
    if (d.action === 'browse') return route.fulfill({ json: { value: d.path ? [] : [name] } })
    if (reject) {
      reject = false
      return route.fulfill({ status: 400, json: { error: 'WebDAV 拒绝访问' } })
    }
    return route.fulfill({
      json: {
        value: { connected: { id: 'dav-test', kind: 'webdav', label: 'WebDAV · ' + d.path }, keys: [] },
      },
    })
  })
  const panel = await setup(page)
  const before = await records(page)
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  await button('WebDAV').click()
  await panel.locator('input[name=endpoint]').fill(endpoint)
  await panel.getByLabel('用户名').fill('tester')
  const field = panel.getByLabel('应用密码')
  await field.fill(password)
  await button('浏览目录').click()
  await button(name).click()
  await expect(panel.getByLabel('归档父目录')).toHaveValue(name)
  await expect(panel.getByText(/没有子目录/)).toBeVisible()
  await button('上一级').click()
  await button(name).click()
  await expect(button('连接 WebDAV')).toBeEnabled()
  await button('连接 WebDAV').click()
  await expect(panel.getByRole('alert')).toContainText('拒绝访问')
  await expect(field).toHaveValue('')
  expect(await records(page)).toEqual(before)
  await field.fill(password)
  await button('连接 WebDAV').click()
  await expect(panel.locator('.archive-path')).toContainText(name)
  expect(observed).toEqual([
    'browse/',
    'browse/' + name,
    'browse/',
    'browse/' + name,
    'connect/' + name,
    'connect/' + name,
  ])
  await button('切换存储').click()
  await button('WebDAV').click()
  await expect(field).toHaveValue('')
  expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toContain(password)
})
test('本机组件仅接受同源控制且不会接收任意下载地址', async ({ request, baseURL }) => {
  const data = { action: 'status' }
  const target = '/api/openlist'
  expect(
    (await request.post(target, { headers: { Origin: 'https://foreign.invalid' }, data })).status(),
  ).toBe(403)
  const headers = { Origin: baseURL! }
  const result = await request.post(target, { headers, data })
  expect(result.status()).toBe(200)
  expect((await result.json()).value.phase).toMatch(/^(missing|invalid|unsupported|running|installed)$/)
  expect((await request.post(target, { headers, data: { action: 'run-command' } })).status()).toBe(400)
})

test('记住此设备默认关闭，扫码选择后重新打开云归档可自动连接，主动忘记后恢复扫码入口', async ({ page }) => {
  let drive = ''
  let saved = false
  let qrCount = 0
  let reconnected = 0
  let forgot = 0
  let phase = 'running'
  await page.route('**/api/openlist', (r) => {
    const data = r.request().postDataJSON()
    if (data.action === 'forget') {
      forgot++
      drive = ''
      saved = false
      phase = 'installed'
    }
    return r.fulfill({
      json: {
        value: {
          version: '4.2.10',
          phase,
          drive,
          canRemember: true,
          remembered: saved,
          received: 0,
          total: 59999218,
        },
      },
    })
  })
  await page.route('**/api/archive', (r) => {
    const data = r.request().postDataJSON()
    const connected = { kind: 'openlist', id: 'test-device', label: '阿里云盘 · 备份盘 · 已记住此设备' }
    let value: unknown = []
    if (data.action === 'connect' && data.login) {
      qrCount++
      expect(data).toEqual({
        action: 'connect',
        kind: 'openlist',
        drive: 'backup',
        login: true,
        remember: true,
      })
      value = {
        id: connected.id,
        qr: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAOFSZr8AAAAASUVORK5CYII=',
      }
    } else if (data.action === 'poll') {
      drive = '备份盘'
      saved = true
      value = { connected }
    } else if (data.action === 'connect') {
      expect(data.login).toBe(false)
      reconnected++
      value = { connected, keys: [] }
    }
    return r.fulfill({ json: { value } })
  })
  const panel = await setup(page)
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  const box = panel.getByRole('checkbox', { name: /记住此设备/ })
  await expect(box).toBeVisible()
  await expect(box).not.toBeChecked()
  await box.check()
  await panel.getByLabel('云盘类型').selectOption('backup')
  await button('获取登录二维码').click()
  await expect(panel.locator('.archive-path')).toContainText('备份盘')
  await button('关闭').click()
  await page.reload()
  await page.getByRole('button', { name: '云归档', exact: true }).click()
  await expect(panel.locator('.archive-path')).toContainText('已记住此设备')
  expect(qrCount).toBe(1)
  expect(reconnected).toBe(1)
  await button('切换存储').click()
  await expect(button('连接已授权云盘')).toBeVisible()
  await button('退出并忘记此设备').click()
  await expect(button('启动并扫码登录')).toBeVisible()
  expect(forgot).toBe(1)
  expect(reconnected).toBe(1)
  await expect(box).not.toBeChecked()
})

test('离线时保留设备登录，恢复失败可重试或忘记，不会自动取二维码', async ({ page }) => {
  let linked = false
  let calls = 0
  await page.route('**/api/openlist', (r) => {
    const data = r.request().postDataJSON()
    if (data.action === 'start') linked = true
    return r.fulfill({
      json: {
        value: {
          version: '4.2.10',
          phase: linked ? 'running' : 'installed',
          remembered: true,
          canRemember: true,
          ...(linked ? { drive: '资源库' } : { notice: '暂时无法恢复阿里云盘登录。请检查网络后重试。' }),
        },
      },
    })
  })
  await page.route('**/api/archive', (r) => {
    const data = r.request().postDataJSON()
    if (data.action === 'connect') {
      expect(data.login).toBe(false)
      calls++
    }
    return r.fulfill({
      json: { value: { keys: [], connected: { kind: 'openlist', id: 'recovered', label: '资源库' } } },
    })
  })
  const panel = await setup(page)
  await expect(panel.getByRole('alert')).toContainText('网络')
  await expect(panel.getByRole('button', { name: '忘记此设备' })).toBeVisible()
  expect(calls).toBe(0)
  await panel.getByRole('button', { name: '恢复登录' }).click()
  await expect(panel.locator('.archive-path')).toContainText('资源库')
  expect(calls).toBe(1)
})
