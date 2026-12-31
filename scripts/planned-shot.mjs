// Reuse completed authoring records without running a model or reinterpreting
// historical replies using a newer system prompt.
import { createHash } from 'node:crypto'
import { basename, dirname, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { check, checkedPath, json, keyPattern, label } from './director-files.mjs'
import { voicePlan, nativeDirection, voiceText } from '../src/voiceRoute.ts'
import { requireGuideContent } from '../src/voiceTrack.ts'
import { voiceKey } from '../src/characterVoice.ts'
import { readBlocking, requireMotion } from '../src/motionPlan.ts'

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// Save decisions alongside the replies. No speech assets or credentials
// enter the authoring record. Old sealed drafts retain their exact stamp.
export function planVoices(brief, shots) {
  const locks = new Set((brief.voiceLocks ?? []).map(voiceKey))
  const rows = shots.map((s) => {
    if (!s.dialogue?.trim()) return null
    const plan = voicePlan(
      { ...s, voiceMode: s.voiceMode === 'guided' ? 'guided' : 'auto' },
      {
        style: brief.style + ' ' + (brief.art ?? ''),
        series: brief.series,
        strict: brief.strictTiming,
        locked: s.characters.some((n) => locks.has(voiceKey(n))),
        mode: brief.voiceMode === 'auto' ? undefined : brief.voiceMode,
      },
    )
    if (!plan) return null
    return {
      ...plan,
      ...(plan.route === 'native' ? { cue: nativeDirection(plan, s.voiceDirection, s.seconds) } : {}),
    }
  })
  return rows.some(Boolean) ? { voice: { v: 1, shots: rows } } : {}
}

export async function loadDraft(key, draft) {
  check(
    typeof key === 'string' && keyPattern.test(key) && typeof draft === 'string' && keyPattern.test(draft),
    '项目或分镜草稿名无效。',
  )
  const path = '.local/' + key + '/story/' + draft + '/'
  const read = async (name) => json(await checkedPath(path + name + '.json'), 2 * 1024 ** 2)
  const report = await read('validation')
  const brief = await read('brief')
  check(
    report?.status === 'text-reviewed' &&
      Array.isArray(report.completed) &&
      Number.isInteger(report.shots) &&
      report.shots > 0 &&
      report.shots <= 5000 &&
      report.batches === Math.ceil(report.shots / 8) &&
      report.briefHash === hash(brief),
    '请先核实当前草稿，用 story-session 保存完整的 validation.json。',
  )
  const stages = [
    'outline',
    'script',
    'assets',
    'board',
    ...Array.from({ length: report.batches }, (_, i) => 'review' + (i + 1)),
  ]
  check(stages.length === report.completed.length, '文字复审阶段不完整。')
  const values = {}
  for (const [i, name] of stages.entries()) {
    const reply = await read(name)
    const row = report.completed[i]
    check(
      row?.stage === name &&
        /^[a-f0-9]{64}$/.test(row.promptHash) &&
        reply.promptHash === row.promptHash &&
        reply.value &&
        hash(reply.value) === row.replyHash,
      name + ' 已变化，请保留旧稿并重跑文字复审。',
    )
    values[name] = reply.value
  }
  const script = values.script.body
  const rows = values.board.shots
  check(
    typeof script === 'string' && script.trim() && Array.isArray(rows) && rows.length === report.shots,
    '正文或分镜清单不完整。',
  )
  check(Array.isArray(report.open) && !report.open.length, '文字复审仍有待核问题，请处理并复审。')
  const shots = rows.map((s, i) => {
    const rows = values['review' + (1 + Math.floor(i / 8))].reviews
    const item = Array.isArray(rows) && rows.filter((r) => r.number === i + 1)
    check(
      item?.length === 1 && Array.isArray(item[0].issues) && !item[0].issues.length,
      '第 ' + (i + 1) + ' 镜仍有文字复审问题。',
    )
    check(
      s &&
        typeof s.description === 'string' &&
        typeof s.expectation === 'string' &&
        s.expectation.trim() &&
        Number.isInteger(s.seconds) &&
        s.seconds >= 3 &&
        s.seconds <= 5,
      '分镜时长或预期不完整。',
    )
    return {
      description: s.description,
      expectation: s.expectation,
      ...(typeof s.dialogue === 'string' && s.dialogue.trim() ? { dialogue: s.dialogue.trim() } : {}),
      seconds: s.seconds,
      blocking: readBlocking(s.blocking, s.seconds),
    }
  })
  check(
    !brief.sampleSeconds || brief.sampleSeconds === shots.reduce((total, s) => total + s.seconds, 0),
    '样片总时长已变化。',
  )
  for (const [i, shot] of shots.entries()) requireMotion({ script, shot, next: shots[i + 1] })
  const voice = report.voice
  if (voice !== undefined) {
    const computed = planVoices(
      brief,
      rows.map((s, i) => ({
        ...s,
        ...shots[i],
        voiceDirection:
          typeof s.voiceDirection === 'string' ? s.voiceDirection.trim().slice(0, 280) : undefined,
        beatCue: typeof s.beatCue === 'string' ? s.beatCue.trim().slice(0, 240) : undefined,
        characters: [...new Set(s.characters.map((n) => n.trim()))],
      })),
    ).voice
    check(
      voice?.v === 1 && computed && hash(voice) === hash(computed),
      '配音计划与草稿不符，请先核对原记录。',
    )
  }
  const stamp = hash(
    voice ? [report.briefHash, report.completed, voice] : [report.briefHash, report.completed],
  )
  return { shots, script, stamp, voice }
}

export function checkShot(plan, config, inputs) {
  const { story, seconds, prompt } = config
  const index = story?.shot - 1
  const shot = plan.shots[index]
  check(Number.isInteger(story?.shot) && shot && shot.seconds === seconds, '请核对草稿镜号和镜长。')
  check(
    typeof prompt === 'string' && prompt.trim() && label(story.entry) && story.frameHash === inputs.frame,
    '请查看实际首帧并记录 entry 和 frameHash。',
  )
  check(
    inputs.endFrame
      ? label(story.exit) && story.endHash === inputs.endFrame
      : story.exit === undefined && story.endHash === undefined,
    '请核对指定尾帧的 exit 和 endHash。',
  )
  const voice = plan.voice?.shots[index]
  if (config.nativeVoice) {
    check(voice?.route === 'native' && !config.speech, '本镜未计划单人原生对白，不能同时使用配音引导。')
    check(
      voiceText(prompt).includes(voiceText(voice.words)),
      '原生提示词必须包含本镜完整原句，请查看 --verify 的 cue。',
    )
  } else if (voice?.route === 'guided' || voice?.route === 'native') {
    check(config.speech && inputs?.speech, '画内对白需提供等长独立干声 speech，不能交付无声镜头。')
    if (voice.route === 'native')
      check(
        story.fallback || label(story.guidedReason),
        '改用干声须记录 guidedReason，已驳回原生版请用 voice-review --fallback。',
      )
  } else if (voice?.route === 'offscreen') check(!config.speech, '画外音在剪辑时混入，不送入口型引导。')
  if (story.fallback)
    check(
      !config.nativeVoice && config.speech && voice?.route === 'native',
      '只允许从原生试拍回退一次到配音引导。',
    )
  requireMotion({ shot, script: plan.script, next: plan.shots[index + 1], prompt, states: story })
  const route = voice && (config.speech ? 'guided' : voice.route)
  return {
    draft: story.draft,
    shot: story.shot,
    stamp: plan.stamp,
    reference: hash(story),
    ...(route ? { route } : {}),
  }
}

export async function trialPlan(dir, config, inputs, speech) {
  const key = basename(dir)
  const standalone = dirname(dir) === resolve('.local')
  if (!config.story) {
    check(
      !standalone || !existsSync(resolve(dir, 'story')),
      '该项目含剧情草稿。新试拍需绑定 story 的 draft、shot、entry 和 frameHash，旧任务可以原样找回。',
    )
    return
  }
  check(standalone, '有剧情的 H3 试拍应放在 .local/项目目录名 下。')
  const draft = await loadDraft(key, config.story.draft)
  const binding = checkShot(draft, config, inputs)
  if (binding.route === 'guided') {
    check(speech, '缺少引导音。')
    requireGuideContent(Buffer.from(speech, 'base64'), draft.voice.shots[binding.shot - 1])
  }
  if (config.story.fallback) {
    const { verifyFallback } = await import('./voice-take.mjs')
    await verifyFallback(key, draft, config, inputs)
  }
  return binding
}
