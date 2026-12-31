import test from 'node:test'
import assert from 'node:assert/strict'
import type { Shot, Project, ComfyModelStatus } from '../src/types.ts'
import { nativeDirection, projectVoicePlan, voicePlan } from '../src/voiceRoute.ts'
import { dialogueTiming, listenProblems, validListening, voiceText } from '../src/dialogueReview.ts'
import { fallbackReason, h3Dialogue, nativeTake } from '../src/h3Dialogue.ts'
import { hasAudioTrack, requireGuideContent } from '../src/voiceTrack.ts'
import { auditTasks, passProblems, type Decision } from '../src/cutChecks.ts'

const p = { style: { name: '现代写实' }, episodes: [{}] } as Project
const s = {
  id: 's',
  characters: ['店主'],
  dialogue: '店主（平静）：打烊了。',
  seconds: 4,
  voiceMode: 'auto',
  blocking: {
    entry: '垂眼',
    exit: '抬眼',
    source: '打烊了。',
    tempo: 'natural',
    beats: [{ kind: 'speak', at: 0.7, until: 1.6 }],
  },
} as Shot
const ready = { ready: true, h3Native: true, h3Audio: true } as ComfyModelStatus
const take = projectVoicePlan(p, s, ready)!
const listening = { heard: '打烊了', clean: true, acting: true, continuity: true, tail: true }
const dry = { audio: new Blob(['voice']), voice: '本地' } as NonNullable<Shot['dubbing']>

test('new single-person live action plans one native line and no spoken stage directions', () => {
  assert.equal(take.route, 'native')
  assert.deepEqual(take.speakers, ['店主'])
  assert.equal(take.words, '打烊了。')
  assert.deepEqual(take.windows, [[0.7, 1.6]])
  const cue = nativeDirection(take, undefined, 4)
  assert.match(cue, /0.7–1.6/)
  assert.doesNotMatch(cue, /店主|平静/)
  assert.equal(cue.split('打烊了').length, 2)
  assert.equal(projectVoicePlan(p, { ...s, voiceMode: undefined }), undefined)
  assert.equal(projectVoicePlan(p, { ...s, dialogue: '无对白' }), undefined)
  assert.equal(voicePlan({ ...s, dialogue: '旁白：天黑了。' }, { mode: 'native' })?.route, 'offscreen')
  assert.equal(voicePlan(s, { style: '动画写实' })?.route, 'guided')
  assert.equal(
    voicePlan({ ...s, dialogue: '这是一段太长的台词，没有办法在这么短的时间内自然说完。' }, { style: '真人' })
      ?.route,
    'guided',
  )
})

test('legacy opt-in, cast locks, dialogue, offscreen and exact cues take priority over the requested trial', () => {
  assert.equal(projectVoicePlan(p, { ...s, voiceMode: undefined }, ready, 'native')?.route, 'native')
  const series = { ...p, episodes: [...p.episodes, ...p.episodes] }
  const locked: Project = { ...p, characterVoices: { 店主: { kind: 'preset', voice: 'Uncle_Fu' } } }
  for (const [project, shot] of [
    [series, s],
    [locked, s],
    [p, { ...s, dubbing: dry }],
    [p, { ...s, characters: ['店主', '客人'] }],
    [p, { ...s, dialogue: '店主：打烊了。\n妈妈（画外音）：是我。' }],
    [p, { ...s, voiceDirection: '这句必须同步' }],
    [p, { ...s, blocking: undefined }],
    [p, { ...s, seconds: 1.7 }],
  ] as [Project, Shot][])
    assert.equal(projectVoicePlan(project, shot, ready, 'native')?.route, 'guided')
  assert.throws(() => nativeDirection({ ...take, route: 'guided' }, undefined, 4))
})

test('the available node combination, user switch and offscreen track govern H3 submission', () => {
  assert.equal(h3Dialogue(p, s, ready).h3Native, true)
  assert.equal(h3Dialogue(p, s, ready).h3Audio, false)
  assert.equal(h3Dialogue(p, s, ready).h3Fallback, true)
  assert.equal(h3Dialogue(p, s, ready, undefined, false).h3Fallback, false)
  const noNative = { ...ready, h3Native: false }
  assert.equal(h3Dialogue(p, s, noNative).h3Audio, true)
  for (const shot of [s, { ...s, dubbing: dry }]) {
    const denied = h3Dialogue({ ...p, h3Audio: false }, shot, noNative)
    assert.equal(denied.h3Audio, false)
    assert.match(denied.issue, /关闭/)
  }
  const end = { ...s, h3EndFrame: 'end' }
  assert.match(h3Dialogue(p, end, ready).issue, /首尾帧/)
  assert.equal(h3Dialogue(p, end, { ...ready, h3LastNative: true }).h3Fallback, false)
  assert.equal(h3Dialogue(p, end, { ...ready, h3LastAudio: true }).h3Audio, true)
  const aside = { ...s, dialogue: '旁白：下雨了。' }
  assert.match(h3Dialogue(p, aside, ready).issue, /画外音/)
  assert.equal(h3Dialogue(p, { ...aside, dubbing: { ...dry, narration: true } }, ready).h3Audio, false)
  assert.match(
    h3Dialogue(p, { ...s, dialogue: '店主：打烊了。\n妈妈（画外音）：是我。' }, ready).issue,
    /画外音/,
  )
})

test('hearing is required even after a complete playback of the right duration', () => {
  const task = auditTasks({
    duration: 4000,
    clips: [{ id: '1', start: 0, end: 4000, description: '低头说话', voice: take, blocking: s.blocking }],
  }).find((t) => t.id === 'voice-1')!
  assert.equal(task.mode, 'audio')
  const decision: Decision = {
    id: task.id,
    state: 'pass',
    note: '原速听完尾音',
    playback: { start: 0, end: 4000, elapsed: 4000, mode: 'audio', audio: true },
  }
  assert.ok(passProblems(task, decision).length)
  assert.ok(passProblems(task, { ...decision, listening: { ...listening, clean: false } }).length)
  assert.deepEqual(passProblems(task, { ...decision, listening }), [])
  assert.equal(validListening({ heard: '打烊了', tail: 'true' }), false)
  assert.equal(validListening({ heard: '打烊了', ok: true }), false)
  assert.equal(voiceText('打 烊，了！'), voiceText(take.words))
  assert.equal(listenProblems(take, { heard: take.words }).length, 4)
  for (const heard of ['打烊', '打烊了，是我。', '打烊了。打烊了。', '打洋了'])
    assert.ok(listenProblems(take, { ...listening, heard }).length)
  for (const field of ['clean', 'acting', 'continuity', 'tail'])
    assert.ok(listenProblems(take, { ...listening, [field]: false }).length)
})

test('actual phrases enforce both ends, exact-clock mode, a complete release and ordered windows', () => {
  assert.deepEqual(dialogueTiming(take, [0.46, 1.84], 4), [])
  for (const marks of [[0.459, 1.6], [0.7, 1.85], [], [0, NaN], [0.5, 0.4]])
    assert.ok(dialogueTiming(take, marks, 4).length)
  assert.deepEqual(dialogueTiming({ ...take, strict: true }, [0.575, 1.725], 4), [])
  assert.ok(dialogueTiming({ ...take, strict: true }, [0.574, 1.6], 4).length)
  assert.match(dialogueTiming({ ...take, windows: [[3, 3.85]] }, [3, 3.9], 4).join(''), /尾字/)
  assert.ok(
    dialogueTiming(
      {
        ...take,
        windows: [
          [0.7, 1.6],
          [1.7, 2.8],
        ],
      },
      [0.7, 1.71, 1.68, 2.8],
      4,
    ).length,
  )
})

test('only a real movie audio handler counts, never a label inside picture data', () => {
  function atom(tag: string, body: Buffer) {
    const hdr = Buffer.alloc(8)
    hdr.writeUInt32BE(body.length + 8, 0)
    hdr.write(tag, 4)
    return Buffer.concat([hdr, body])
  }
  const sound = atom('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('soun')]))
  const mp4 = atom('moov', atom('trak', atom('mdia', sound)))
  assert.equal(hasAudioTrack(mp4), true)
  for (const v of [
    atom('mdat', mp4),
    sound,
    mp4.subarray(0, mp4.length - 1),
    Buffer.alloc(7),
    Buffer.from('soun'),
  ])
    assert.equal(hasAudioTrack(v), false)
})

test('a failed native take remains recoverable and only its first attempt can fall back', async () => {
  const original = { ...s, video: new Blob(['silent']), renderRun: { attempt: 0, h3Native: true } } as Shot
  const result = await nativeTake(original, take, new AbortController().signal)
  assert.equal(result.video, original.video)
  assert.match(fallbackReason(result)!, /缺少音轨/)
  assert.equal(fallbackReason({ ...result, renderRun: { ...result.renderRun!, attempt: 1 } }), undefined)
  assert.equal(fallbackReason({ ...result, renderRun: undefined }), undefined)
  assert.equal(fallbackReason({ ...original, voiceTake: { plan: take, warning: '需实听' } }), undefined)
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(nativeTake(original, take, abort.signal), /abort/i)
})

test('the exact sent dry track must contain samples in every scheduled dialogue window', () => {
  const wav = new Uint8Array(44 + 4 * 32000)
  wav.fill(50, 0, 44)
  assert.throws(() => requireGuideContent(wav, take), /全静音/)
  wav.fill(1, 44 + 3 * 32000)
  assert.throws(() => requireGuideContent(wav, take), /第 1 段/)
  wav.fill(2, 44 + 16000, 44 + 16700)
  assert.doesNotThrow(() => requireGuideContent(wav, take))
  assert.throws(() => requireGuideContent(wav, { ...take, strict: true }), /第 1 段/)
  assert.throws(
    () =>
      requireGuideContent(wav, {
        windows: [
          [0.4, 0.9],
          [1.8, 2.3],
        ],
      }),
    /第 2 段/,
  )
})
