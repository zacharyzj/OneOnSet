import test from 'node:test'
import assert from 'node:assert/strict'
import { displacement, motionTrack } from '../src/motionTrack.ts'

function pair(a: number, b: number) {
  const width = 128,
    height = 48
  const data = new Uint8Array(width * height)
  for (let x = -7; x <= 7; x++)
    for (let y = -7; y <= 7; y++)
      for (const cx of [a, b])
        data[(y + 24) * width + x + cx] = ((x + 7) * 37 + (y + 7) * 23 + x * y * 9) & 255
  return { width, height, data }
}
test('同幅平移不能算人物独立运动，分开测地标和人物，纹理不足不猜', () => {
  const actor = { x: 36, y: 24 },
    post = { x: 88, y: 24 }
  assert.deepEqual(displacement(pair(36, 88), pair(39, 86), actor), { x: 3, y: 0 })
  const same = motionTrack(actor, post),
    different = motionTrack(actor, post)
  for (let n = 0; n < 7; n++) {
    same.sample(pair(36 + n, 88 + n), 80 * n)
    different.sample(pair(36 + 2 * n, 88 - n), 80 * n)
  }
  assert.equal(same.result()?.relative, 0)
  assert.ok(same.result()!.background > 0)
  assert.ok(different.result()!.relative > different.result()!.subject)
  assert.equal(different.result()?.samples, 6)
  const blank = motionTrack({ x: 20, y: 24 }, post)
  blank.sample(pair(36, 88), 0)
  blank.sample(pair(37, 89), 75)
  assert.equal(blank.result(), undefined)
})
