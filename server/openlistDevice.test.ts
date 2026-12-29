import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deviceStore, validLogin, type DeviceLogin, type DeviceStore } from './openlistDevice.ts'
import { openListService } from './openlistService.ts'
import { archiveGateway } from './archive.ts'
import { browseDav, webdavArchive } from './webdavArchive.ts'
import type { CloudSession } from '../src/archiveProtocol.ts'
const signal = new AbortController().signal
function memory(initial?: DeviceLogin) {
  let value = initial
  let writes = 0
  const store: DeviceStore = {
    exists: async () => !!value,
    load: async () => {
      if (!value) throw Error('no data')
      return value
    },
    save: async (x) => {
      value = x
      writes++
    },
    clear: async () => {
      value = undefined
    },
  }
  return { store, get: () => value, writes: () => writes }
}

function fixture(device: DeviceStore) {
  const state = {
    launches: 0,
    logins: 0,
    queries: 0,
    offline: false,
    refresh: 'rotated-first',
    mounts: [] as DeviceLogin[],
    stops: 0,
  }
  const service = openListService(
    'isolated',
    {
      binaryState: async () => 'installed',
      installOpenList: async () => {
        throw Error('unexpected download')
      },
      launchOpenList: async (_home, _s, onClose) => {
        const ended = new AbortController()
        state.launches++
        return {
          port: 12345,
          ended: ended.signal,
          stop: async () => {
            state.stops++
            ended.abort()
            onClose()
          },
          dav: () => ({ endpoint: 'http://127.0.0.1:12345/dav/', username: 'test', password: 'dav-fixture' }),
          mount: async (refresh, drive) => {
            state.mounts.push({ drive, refresh })
            if (state.offline) throw Error('模拟网络错误 ' + refresh)
          },
          currentRefresh: async () => {
            state.queries++
            return state.refresh
          },
        }
      },
      beginOpenListLogin: async (link) => {
        state.logins++
        return { qr: 'fake-qr', poll: async (s) => ({ bucket: await link('initial-qr-token', s) }) }
      },
      webdavArchive: () => ({
        label: 'test',
        list: async () => [],
        read: async () => Buffer.from('test'),
        write: async () => {},
      }),
    },
    device,
  )
  const control = (action: string) => service.control({ action }, signal)
  async function scan(remember = false, s = signal) {
    await control('start')
    const session = await service.login({ drive: 'backup', remember }, signal)
    return (await session.poll(s)).bucket!
  }
  return { service, state, control, scan }
}

test('default QR is temporary, remember the active login only on explicit request', async () => {
  const d = memory()
  const { service, state, control, scan } = fixture(d.store)
  await service.restore()
  assert.equal(state.launches, 0)
  const b = await scan()
  await b.list(signal)
  assert.equal(state.queries, 0)
  assert.equal(d.get(), undefined)
  assert.equal((await service.status()).remembered, false)
  await control('remember')
  assert.deepEqual(d.get(), { drive: 'backup', refresh: 'rotated-first' })
  assert.equal((await service.status()).remembered, true)
  await control('stop')
  assert.equal(d.get(), undefined)
  await assert.rejects(b.list(signal), /已停止/)
  await service.shutdown()
  const fresh = fixture(d.store)
  await fresh.service.restore()
  assert.equal(fresh.state.launches, 0)
})

test('save rotated mount, follow later rotations, restart without QR, reconnect after expiry and explicitly forget', async () => {
  const d = memory()
  const a = fixture(d.store)
  const b = await a.scan(true)
  assert.deepEqual(a.state.mounts, [{ drive: 'backup', refresh: 'initial-qr-token' }])
  assert.deepEqual(d.get(), { drive: 'backup', refresh: 'rotated-first' })
  await b.list(signal)
  assert.equal(d.writes(), 1)
  a.state.refresh = 'rotated-after-read'
  await Promise.all([b.list(signal), b.read('fixture', signal)])
  assert.equal(d.writes(), 2)
  assert.equal(d.get()?.refresh, 'rotated-after-read')
  await a.service.shutdown()
  const next = fixture(d.store)
  next.state.refresh = 'rotated-after-start'
  await next.service.restore()
  assert.equal(next.state.logins, 0)
  assert.equal(next.state.launches, 1)
  assert.deepEqual(next.state.mounts, [{ drive: 'backup', refresh: 'rotated-after-read' }])
  assert.equal((await next.service.status()).drive, '备份盘')
  assert.equal(d.get()?.refresh, 'rotated-after-start')
  let now = 0
  const gateway = archiveGateway(undefined, () => now, { openList: next.service, webdavArchive, browseDav })
  const connect = async () =>
    (await gateway.command({ action: 'connect', kind: 'openlist' }, signal)) as { connected: CloudSession }
  const first = await connect()
  now += 3600001
  await assert.rejects(gateway.command({ action: 'list', id: first.connected.id }, signal), /过期/)
  const second = await connect()
  assert.notEqual(first.connected.id, second.connected.id)
  assert.equal(next.state.mounts.length, 1)
  assert.doesNotMatch(
    JSON.stringify([first, second, await next.service.status()]),
    /rotated-|initial-qr-token|dav-fixture/,
  )
  await next.control('forget')
  assert.equal(d.get(), undefined)
  assert.equal((await next.service.status()).drive, undefined)
  const reboot = fixture(d.store)
  await reboot.service.restore()
  assert.equal(reboot.state.launches, 0)
})

test('an offline or revoked login never triggers a QR prompt or exposes provider errors; retry or forget', async () => {
  const initial = { drive: 'resource', refresh: 'private-value' }
  const d = memory(initial)
  const x = fixture(d.store)
  x.state.offline = true
  await x.service.restore()
  assert.equal(x.state.stops, 1)
  assert.equal(x.state.logins, 0)
  const state = await x.service.status()
  assert.equal(state.phase, 'installed')
  assert.equal(state.remembered, true)
  assert.match(state.notice!, /重试/)
  assert.doesNotMatch(JSON.stringify(state), /private-value/)
  assert.deepEqual(d.get(), initial)
  x.state.offline = false
  await x.control('start')
  assert.equal((await x.service.status()).drive, '资源库')
  await x.service.shutdown()
  const y = fixture(d.store)
  y.state.offline = true
  await y.service.restore()
  await y.control('forget')
  assert.equal(d.get(), undefined)
  assert.equal((await y.service.status()).notice, undefined)
})

test('invalid settings or unreadable records fail closed; no token in public state', async () => {
  for (const item of [
    { drive: 'other', refresh: 'hello' },
    { drive: 'backup', refresh: 'abc\ndef' },
    { drive: 'backup', refresh: 'x'.repeat(16385) },
    null,
    [],
  ])
    assert.equal(validLogin(item), false)
  const d = memory({ drive: 'default', refresh: 'broken' })
  d.store.load = async () => {
    throw Error('private-value')
  }
  const a = fixture(d.store)
  await a.service.restore()
  assert.equal(a.state.launches, 0)
  assert.doesNotMatch(JSON.stringify(await a.service.status()), /private-value/)
  await a.control('forget')
  await a.control('start')
  await assert.rejects(a.service.login({ drive: 'resource', remember: 'true' }, signal), /选项/)
  d.store.save = async () => {
    throw Error('private-value')
  }
  const b = await a.scan(true)
  const status = await a.service.status()
  assert.equal(status.remembered, false)
  assert.match(status.notice!, /未能保存/)
  assert.deepEqual(await b.list(signal), [])
  assert.doesNotMatch(JSON.stringify([status, b.label]), /private-value|rotated-/)
  await a.service.shutdown()
})

test('cancelling a scan during an in-flight encrypted save cannot leave the device remembered', async () => {
  const d = memory()
  const save = d.store.save
  const c = new AbortController()
  d.store.save = async (v) => {
    await save(v)
    c.abort()
  }
  const a = fixture(d.store)
  await assert.rejects(a.scan(true, c.signal), /取消/)
  assert.equal(d.get(), undefined)
  assert.equal((await a.service.status()).phase, 'installed')
  assert.equal(a.state.stops, 1)
})

test('logout waits for archive operations; no stale save after forgetting', async () => {
  const d = memory()
  const a = fixture(d.store)
  const b = await a.scan(true)
  let release!: () => void
  const held = new Promise<void>((r) => {
    release = r
  })
  const save = d.store.save
  d.store.save = async (v) => {
    await held
    await save(v)
  }
  a.state.refresh = 'rotated-later'
  const active = b.list(signal)
  await assert.rejects(a.control('forget'), /归档正在读写/)
  release()
  await active
  await a.control('forget')
  assert.equal(d.get(), undefined)
})

test(
  'Windows DPAPI blob round trips, rejects damaged data, isolates desktop and web, forget is idempotent',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oneonset-device-'))
    try {
      const store = deviceStore(dir, true)
      const value = { drive: 'backup', refresh: 'fixture-refresh-token' }
      await store.save(value)
      assert.deepEqual(await deviceStore(dir, true).load(), value)
      assert.equal(await deviceStore(dir, false).exists(), false)
      const files = await readdir(dir)
      assert.equal(files.length, 1)
      const file = join(dir, files[0])
      const blob = await readFile(file)
      assert.ok(!blob.includes('fixture-refresh-token') && !blob.includes('backup'))
      const browser = deviceStore(dir, false)
      await writeFile(join(dir, 'aliyun-web-v1.bin'), blob)
      await assert.rejects(browser.load(), /Windows|记录/)
      await browser.clear()
      await store.save({ ...value, refresh: 'rotated-value' })
      assert.equal((await store.load()).refresh, 'rotated-value')
      assert.equal((await readdir(dir)).length, 1)
      await writeFile(file, Buffer.from('damaged'))
      await assert.rejects(store.load(), /Windows|记录/)
      await store.clear()
      await store.clear()
      assert.deepEqual(await readdir(dir), [])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
