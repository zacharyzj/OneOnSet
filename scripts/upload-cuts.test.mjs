import { test } from 'node:test'
import assert from 'node:assert/strict'
import { uploadCuts } from './upload-cuts.mjs'
const file = { name: '一.muxucut', body: new Blob(['cut']) }
test('create directories, skip existing, upload without readback', async () => {
  const calls = []
  const codes = [404, 201, 404, 201, 207, 404, 201]
  await uploadCuts('系列', [file, { ...file, name: '二.muxucut' }], async (method, path, body) => {
    calls.push(method)
    if (method === 'PUT') {
      assert.equal(
        path,
        'OneOnSet-Archives-v1/' + encodeURIComponent('系列') + '/' + encodeURIComponent('二.muxucut'),
      )
      assert.equal(body, file.body)
    }
    return codes.shift()
  })
  assert.deepEqual(calls, ['PROPFIND', 'MKCOL', 'PROPFIND', 'MKCOL', 'PROPFIND', 'PROPFIND', 'PUT'])
})
test('fail closed on lookup or upload failure', async () => {
  for (const codes of [[403], [207, 207, 404, 412], [207, 207, 404, 500]]) {
    await assert.rejects(
      uploadCuts('系列', [file], async () => codes.shift()),
      /HTTP/,
    )
    assert.equal(codes.length, 0)
  }
})
test('reject traversal and duplicate names before requests', async () => {
  for (const folder of ['..', 'a/b', '%2e%2e']) await assert.rejects(uploadCuts(folder, [file]), /无效/)
  await assert.rejects(uploadCuts('系列', [file, file]), /文件名不同/)
})
