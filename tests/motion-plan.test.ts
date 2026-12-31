import assert from 'node:assert/strict'
import test from 'node:test'
import { motionConflicts, readBlocking, requireMotion, type MotionShot } from '../src/motionPlan.ts'
import { parseImportedShots } from '../src/skills.ts'
import { planAmbience } from '../src/ambience.ts'

const script = '少女向右奔跑，突然收步停稳。她转头看向身后。'
const shot: MotionShot = {
  seconds: 4,
  description: '少女向右奔跑。',
  expectation: '临近急收步，切停下后的双人镜头。',
  blocking: {
    source: '少女向右奔跑，突然收步停稳',
    entry: '正在跑',
    exit: '已站稳',
    next: '站定',
    tempo: 'natural',
    beats: [
      { kind: 'run', at: 0, until: 2.6 },
      { kind: 'stop', at: 2.6, until: 3.5 },
    ],
  },
}
const next: MotionShot = {
  seconds: 3,
  description: '转头看向身后',
  blocking: {
    source: '她转头看向身后',
    entry: '站定',
    exit: '面向左侧',
    tempo: 'natural',
    beats: [{ kind: 'turn', at: 0.5 }],
  },
}
const prompt = 'She runs to the right, then brakes and stops on both feet. No slow motion.'
const states = { entry: '正在跑', exit: '已站稳', next: '站定' }
const good = { script, shot, next, prompt, states }
test('核对原句、分镜、实发动作、实看参考状态和下镜计划，分镜不能替实发补词', () => {
  assert.deepEqual(motionConflicts(good), [])
  for (const p of [
    'She runs swiftly. The camera stops.',
    'She keeps running without stopping.',
    '少女向右快跑，镜头急停。',
    '少女一直奔跑，不要收步。',
  ])
    assert.throws(() => requireMotion({ ...good, prompt: p }), /提示词缺少收步/)
  assert.throws(() => requireMotion({ ...good, prompt: 'She stops, then runs away.' }), /顺序冲突/)
  assert.throws(() => requireMotion({ ...good, prompt: '少女全程冲刺，双脚急停。' }), /顺序冲突/)
  assert.throws(
    () =>
      requireMotion({
        ...good,
        shot: { ...shot, blocking: { ...shot.blocking!, beats: shot.blocking!.beats.slice(0, 1) } },
      }),
    /计划时刻/,
  )
  assert.throws(() => requireMotion({ ...good, script: '人物转头' }), /原文/)
  assert.throws(
    () => requireMotion({ ...good, shot: { ...shot, expectation: '向右跑' } }),
    /分镜描述缺少收步/,
  )
  assert.throws(
    () => requireMotion({ ...good, next: { ...next, blocking: { ...next.blocking!, entry: '已在室内' } } }),
    /下镜首帧设计/,
  )
  for (const key of ['entry', 'exit', 'next'])
    assert.throws(() => requireMotion({ ...good, states: { ...states, [key]: '人物已走出' } }), /实看状态/)
  assert.throws(() => requireMotion({ ...good, prompt: 'She runs in slow motion and stops' }), /常速/)
  assert.doesNotThrow(() => requireMotion({ ...good, prompt: '她向右疾跑后停稳。相机缓慢横移。' }))
})
test('历史镜头不用补录新数据，明确的急收步仍能拦下漏拍，其他动作检查指定词', () => {
  assert.deepEqual(
    motionConflicts({ shot: { seconds: 3, description: '在深夜里走向小屋' }, prompt: 'At night' }),
    [],
  )
  assert.throws(
    () => requireMotion({ shot: { ...shot, blocking: undefined }, prompt: 'running swiftly' }),
    /收步/,
  )
  assert.throws(
    () => requireMotion({ shot: { seconds: 3, description: '窗外小雨', needsBlocking: true } }),
    /新分镜缺少动作/,
  )
  assert.deepEqual(
    motionConflicts({
      shot: {
        seconds: 3,
        description: '小鹿已站稳，抬眼向前看',
        blocking: {
          source: '小鹿已站稳',
          entry: '站立',
          exit: '望向前方',
          tempo: 'natural',
          beats: [{ kind: 'other', at: 1, word: 'looks ahead' }],
        },
      },
      prompt: 'She looks ahead.',
    }),
    [],
  )
  const plan = readBlocking(
    {
      source: '合上相册',
      entry: '翻页',
      exit: '合上',
      tempo: 'natural',
      beats: [{ kind: 'other', at: 1, word: 'closes the album' }],
      extra: '去掉',
    },
    3,
  )
  assert.ok(!Object.hasOwn(plan, 'extra'))
  assert.throws(
    () =>
      requireMotion({ shot: { description: '合上相册', seconds: 3, blocking: plan }, prompt: 'He reads.' }),
    /closes the album/,
  )
  for (const beats of [
    [{ kind: 'run', at: 3 }],
    [{ kind: 'other', at: 1 }],
    [
      { kind: 'turn', at: 2 },
      { kind: 'turn', at: 1 },
    ],
    [{ kind: 'run', at: 1, until: 0 }],
    [],
  ])
    assert.throws(() => readBlocking({ ...plan, beats }, 3))
  assert.deepEqual(
    parseImportedShots([{ ...shot, scene: '田埂', characters: ['少女'], camera: '低机位' }], 5)[0].blocking,
    shot.blocking,
  )
})
test('人类奔跑只用交替脚步，包含旧 gallop 标记时也在收步前停止，不移除真正的马蹄声', () => {
  const actor = {
    ...shot,
    id: 'one',
    scene: '乡间',
    camera: '跟拍',
    characters: ['少女'],
    dialogue: '',
    cues: [{ kind: 'gallop' as const, start: 0, end: 4, source: 'plan' as const }],
  }
  const audio = planAmbience({ body: '', shots: [actor] }, 0)
  const steps = audio.events.filter((a) => a.kind === 'step')
  assert.ok(steps.length >= 6 && steps.every((a) => a.time < 2.6))
  assert.ok(!audio.events.some((e) => e.kind === 'hoof'))
  const legacy = {
    ...actor,
    blocking: undefined,
    description: '雾蓝衣角、布鞋抢进前景，脚掌交替着地带起水花，最后一步收住。',
    cues: [...actor.cues, { kind: 'gallop' as const, source: 'observed' as const, start: 0.75, end: 2.3 }],
  }
  const events = planAmbience({ body: '', shots: [legacy] }, 0).events
  const footfalls = events.filter((e) => e.kind === 'step')
  assert.ok(footfalls.length >= 4 && footfalls.every((e) => e.time > 0.75 && e.time < 2.3))
  assert.ok(!events.some((e) => e.kind === 'hoof'))
  const horse = { ...actor, characters: ['骏马'], description: '骏马踏雪飞奔。' }
  assert.ok(planAmbience({ body: '', shots: [horse] }, 0).events.some((e) => e.kind === 'hoof'))
})

test('面部表演中的停住嘴部动作或停下说话不触发收步，真实停下仍须出现在实发动作里', () => {
  const dialogue: MotionShot = {
    seconds: 4,
    description: '她开口轻声说话，停住嘴部动作。',
    expectation: '停下说话，目光停住。',
    blocking: {
      tempo: 'natural',
      source: '她开口叮嘱',
      entry: '闭口',
      exit: '闭口',
      beats: [{ kind: 'speak', at: 0.4, until: 1.9 }],
    },
  }
  assert.deepEqual(motionConflicts({ shot: dialogue, prompt: 'She speaks then listens.' }), [])
  assert.match(
    motionConflicts({
      shot: { ...dialogue, blocking: { ...dialogue.blocking!, beats: [{ kind: 'speak', at: 0.5 }] } },
    }).join(),
    /起音和尾音/,
  )
  assert.match(
    motionConflicts({
      shot: { ...dialogue, description: '她走到柜台停下，开口说话。' },
      prompt: 'She speaks.',
    }).join(),
    /收步/,
  )
})

test('有台词的真人分镜要核开合，旁白、环境声和画外音不要求听者对嘴', () => {
  const shot: MotionShot = {
    seconds: 4,
    description: '他守在楼下',
    blocking: { source: '他守在楼下', tempo: 'still', entry: '仰望', exit: '仰望', beats: [] },
  }
  for (const dialogue of ['爸爸：好消息！', '你好！'])
    assert.match(motionConflicts({ shot: { ...shot, dialogue } }).join(), /画内对白缺少/)
  for (const dialogue of ['爸爸（画外音）：好消息！', '旁白：天暗了。', '音效：响铃', '无台词'])
    assert.deepEqual(motionConflicts({ shot: { ...shot, dialogue } }), [])
})
