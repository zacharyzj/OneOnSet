import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { archiveRoot, type CloudSession } from '../src/archiveProtocol.ts'
import { archiveGateway } from './archive.ts'
import { openList } from './openlistService.ts'
import { browseDav, davEntries, davSettings, webdavArchive } from './webdavArchive.ts'

const signal = new AbortController().signal
const login = {
  kind: 'webdav',
  action: 'connect',
  endpoint: 'https://cloud.example/dav/',
  username: '归档',
  password: ' test-password ',
}
const data = Buffer.from('测试影像')
const chunk = 'b-' + createHash('sha256').update(data).digest('hex') + '.bin'
const receipt = 'v-1700000000000-' + objectDigest() + '.json'
function objectDigest() {
  return createHash('sha256').update('test').digest('hex')
}
const folder = '花 & 雨 #1'
const davURL = new URL(login.endpoint)
function row(href: string, dir = false, code = 200) {
  return (
    '<D:response><D:href>' +
    href +
    '</D:href><D:propstat><D:prop><D:resourcetype>' +
    (dir ? '<D:collection/>' : '') +
    '</D:resourcetype></D:prop><D:status>HTTP/1.1 ' +
    code +
    ' result</D:status></D:propstat></D:response>'
  )
}
function multi(...items: string[]) {
  const xml = '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">' + items.join('') + '</D:multistatus>'
  return new Response(xml, { status: 207 })
}

test('WebDAV accepts secure endpoints, encodes each path once and keeps password whitespace', () => {
  const input = { ...login, endpoint: 'https://cloud.example/远程%20磁盘/', path: '/油画/' + folder }
  assert.deepEqual(davSettings(input), {
    url: new URL(
      'https://cloud.example/' + ['远程 磁盘', '油画', folder].map(encodeURIComponent).join('/') + '/',
    ),
    username: login.username,
    password: login.password,
  })
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const endpoint = 'http://' + host + ':5244/dav/'
    assert.equal(davSettings({ ...login, endpoint }).url.href, endpoint)
  }
  for (const endpoint of [
    'http://other.example/',
    'http://192.168.0.1/',
    'file:///c:/',
    'https://bad:password@other.example/',
    'https://cloud.example/?key=value',
    'https://cloud.example/#x',
    'https://cloud.example/dav/%2e%2E',
    'https://cloud.example/%2f',
    'https://cloud.example/%00',
    'https://cloud.example/%zz',
  ]) {
    assert.throws(() => davSettings({ ...login, endpoint }))
  }
  for (const path of ['../dir', 'x/./a', '..', 'x\\y', 'x\ny', 'a/'.repeat(65)])
    assert.throws(() => davSettings({ ...login, path }))
  assert.throws(() => davSettings({ ...login, username: 'user:bad' }))
  assert.throws(() => davSettings({ ...login, password: 'p\nsecret' }))
})

test('DAV XML limits listings to this collection, successful properties and flat archive keys', async () => {
  const response = multi(
    row('/dav/', true),
    row('/dav/' + chunk),
    row('/dav/' + chunk),
    row(receipt),
    row('https://cloud.example/dav/' + encodeURIComponent(folder) + '/', true),
    row('/dav/天&amp;地/', true),
    row('https://other.example/dav/foreign/', true),
    row('/dav/unreadable/', true, 403),
    row('/dav/dont-fetch?x=1', true),
    row('/dav/one/two/', true),
    row('/dav/stale%2Fslash/', true),
    row('/dav/%ZZ', true),
    row('/other/' + chunk),
    row('/dav/other.txt'),
    row('/dav/' + receipt + '.old'),
    '<D:response><D:href>/dav/denied/</D:href><D:status>HTTP/1.1 403 Forbidden</D:status></D:response>',
  )
  const bytes = new Uint8Array(await response.arrayBuffer())
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7))
      c.close()
    },
  })
  const result = await davEntries(new Response(stream), davURL, signal)
  assert.deepEqual(result.keys, [chunk, receipt])
  assert.deepEqual(result.folders.sort(), [folder, '天&地'].sort())
  for (const invalid of [
    '<html/>',
    '<!DOCTYPE D:multistatus><D:multistatus xmlns:D="DAV:"/>',
    '<bad',
    '<multistatus xmlns="DAV:">' + '<a>'.repeat(40),
  ]) {
    await assert.rejects(davEntries(new Response(invalid), davURL, signal), /无法解析/)
  }
})

test('Connection and folder browsing do not write, gateway verifies both directions, no user credentials escape', async () => {
  const calls: string[] = []
  const root = '/dav/' + archiveRoot + '/'
  let created = false,
    stored = Buffer.alloc(0)
  const request: typeof fetch = async (url, options) => {
    assert.equal(options?.redirect, 'manual')
    const headers = new Headers(options?.headers)
    assert.equal(
      headers.get('authorization'),
      'Basic ' + Buffer.from(login.username + ':' + login.password).toString('base64'),
    )
    const target = new URL(String(url))
    assert.equal(target.origin, davURL.origin)
    const method = String(options?.method)
    calls.push(method)
    if (method === 'PROPFIND') {
      if (target.pathname === '/dav/')
        return multi(row('/dav/', true), row('/dav/' + encodeURIComponent(folder) + '/', true))
      assert.equal(target.pathname, root)
      return created ? multi(row(root, true), row(root + chunk)) : new Response(null, { status: 404 })
    }
    if (method === 'MKCOL') {
      assert.equal(target.pathname, root)
      created = true
      return new Response(null, { status: 201 })
    }
    assert.equal(target.pathname, root + chunk)
    if (method === 'PUT') {
      assert.equal(headers.get('if-none-match'), '*')
      if (stored.length) return new Response(null, { status: 412 })
      stored = Buffer.from(options?.body as Uint8Array)
      return new Response(null, { status: 201 })
    }
    assert.equal(method, 'GET')
    return new Response(stored)
  }
  const gateway = archiveGateway(undefined, undefined, {
    openList,
    webdavArchive: (x) => webdavArchive(x, request),
    browseDav: (x, s) => browseDav(x, s, request),
  })
  assert.deepEqual(await gateway.command({ ...login, action: 'browse' }, signal), [folder])
  const start = (await gateway.command(login, signal)) as { connected: CloudSession; keys: string[] }
  const { id } = start.connected
  assert.equal(start.connected.kind, 'webdav')
  assert.doesNotMatch(JSON.stringify(start), /test-password|归档/)
  assert.deepEqual(start.keys, [])
  assert.deepEqual(calls, ['PROPFIND', 'PROPFIND', 'PROPFIND'])
  async function* body(b: Buffer = data) {
    yield b
  }
  await assert.rejects(gateway.transfer(id, 'write', chunk, body(Buffer.from('bad')), signal), /校验失败/)
  await gateway.transfer(id, 'write', chunk, body(), signal)
  await gateway.transfer(id, 'write', chunk, body(), signal)
  assert.deepEqual(await gateway.transfer(id, 'read', chunk, body(), signal), data)
  assert.deepEqual(await gateway.command({ action: 'list', id }, signal), [chunk])
  assert.equal(calls.filter((c) => c === 'MKCOL').length, 1)
  stored = Buffer.from('corrupt')
  await assert.rejects(gateway.transfer(id, 'read', chunk, body(), signal), /校验失败/)
  await gateway.command({ action: 'disconnect', id }, signal)
  await assert.rejects(gateway.command({ action: 'list', id }, signal), /过期/)
})

test('No double root, credentials in redirects or unbounded response bodies', async () => {
  const endpoint = login.endpoint + archiveRoot + '/'
  const client = webdavArchive({ ...login, endpoint }, async (url, o) => {
    if (o?.method === 'GET') return new Response('small', { headers: { 'Content-Length': '999999999' } })
    assert.equal(String(url), endpoint)
    return multi(row(new URL(endpoint).pathname, true))
  })
  assert.deepEqual(await client.list(signal), [])
  await assert.rejects(client.read(chunk, signal), /大小异常/)
  await assert.rejects(client.read('../private', signal), /归档文件名/)
  for (const [code, re] of [
    [401, /拒绝访问/],
    [403, /拒绝访问/],
    [302, /重定向/],
    [507, /空间不足/],
    [429, /过于频繁/],
    [404, /找不到/],
  ] as const) {
    let count = 0
    await assert.rejects(
      browseDav(login, signal, async (_, init) => {
        count++
        assert.equal(init?.redirect, 'manual')
        return new Response('SECRET', {
          status: code,
          headers: { Location: 'https://elsewhere.invalid/SECRET' },
        })
      }),
      re,
    )
    assert.equal(count, 1)
  }
  const stopped = AbortSignal.abort()
  await assert.rejects(
    browseDav(login, stopped, async () => {
      throw Error('not expected')
    }),
    { name: 'AbortError' },
  )
})
