import assert from 'node:assert/strict'
import test from 'node:test'
import { validReview } from '../src/review.ts'
import {
  auditTasks,
  lipOffset,
  passProblems,
  playbackProblem,
  recordDecision,
  reviewStatus,
  timingProblems,
  validCutReview,
  type AuditContext,
  type CutClip,
  type CutReview,
  type Decision,
} from '../src/cutChecks.ts'
const run: CutClip = {
  id: 'a',
  start: 0,
  end: 4000,
  description: '跑到墙角停住',
  blocking: {
    entry: '奔跑中',
    exit: '停下',
    source: '快跑到墙角停住',
    tempo: 'natural',
    beats: [
      { kind: 'run', at: 0, until: 2.6 },
      { kind: 'stop', at: 2.6, until: 3.4 },
    ],
  },
}
const c: AuditContext = {
  key: 'a'.repeat(64),
  layout: 'b'.repeat(64),
  duration: 8000,
  blockers: [],
  clips: [run, { id: 'b', start: 4000, end: 8000, description: '墙后出现一只猫' }],
}
const tasks = auditTasks(c)
const timing = {
  marks: [0, 2.5, 2.6, 3.5],
  steps: [0.15, 0.49, 0.81, 1.2, 1.49, 1.82, 2.2],
  movement: { subject: 4, background: 4, relative: 8, samples: 32 },
}
const clean: CutReview = {
  v: 1,
  key: c.key,
  layout: c.layout,
  decisions: tasks.map(({ id, start, end, mode }) => ({
    id,
    state: 'pass',
    note: '实看落点正确',
    playback: { start, end, mode, elapsed: end - start, audio: mode !== 'picture' },
    ...(id === 'shot-1' ? { timing } : {}),
  })),
}

test('每个切点前后连播 1.5 秒，短镜截到真实边界。全片三遍模式不可互换', () => {
  assert.deepEqual(
    tasks.map((t) => t.id),
    ['shot-1', 'cut-1', 'shot-2', 'picture', 'audio', 'mix'],
  )
  const join = tasks[1],
    p = clean.decisions[1].playback!
  assert.deepEqual([join.start, join.end], [2500, 5500])
  const short = auditTasks({
    duration: 1900,
    clips: [
      { ...run, end: 700 },
      { id: 'c', start: 700, end: 1900, description: '' },
    ],
  })[1]
  assert.deepEqual([short.start, short.end], [0, 1900])
  for (const invalid of [
    { elapsed: 1500 },
    { start: 2600 },
    { end: 4500 },
    { mode: 'picture' as const },
    { audio: false },
  ])
    assert.ok(playbackProblem(join, { ...p, ...invalid }))
  assert.ok(passProblems(tasks[4], clean.decisions[5]).length)
  assert.ok(playbackProblem(tasks[3], { ...clean.decisions[3].playback!, audio: true }))
  assert.ok(playbackProblem(tasks[5], { ...clean.decisions[5].playback!, audio: false }))
  assert.deepEqual(
    auditTasks({ ...c, silent: '用户明确要无声' })
      .slice(-2)
      .map((t) => t.id),
    ['picture', 'mix'],
  )
})
test('触地慢、运镜替身、偏移、错误次序与裁掉关键动作都不能算合格', () => {
  assert.deepEqual(timingProblems(run, timing), [])
  assert.match(timingProblems(run, { ...timing, steps: [0, 1.4, 2.4] }).join(), /间隔异常/)
  assert.match(
    timingProblems(run, { ...timing, movement: { ...timing.movement, relative: 0.1 } }).join(),
    /运镜/,
  )
  assert.match(
    timingProblems(run, { ...timing, movement: { ...timing.movement, samples: 8 } }).join(),
    /追踪证据不足/,
  )
  assert.ok(timingProblems(run, { ...timing, marks: [0, 2.4, 2.6, 1] }).length)
  assert.match(timingProblems({ ...run, end: 2500 }, timing).join(), /裁掉/)
  assert.match(timingProblems({ ...run, end: 3300 }, timing).join(), /裁掉/)
  assert.deepEqual(
    timingProblems(run, {
      ...timing,
      steps: [],
      movement: undefined,
      reference: '遮挡脚踝时对照肩胯前移和旗杆',
    }),
    [],
  )
  assert.ok(timingProblems(run, { ...timing, steps: [], movement: undefined }).length)
  assert.deepEqual(
    timingProblems(
      { ...run, blocking: { ...run.blocking!, tempo: 'slow' } },
      { ...timing, steps: [0, 1.4, 2.4] },
    ),
    [],
  )
  for (const kind of ['turn', 'speak', 'contact'] as const) {
    const clip = { ...run, blocking: { ...run.blocking!, beats: [{ kind, at: 3.1 }] } }
    assert.match(timingProblems(clip, { marks: [3.9], steps: [] }).join(), /偏离/)
    assert.deepEqual(timingProblems({ ...clip, offset: 1000 }, { marks: [2.1], steps: [] }), [])
  }
})
test('任何存疑、不通过、旧指纹、改切点、未关问题和伪造时段都阻止验收', () => {
  assert.equal(reviewStatus(c, clean).state, 'pass')
  assert.equal(reviewStatus(c).state, 'uncertain')
  assert.equal(reviewStatus({ ...c, blockers: ['走位错位'] }, clean).state, 'reject')
  assert.equal(reviewStatus({ ...c, key: 'd'.repeat(64) }, clean).state, 'reject')
  assert.equal(reviewStatus({ ...c, layout: 'd'.repeat(64) }, clean).state, 'reject')
  const entry: Decision = { id: 'cut-1', state: 'uncertain', note: '看不到支撑点' }
  const pending = recordDecision(clean, entry)
  assert.equal(reviewStatus(c, pending).state, 'uncertain')
  const failed = recordDecision(pending, { ...entry, state: 'reject' })
  assert.equal(reviewStatus(c, failed).state, 'reject')
  assert.throws(() => recordDecision(failed, clean.decisions[1]), /另存新版/)
  assert.equal(reviewStatus(c, recordDecision(pending, clean.decisions[1])).state, 'pass')
  const invalid = { ...clean, decisions: [...clean.decisions, entry] }
  assert.ok(!validCutReview(invalid))
  const film = {
    key: c.key,
    duration: c.duration,
    map: c.clips.map(({ id, end }) => ({ id, end })),
    heard: [],
  }
  const book = { v: 1, issues: [], films: [film] }
  assert.ok(validReview(book))
  assert.ok(validReview({ ...book, films: [{ ...film, checks: clean }] }))
  assert.ok(!validReview({ ...book, films: [{ ...film, checks: invalid }] }))
})

test('画内对白单独复查表情、起音、停顿和收口，不能借无声声明或整片合播跳过', () => {
  const closeup: CutClip = {
    ...run,
    dialogue: '有人吗？',
    blocking: {
      source: '她抬眼问',
      entry: '倾听',
      exit: '闭口',
      tempo: 'natural',
      beats: [
        { kind: 'other', word: 'looks up', at: 0.15 },
        { kind: 'speak', at: 0.5, until: 1.2 },
        { kind: 'speak', at: 2.3, until: 2.9 },
      ],
    },
  }
  const ctx = { ...c, clips: [closeup], duration: 4000 }
  const tasks = auditTasks(ctx)
  assert.match(tasks[0].hint, /口型/)
  assert.doesNotMatch(tasks[0].hint, /脚步/)
  assert.match(auditTasks(c)[0].hint, /脚步/)
  assert.equal(lipOffset(0.29, 0.38), -90)
  assert.equal(lipOffset(1.04, 0.94), 100)
  assert.equal(lipOffset(2.425, 2.3), 125)
  assert.deepEqual(
    tasks.map((d) => d.id),
    ['shot-1', 'lips-1', 'picture', 'audio', 'mix'],
  )
  const decisions = tasks.map<Decision>(({ id, start, end, mode }) => ({
    id,
    state: 'pass',
    note: '核对到第二句才放松',
    playback: { mode, start, end, elapsed: end - start, audio: mode !== 'picture' },
  }))
  const visual = decisions[0],
    lip = decisions[1]
  lip.timing = { marks: [0.5, 1.2, 2.3, 2.9], steps: [], reference: '眉眼逐渐舒展' }
  const book = { ...clean, decisions }
  const result = () => reviewStatus(ctx, book)
  assert.match(result().results[1].problems.join(), /先静音/)
  visual.timing = { marks: [0.2, 0.45, 1.25, 2.3, 2.9], steps: [] }
  assert.equal(result().state, 'pass')
  lip.timing.marks[3] = 2.69
  assert.match(result().results[1].problems.join(), /收口落后声音 210/)
  lip.timing.marks[3] = 2.9
  lip.timing.reference = undefined
  assert.match(result().results[1].problems.join(), /表情/)
  assert.equal(reviewStatus({ ...ctx, silent: '不需要声音' }).state, 'reject')
})
