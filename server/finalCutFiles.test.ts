import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, link, rename, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { finalCutFiles } from './finalCutFiles.ts'
function pack(sourceId: string, title: string) {
  const header = Buffer.from(
    JSON.stringify({
      sourceId,
      title,
      width: 1080,
      height: 1920,
      fps: 24,
      assets: [],
      shots: [{ duration: 2, frame: 12, raw: 12, cut: 12, fx: 12 }],
    }),
  )
  const size = Buffer.alloc(4)
  size.writeUInt32LE(header.length, 0)
  return Buffer.concat([Buffer.from('MUXUCUT1'), size, header, Buffer.alloc(48)])
}
test('定稿发现只查看注册 release 的同项目剪辑，版本号数值排序，选择后再次核对文件', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'oneonset-cuts-')))
  t.after(() => rm(base, { force: true, recursive: true }))
  const dir = join(base, 'release')
  const id = crypto.randomUUID(),
    other = crypto.randomUUID()
  const s = AbortSignal.timeout(60000)
  const catalog = finalCutFiles(base)
  assert.deepEqual(await catalog.list(id, s), [])
  assert.deepEqual(await finalCutFiles('').list(id, s), [])
  await mkdir(dir)
  const v = join(dir, 'new.muxucut')
  await writeFile(v, pack(id, '成片 V7.10'))
  await writeFile(join(dir, 'prev.muxucut'), pack(id, '成片 V7.9'))
  await writeFile(join(dir, 'other.muxucut'), pack(other, '另一部电影 V8'))
  await writeFile(join(dir, 'broken.muxucut'), 'MUXUCUT1')
  await writeFile(join(dir, '.temp.muxucut'), pack(id, '隐藏版本 V10'))
  await writeFile(join(dir, 'video.mp4'), pack(id, '非剪辑 V11'))
  await mkdir(join(dir, 'old'))
  await writeFile(join(dir, 'old', 'temp.muxucut'), pack(id, '旧目录 V12'))
  const original = join(base, 'outside.muxucut')
  await writeFile(original, pack(id, '目录外的剪辑 V13'))
  await link(original, join(dir, 'hard-link.muxucut'))
  const found = await catalog.list(id, s)
  assert.deepEqual(
    found.map((i) => i.title),
    ['成片 V7.10', '成片 V7.9'],
  )
  assert.deepEqual(await catalog.list('../', s), [])
  const choice = { key: found[0].key, sourceId: id }
  assert.deepEqual(await catalog.locate(choice, s), { path: v, bytes: found[0].fileBytes })
  assert.ok(!JSON.stringify(found).includes(base))
  await assert.rejects(catalog.locate({ ...choice, sourceId: other }, s), /找不到/)
  await assert.rejects(catalog.locate({ ...choice, key: '../outside.muxucut' }, s), /找不到/)
  await assert.rejects(catalog.list(id, AbortSignal.abort()), { name: 'AbortError' })
  await writeFile(v, pack(id, '成片 V7.11'))
  await assert.rejects(catalog.locate(choice, s), /找不到/)
  const fresh = await catalog.list(id, s)
  await rename(v, join(base, 'moved.muxucut'))
  await assert.rejects(catalog.locate({ key: fresh[0].key, sourceId: id }, s), /找不到/)
})
