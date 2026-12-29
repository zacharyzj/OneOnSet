import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { S3Client } from '@aws-sdk/client-s3'
import { archiveRoot, blockBytes } from '../src/archiveProtocol.ts'
import { beginAlipan } from './alipan.ts'
import { s3Archive, s3Settings } from './s3Archive.ts'
import { archiveGateway } from './archive.ts'
import { readLimited } from './archiveTransport.ts'

const signal = new AbortController().signal
const login = { action: 'connect', kind: 'alipan', clientId: 'test-app', clientSecret: 'dummy-secret' }
const data = Buffer.from('OneOnSet test')
const name = 'b-' + createHash('sha256').update(data).digest('hex') + '.bin'
const qr = Buffer.from('89504e470d0a1a0a', 'hex')
const fileApi = '/adrive/v1.0/openFile/'
const fakeStream = async function* () {
  yield data
}
const s3 = {
  kind: 'oss',
  region: 'cn-hangzhou',
  bucket: 'studio-test',
  accessKeyId: 'test-id',
  secretAccessKey: 'dummy-secret',
}
test('Alipan QR, server-only tokens, paged listing, folder creation, single part, completion and readback', async () => {
  const trace: string[] = []
  let time = 10
  let finished = false,
    folder = false
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(init?.redirect, 'error')
    const headers = new Headers(init?.headers)
    const token = headers.get('Authorization')
    const path = url.pathname
    trace.push(path)
    if (url.hostname === 'data.aliyundrive.net') {
      assert.equal(token, null)
      if (init?.method === 'PUT') {
        assert.deepEqual(Buffer.from(init.body as Uint8Array), data)
        return new Response(null, { status: 200 })
      }
      return new Response(data)
    }
    assert.equal(url.origin, 'https://openapi.alipan.com')
    const payload = init?.body ? JSON.parse(String(init.body)) : {}
    if (path.startsWith('/oauth/')) {
      assert.equal(token, null)
      if (path === '/oauth/authorize/qrcode') {
        assert.equal(payload.client_id, 'test-app')
        assert.ok(payload.scopes.includes('file:all:write'))
        assert.ok(!payload.scopes.includes('user:phone'))
        return Response.json({ sid: 'session', qrCodeUrl: url.origin + '/oauth/image' })
      }
      if (path === '/oauth/image') return new Response(qr)
      if (path === '/oauth/qrcode/session/status')
        return Response.json({ status: 'LoginSuccess', authCode: 'test-code' })
      if (path === '/oauth/access_token') {
        assert.equal(payload.client_secret, login.clientSecret)
        if (payload.grant_type === 'refresh_token') assert.equal(payload.refresh_token, 'refresh-only')
        else assert.equal(payload.code, 'test-code')
        return Response.json({ access_token: 'access-only', refresh_token: 'refresh-only', expires_in: 150 })
      }
      throw Error('unexpected path')
    }
    assert.equal(token, 'Bearer access-only')
    if (path === '/adrive/v1.0/user/getDriveInfo')
      return Response.json({ default_drive_id: '1', resource_drive_id: '2' })
    assert.equal(payload.drive_id, '2')
    if (path === fileApi + 'list') {
      if (payload.parent_file_id === 'root') {
        if (!payload.marker) return Response.json({ items: [], next_marker: 'next' })
        assert.equal(payload.marker, 'next')
        return Response.json({ items: folder ? [{ type: 'folder', file_id: 'd', name: archiveRoot }] : [] })
      }
      assert.equal(payload.parent_file_id, 'd')
      return Response.json({
        items: [
          { name: 'unrelated', type: 'file', file_id: '0' },
          { name, type: 'file', file_id: 'f' },
        ],
      })
    }
    if (path === fileApi + 'create') {
      assert.equal(payload.check_name_mode, 'refuse')
      if (payload.type === 'folder') {
        assert.equal(payload.name, archiveRoot)
        folder = true
        return Response.json({ file_id: 'd' })
      }
      assert.deepEqual(payload.part_info_list, [{ part_number: 1 }])
      assert.equal(payload.name, name)
      return Response.json({
        file_id: 'f',
        upload_id: 'u',
        part_info_list: [{ part_number: 1, upload_url: 'https://data.aliyundrive.net/put' }],
      })
    }
    if (path === fileApi + 'complete') {
      assert.equal(payload.file_id, 'f')
      assert.equal(payload.upload_id, 'u')
      finished = true
      return Response.json({ file_id: 'f' })
    }
    if (path === fileApi + 'getDownloadUrl') {
      assert.equal(payload.file_id, 'f')
      return Response.json({ url: 'https://data.aliyundrive.net/read' })
    }
    throw Error('unexpected route ' + path)
  }
  const gateway = archiveGateway(
    { beginAlipan: (input, s) => beginAlipan(input, s, { request, now: () => time }), s3Archive },
    () => time,
  )
  const start = (await gateway.command(login, signal)) as { id: string; qr: string }
  assert.ok(start.qr.startsWith('data:image/png;base64,'))
  const { id } = start
  await assert.rejects(gateway.command({ action: 'list', id }, signal), /授权/)
  const result = await gateway.command({ action: 'poll', id }, signal)
  assert.ok(!/access-only|refresh-only|dummy-secret|test-code/.test(JSON.stringify([start, result])))
  assert.deepEqual(await gateway.command({ action: 'list', id }, signal), [])
  await assert.rejects(gateway.transfer(id, 'write', '../other', fakeStream(), signal))
  await assert.rejects(
    gateway.transfer(
      id,
      'write',
      name,
      (async function* () {
        yield Buffer.from('incorrect')
      })(),
      signal,
    ),
    /校验/,
  )
  await gateway.transfer(id, 'write', name, fakeStream(), signal)
  assert.ok(folder && finished)
  assert.deepEqual(await gateway.command({ action: 'list', id }, signal), [name])
  time += 160000
  assert.deepEqual(await gateway.transfer(id, 'read', name, fakeStream(), signal), data)
  assert.equal(trace.filter((x) => x === '/oauth/access_token').length, 2)
  await gateway.command({ id, action: 'disconnect' }, signal)
  await assert.rejects(gateway.command({ action: 'list', id }, signal), /过期/)
})

test('provider errors do not expose secrets or allow foreign signed links', async () => {
  const request: typeof fetch = async () =>
    Response.json({ sid: 's', qrCodeUrl: 'https://example.org/qr?token=secret' })
  await assert.rejects(beginAlipan(login, signal, { request }), /未返回受支持/)
  await assert.rejects(
    beginAlipan(login, signal, { request: async () => new Response('private-token', { status: 401 }) }),
    /授权失效/,
  )
  await assert.rejects(
    readLimited(
      (async function* () {
        yield new Uint8Array(blockBytes + 1)
      })(),
      blockBytes,
    ),
    /上限/,
  )
  assert.throws(() => s3Settings({ ...s3, region: 'example.invalid/foo' }))
  assert.throws(() => s3Settings({ ...s3, bucket: 'foo@localhost' }))
  assert.throws(() => s3Settings({ ...s3, kind: 's3', endpoint: 'https://example.invalid' }))
})

test('OSS S3 endpoint, listing markers, exact prefix, known content length, expiry and IAM isolation', async (t) => {
  const cfg = s3Settings(s3)
  assert.equal(cfg.endpoint, 'https://s3.oss-cn-hangzhou.aliyuncs.com')
  assert.equal(
    s3Settings({ ...s3, kind: 's3', region: 'us-east-1' }).endpoint,
    'https://s3.us-east-1.amazonaws.com',
  )
  const prefix = archiveRoot + '/'
  let time = 0
  let uploaded = false
  t.mock.method(S3Client.prototype, 'send', async (cmd: { input: Record<string, unknown> }) => {
    const p = cmd.input
    assert.equal(p.Bucket, s3.bucket)
    if (p.Prefix) {
      assert.equal(p.Prefix, prefix)
      return p.Marker
        ? { IsTruncated: false, Contents: [{ Key: prefix + name }, { Key: 'private/' + name }] }
        : { IsTruncated: true, NextMarker: 'next', Contents: [{ Key: 'ignore' }] }
    }
    assert.equal(p.Key, prefix + name)
    if (p.Body) {
      assert.equal(p.ContentLength, data.length)
      uploaded = true
      return {}
    }
    return { Body: { transformToWebStream: () => new Response(data).body } }
  })
  const gateway = archiveGateway({ beginAlipan, s3Archive }, () => time)
  const result = (await gateway.command({ ...s3, action: 'connect' }, signal)) as {
    connected: { id: string }
    keys: string[]
  }
  const id = result.connected.id
  assert.deepEqual(result.keys, [name])
  assert.doesNotMatch(JSON.stringify(result), /dummy-secret|test-id/)
  await gateway.transfer(id, 'write', name, fakeStream(), signal)
  assert.ok(uploaded)
  assert.deepEqual(await gateway.transfer(id, 'read', name, fakeStream(), signal), data)
  time += 3600001
  await assert.rejects(gateway.command({ id, action: 'list' }, signal), /过期/)
})
