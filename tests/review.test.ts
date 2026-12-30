import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addRange,
  anchor,
  canBind,
  confirmHeard,
  decideIssue,
  reviewResult,
  stepFrame,
  covered,
  emptyReview,
  heardSpans,
  locateIssue,
  mediaKey,
  nextGap,
  pairedTime,
  parseTimecode,
  putFilm,
  segments,
  shotAt,
  timecode,
  validReview,
  type ReviewIssue,
  type Segment,
} from '../src/review.ts'

const one = 'a'.repeat(64),
  two = 'b'.repeat(64)
const before = [
  { id: 'prev', end: 70000 },
  { id: 'door', end: 73000 },
  { id: 'next', end: 76500 },
]
const after = [
  { id: 'prev', end: 68800 },
  { id: 'bridge', end: 72000 },
  { id: 'door', end: 75600 },
  { id: 'next', end: 81000 },
]
const note: ReviewIssue = {
  id: 'entry',
  scope: 'film',
  key: one,
  version: 'A 版',
  kind: 'sync',
  at: 71000,
  shot: anchor(before, 71000),
  text: '核对门前的脚步声',
}

test('以半开区间定位相邻分镜，片长变动按稳定镜头和镜内时码迁移，截掉的片段不猜', () => {
  assert.equal(shotAt(before, 69999)?.i, 0)
  assert.deepEqual(note.shot, { id: 'door', offset: 1000, previous: 'prev', next: 'next' })
  assert.equal(shotAt(before, 73000)?.id, 'next')
  assert.equal(shotAt(before, 76500), undefined)
  assert.equal(locateIssue(note, one, 'film', 76500), 71000)
  assert.equal(locateIssue(note, two, 'film', 81000, after), 73000)
  assert.equal(locateIssue(note, two, 'shot', 3000, undefined, 'door'), 1000)
  assert.equal(locateIssue({ ...note, scope: 'shot' }, two, 'film', 81000, after), 73000)
  assert.equal(locateIssue(note, two, 'film', 81000), undefined)
  assert.equal(locateIssue(note, two, 'film', 81000, [{ id: 'door', end: 1000 }]), undefined)
  assert.equal(locateIssue(note, two, 'film', 81000, after.slice(0, 1)), undefined)
  assert.equal(locateIssue({ ...note, scope: 'shot' }, two, 'shot', 2000, undefined, 'door'), 1000)
  assert.equal(locateIssue({ ...note, scope: 'shot' }, two, 'shot', 2000, undefined, 'next'), undefined)
  assert.equal(canBind(before, 76500), true)
  assert.equal(canBind(before, 79000), false)
  assert.equal(canBind([...before, { id: 'next', end: 78000 }], 78000), false)
  assert.equal(pairedTime(71000, 76500, 81000, 'shots', before, after), 73000)
  assert.equal(pairedTime(71000, 76500, 81000, 'shots', before, after.slice(0, 1)), undefined)
  assert.equal(pairedTime(3700, 5000, 3000, 'time'), 3000)
  assert.equal(pairedTime(1000, 3000, 4500, 'progress'), 1500)
  assert.equal(pairedTime(1000, 0, 4500, 'progress'), undefined)
})
test('分秒、毫秒和长片时码，拒绝错误输入', () => {
  for (const n of [0, 1, 4, 999, 63000, 71012, 3415678, 86400000]) assert.equal(parseTimecode(timecode(n)), n)
  assert.equal(parseTimecode('01:11'), 71000)
  assert.equal(parseTimecode('71.2'), 71200)
  for (const s of ['1:60', '-1', '12ms', '3.1234', '0:', '0:0x', '1700:00'])
    assert.equal(parseTimecode(s), undefined)
})
test('漏听中段或最后一毫秒不得通过，只有实际覆盖的完整区间可确认，确认操作幂等', () => {
  const total = 90553
  assert.deepEqual(segments(total).at(-1), [90000, 90553])
  const first: Segment[] = [
    [0, 70100],
    [70200, 90552],
  ]
  const previous = JSON.stringify(first)
  const partial = confirmHeard([], first, total)
  assert.deepEqual(partial, [
    [0, 70000],
    [80000, 90000],
  ])
  assert.equal(covered(partial, [70000, 80000]), false)
  assert.equal(nextGap(first, total), 70100)
  const filled = addRange(first, 70010, 70300)
  assert.equal(nextGap(filled, total), 90552)
  assert.deepEqual(confirmHeard(partial, filled, total), [[0, 90000]])
  const full = addRange(filled, 90500, total)
  assert.deepEqual(confirmHeard(partial, full, total), [[0, total]])
  assert.equal(nextGap(full, total), undefined)
  assert.deepEqual(confirmHeard(full, [], total), full)
  assert.equal(JSON.stringify(first), previous)
})
test('拖动、倍速、静音、后台和时间跳变不能计作连续听审', () => {
  const start = { at: 70000, wall: 500 }
  const played = { length: 2, start: (i: number) => (i ? 76 : 69.18), end: (i: number) => (i ? 90 : 72.342) }
  const now = { at: 80000, wall: 10610 }
  assert.deepEqual(heardSpans(start, now, true, played), [
    [70000, 72342],
    [76000, 80000],
  ])
  assert.deepEqual(heardSpans(start, now, false, played), [])
  assert.deepEqual(heardSpans(undefined, now, true, played), [])
  assert.deepEqual(heardSpans(start, { at: 80111, wall: 602 }, true, played), [[70000, 70202]])
  assert.deepEqual(heardSpans(start, { at: 55000, wall: 800 }, true, played), [])
})
test('同名新片从头听审，换名同内容可以复用，对整份文件分块计算指纹', async () => {
  const signal = AbortSignal.timeout(20000)
  const body = new Uint8Array(9 * 1024 ** 2)
  const file = new File([body], 'V1.mp4')
  const key = await mediaKey(file, signal)
  assert.equal(key, await mediaKey(new File([body], 'V2.mp4'), signal))
  for (const offset of [0, 4194310, body.length - 1]) {
    const b = body.slice()
    b[offset] = 17
    assert.notEqual(key, await mediaKey(new File([b], 'V1.mp4'), signal))
  }
  await assert.rejects(mediaKey(file, AbortSignal.abort()), { name: 'AbortError' })
})
test('只接受有合法指纹、时码、完整片段和镜号的审片记录', () => {
  const film = { key: one, duration: 76500, map: before, heard: [[0, 70000]] as Segment[] }
  const b = putFilm({ ...emptyReview, issues: [note] }, film)
  assert.equal(validReview(b), true)
  assert.equal(putFilm(b, film).films.length, 1)
  assert.equal(validReview({ ...b, issues: [{ ...note, at: -1 }] }), false)
  assert.equal(validReview({ ...b, issues: [{ ...note, text: 'x'.repeat(301) }] }), false)
  assert.equal(validReview({ ...b, films: [film, film] }), false)
  for (const patch of [
    { key: 'file:///local.mp4' },
    { map: after },
    { heard: [[10000, 100000]] },
    { heard: [[1, 2000]] },
    { duration: Infinity },
  ])
    assert.equal(validReview({ ...b, films: [{ ...film, ...patch }] }), false)
})

test('逐帧定位按底片帧号计算，正反向步进不累积毫秒舍入误差', () => {
  for (const fps of [16, 23.976, 24, 25, 29.97, 30, 48, 50, 60, 120]) {
    let ms = 0
    for (let i = 1; i <= 1440; i++) {
      ms = stepFrame(ms, fps, 1)
      assert.equal(Math.floor((ms * fps) / 1000), i)
      assert.ok(Math.abs(ms - (1000 * i) / fps) < 1.001)
    }
    for (let i = 1439; i >= 0; i--) {
      ms = stepFrame(ms, fps, -1)
      assert.equal(Math.floor((ms * fps) / 1000), i)
    }
    assert.equal(stepFrame(0, fps, -1), 0)
  }
  assert.equal(stepFrame(71000, 24, 1), 71042)
  assert.equal(stepFrame(71042, 24, -1), 71000)
})

test('跨版本复核分别保留处理结果和重开状态，拒绝重复或不合法的历史结论', () => {
  const a = decideIssue(note, one, 'fixed')
  assert.equal(reviewResult(a, two), undefined)
  const b = decideIssue(a, two, 'keep')
  assert.equal(reviewResult(b, one)?.state, 'fixed')
  assert.equal(reviewResult(b, two)?.state, 'keep')
  const saved = JSON.parse(JSON.stringify({ ...emptyReview, issues: [b] }))
  assert.equal(validReview(saved), true)
  const reopened = decideIssue(saved.issues[0], one)
  assert.equal(reviewResult(reopened, one), undefined)
  assert.equal(reviewResult(reopened, two)?.state, 'keep')
  assert.equal(reviewResult(b, one)?.state, 'fixed')
  for (const earlierResults of [[b.result], [{ key: one, state: 'bad' }], null, {}, ['x']])
    assert.equal(validReview({ ...emptyReview, issues: [{ ...b, earlierResults }] }), false)
})
