import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CloudSession, ScanLogin } from '../src/archiveProtocol.ts'
import { archiveGateway } from './archive.ts'
import type { Bucket } from './archiveTransport.ts'
import { webdavArchive, browseDav } from './webdavArchive.ts'
import { binaryPath, binaryState, installOpenList, openListBuild } from './openlistInstall.ts'
import { beginOpenListLogin } from './openlistAuth.ts'
import { openListService } from './openlistService.ts'
const signal = new AbortController().signal
const login = { action: 'connect', kind: 'openlist', login: true, drive: 'backup' }
const imageURL = 'https://openapi.alipan.com/test-qr'
const sid = 'test-session-id'
const issued = (text = imageURL) => {
  const headers = new Headers()
  headers.append('Set-Cookie', 'server_use=true; Path=/; Secure')
  headers.append('Set-Cookie', 'driver_txt=alicloud_qr; HttpOnly')
  headers.append('Set-Cookie', 'unrelated=do-not-forward; Path=/')
  return Response.json({ sid, text }, { headers })
}
function api(states: string[], badCallback = false): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input))
    assert.equal(init?.redirect, 'error')
    if (url.hostname === 'api.oplist.org') {
      if (url.pathname === '/alicloud/requests') {
        assert.equal(url.searchParams.get('driver_txt'), 'alicloud_qr')
        assert.equal(url.searchParams.get('server_use'), 'true')
        return issued()
      }
      assert.equal(url.pathname, '/alicloud/callback')
      assert.equal(url.searchParams.get('code'), sid)
      assert.equal(url.searchParams.get('sid'), sid)
      assert.equal(new Headers(init?.headers).get('cookie'), 'server_use=true; driver_txt=alicloud_qr')
      return badCallback
        ? new Response('provider-secret', { status: 400 })
        : Response.json({ refresh_token: 'fake-refresh', access_token: 'fake-access' })
    }
    assert.equal(url.hostname, 'openapi.alipan.com')
    assert.equal(new Headers(init?.headers).has('cookie'), false)
    if (url.href === imageURL) return new Response(Buffer.from('ffd8ff', 'hex'))
    assert.equal(url.pathname, '/oauth/qrcode/' + sid + '/status')
    return Response.json({ status: states.shift(), authCode: 'do-not-expose' })
  }
}

function setup(states = ['LoginSuccess'], failMount = false) {
  let installed = false,
    mounts = 0,
    stops = 0
  const waiting = { stop: false }
  let resume: (() => void) | undefined
  const store: Bucket = {
    label: 'test',
    list: async () => {
      if (waiting.stop)
        await new Promise<void>((r) => {
          resume = r
        })
      return []
    },
    read: async () => Buffer.from('test'),
    write: async () => {},
  }
  const service = openListService('test-home', {
    binaryState: async () => (installed ? 'installed' : 'missing'),
    installOpenList: async (home, _s, report) => {
      assert.equal(home, 'test-home')
      report(123)
      installed = true
    },
    launchOpenList: async (home, _s, close) => {
      assert.equal(home, 'test-home')
      if (!installed) throw Error('请安装')
      const ending = new AbortController()
      return {
        port: 42321,
        ended: ending.signal,
        stop: async () => {
          stops++
          ending.abort()
          close()
        },
        dav: () => ({ username: 'fixture', password: 'never-emit', endpoint: 'http://127.0.0.1:42321/dav/' }),
        mount: async (refresh, drive) => {
          assert.equal(refresh, 'fake-refresh')
          assert.equal(drive, 'backup')
          mounts++
          if (failMount) throw Error('挂载失败')
        },
      }
    },
    beginOpenListLogin: (link, s) => beginOpenListLogin(link, s, api(states)),
    webdavArchive: (input) => {
      assert.equal(input.password, 'never-emit')
      return store
    },
  })
  const gateway = archiveGateway(undefined, undefined, { openList: service, webdavArchive, browseDav })
  const control = (action: string) =>
    service.control({ action, home: 'ignored', url: 'https://ignored.invalid' }, signal)
  return { service, gateway, control, waiting, resume: () => resume?.(), counts: () => [mounts, stops] }
}
test('OpenList install and start are explicit, QR polling stays server-side, reconnect until stop', async () => {
  const { gateway, service, control, counts, waiting, resume } = setup([
    'WaitLogin',
    'ScanSuccess',
    'LoginSuccess',
  ])
  const command = (x: Record<string, unknown>) => gateway.command(x, signal)
  assert.equal((await control('status')).phase, 'missing')
  await assert.rejects(command(login), /先启动/)
  await assert.rejects(control('unknown'), /不支持/)
  const installing = control('install')
  const concurrent = assert.rejects(control('start'), /其他操作/)
  assert.equal((await service.status()).phase, 'installing')
  await concurrent
  assert.equal((await installing).received, 123)
  assert.equal((await control('start')).phase, 'running')
  assert.equal((await control('start')).phase, 'running')
  await assert.rejects(command({ ...login, drive: 'unknown' }), /云盘类型/)
  await assert.rejects(command({ ...login, login: false }), /授权/)
  const start = (await command(login)) as ScanLogin
  const poll = { action: 'poll', id: start.id }
  assert.match(start.qr, /^data:image\/jpeg;base64,/)
  assert.deepEqual(await command(poll), { scanned: false })
  assert.deepEqual(await command(poll), { scanned: true })
  const done = (await command(poll)) as { connected: CloudSession }
  assert.equal(done.connected.kind, 'openlist')
  assert.match(done.connected.label, /备份盘/)
  assert.deepEqual(await command(poll), done)
  await command({ action: 'disconnect', id: start.id })
  const status = await service.status()
  assert.equal(status.drive, '备份盘')
  await assert.rejects(command(login), /已有/)
  const reused = (await command({ ...login, login: false })) as { connected: CloudSession; keys: string[] }
  assert.deepEqual(reused.keys, [])
  assert.notEqual(reused.connected.id, start.id)
  assert.doesNotMatch(
    JSON.stringify([start, done, reused, status]),
    /fake-refresh|fake-access|test-session-id|never-emit|do-not-expose/,
  )
  waiting.stop = true
  const listing = command({ action: 'list', id: reused.connected.id })
  await assert.rejects(control('stop'), /读写/)
  resume()
  await listing
  waiting.stop = false
  assert.equal((await control('stop')).phase, 'installed')
  assert.equal((await service.status()).drive, undefined)
  await assert.rejects(command({ action: 'list', id: reused.connected.id }), /已停止/)
  await control('start')
  await assert.rejects(command({ ...login, login: false }), /授权/)
  await service.shutdown()
  assert.deepEqual(counts(), [1, 2])
})
test('Cancelled, failed and obsolete mount sessions cannot silently authorize', async () => {
  const { control, gateway, counts } = setup()
  await control('install')
  await control('start')
  const pending = (await gateway.command(login, signal)) as ScanLogin
  await control('stop')
  await control('start')
  await assert.rejects(gateway.command({ action: 'poll', id: pending.id }, signal), /已停止/)
  assert.deepEqual(counts(), [0, 1])
  await control('stop')
  const other = setup(['LoginSuccess'], true)
  await other.control('install')
  await other.control('start')
  const start = (await other.gateway.command(login, signal)) as ScanLogin
  await assert.rejects(other.gateway.command({ action: 'poll', id: start.id }, signal), /挂载失败/)
  assert.equal((await other.service.status()).phase, 'installed')
  assert.deepEqual(other.counts(), [1, 1])
  const unsupported = openListService('')
  assert.equal((await unsupported.status()).phase, 'unsupported')
  await assert.rejects(unsupported.control({ action: 'install' }, signal), /Windows/)
})
test('Rejects foreign QR origins, repeated redemption, cancelled authorizations and provider payloads', async () => {
  const unused = async () => {
    throw Error('unexpected mount')
  }
  await assert.rejects(
    beginOpenListLogin(unused, signal, async () => issued('https://other.invalid/secret')),
    /授权码/,
  )
  const pending = await beginOpenListLogin(unused, signal, api(['LoginSuccess'], true))
  await assert.rejects(pending.poll(signal), /在线授权暂时不可用/)
  await assert.rejects(pending.poll(signal), /已经使用/)
  const expired = await beginOpenListLogin(unused, signal, api(['QRCodeExpired']))
  await assert.rejects(expired.poll(signal), /过期/)
  await assert.rejects(
    beginOpenListLogin(unused, signal, async () => new Response('secret', { status: 429 })),
    /过于频繁/,
  )
})
test('Pin the installer origin, reject unsafe redirects and preserve the existing program on bad or cancelled downloads', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oneonset-component-'))
  try {
    const exe = binaryPath(home)
    assert.equal(await binaryState(home), 'missing')
    await writeFile(exe, 'previous')
    assert.equal(await binaryState(home, true), 'invalid')
    const install = (op: typeof fetch, s = signal) => installOpenList(home, s, () => {}, op)
    for (const dest of [
      'http://github.com/x',
      'https://github.com.invalid/x',
      'https://bad@github.com/x',
      'https://github.com:9090/x',
    ]) {
      await assert.rejects(
        install(async (url, opt) => {
          assert.equal(url, openListBuild.url)
          assert.equal(opt?.redirect, 'manual')
          return Response.redirect(dest)
        }),
        /不受信任/,
      )
    }
    await assert.rejects(
      install(async () => new Response('not a zip')),
      /校验失败/,
    )
    await assert.rejects(
      install(async () => {
        throw Error('unexpected')
      }, AbortSignal.abort()),
      { name: 'AbortError' },
    )
    assert.deepEqual(await readdir(home), [exe.slice(home.length + 1)])
    assert.equal(await readFile(exe, 'utf8'), 'previous')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
