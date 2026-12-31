// A listening record is tied to a single raw take, its script, and its
// actual audio. Keep final-cut playback independent of this pre-edit gate.
import { readFile, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { check, checkedPath, json, keyPattern, label } from './director-files.mjs'
import { verified } from './director-brief.mjs'
import { checkShot } from './planned-shot.mjs'
import { validListening, listeningStatus, dialogueTiming } from '../src/dialogueReview.ts'
import { hasAudioTrack } from '../src/voiceTrack.ts'
import { inputIdentity, workflowIdentity } from '../src/renderIdentity.ts'

const digest = (data) => createHash('sha256').update(data).digest('hex')
const validName = (v) => typeof v === 'string' && keyPattern.test(v)
export async function inspectVoice(key, draft, name, postName) {
  check(validName(key) && validName(name), '项目或镜头名无效。')
  const root = '.local/' + key + '/'
  const read = async (file) => json(await checkedPath(root + file), 2 * 1024 ** 2)
  const config = await read(name + '.json')
  const r = await read(name + '.receipt.json')
  const recipe = r.recipe
  const shot = config.story?.shot
  const plan = draft.voice?.shots[shot - 1]
  check(plan && plan.route !== 'offscreen', '请在最终混音中检查画外音。旧稿不补造配音计划。')
  check(
    r.state === 'done' &&
      r.name === name &&
      recipe?.workflow &&
      recipe.prompt === config.prompt &&
      recipe.seconds === config.seconds &&
      config.seed === recipe.seed &&
      r.fingerprint === recipe.fingerprint &&
      recipe.fingerprint === digest(inputIdentity(recipe)) &&
      recipe.workflowHash === digest(workflowIdentity(recipe.workflow)),
    '回执未完成或与原工作流不一致。',
  )
  const actual = checkShot(draft, config, recipe.inputs)
  check(
    Object.entries(actual).every(([k, v]) => r.story?.[k] === v),
    '配音审核与试拍绑定不符。',
  )
  const native = !!config.nativeVoice
  const raw = recipe.outputHash
  const voice = native ? raw : recipe.inputs.speech
  check(
    native === !!recipe.h3Native &&
      native === r.settings?.audio &&
      native === !!recipe.workflow['91']?.inputs?.audio &&
      native === !recipe.inputs.speech &&
      (native ? !recipe.workflow['125'] : recipe.workflow['125']?.class_type === 'LoadAudio') &&
      r.inputs?.speech === recipe.inputs.speech,
    '原生音轨、独立配音或生成回执不一致。',
  )
  const video = await verified(key, { path: root + name + '.mp4', sha256: raw }, ['.mp4'])
  check(video.size <= 128 * 1024 ** 2, '原片过大，请检查 H3 试拍文件。')
  if (!native) {
    check(validName(config.speech), '干声文件名无效。')
    await verified(key, { path: root + config.speech + '.wav', sha256: voice }, ['.wav'])
  }
  const embedded = hasAudioTrack(await readFile(video.path))
  const binding = {
    v: 1,
    take: name,
    shot,
    stamp: draft.stamp,
    route: actual.route,
    raw,
    voice,
    fingerprint: recipe.fingerprint,
  }
  const result = { config, binding, plan: { ...plan, route: actual.route } }
  if (postName !== undefined) {
    check(!native && validName(postName) && postName !== name, '仅配音引导版可附上口型后期记录。')
    const previous = await inspectVoice(key, draft, name)
    check(previous.reviewHash, '先记录底片实听和实际开合，再复核口型后期。')
    const file = await checkedPath(root + postName + '.post.json')
    const record = await json(file)
    check(
      record.v === 1 &&
        ['musetalk', 'latentsync'].includes(record.method) &&
        record.name === postName &&
        record.shot === name &&
        record.inputHash === raw &&
        record.voiceHash === voice &&
        record.frames === r.settings.frames &&
        record.fps === r.settings.fps,
      '口型后期与原始底片、干声或帧数不对应。',
    )
    await verified(key, { path: root + postName + '.mp4', sha256: record.outputHash }, ['.mp4'])
    Object.assign(binding, {
      post: postName,
      postHash: record.outputHash,
      receiptHash: digest(await readFile(file.path)),
      sourceReview: previous.reviewHash,
    })
  }
  const file = await checkedPath(root + (postName ?? name) + '.voice.json').catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  const issues = []
  if (embedded !== native) issues.push(native ? '原生视频缺少音轨。' : '引导版底片意外带声，不能重复混音。')
  if (!file)
    return { ...result, state: issues.length ? 'reject' : 'uncertain', issues: [...issues, '待实听记录。'] }
  const evidence = await json(file)
  check(
    evidence?.post === postName && Object.entries(binding).every(([k, v]) => evidence?.[k] === v),
    '听审依据与本次底片、草稿或干声不符。',
  )
  const { listening, marks, lips, note } = evidence
  check(
    validListening(listening) && label(note) && note.trim().length >= 4 && note.length <= 600,
    '请填写实听内容、听审分项以及具体时刻和依据。',
  )
  check(
    [marks, lips].every((a) => Array.isArray(a) && a.length <= 120 && a.every(Number.isFinite)),
    '起止秒数应为数值数组。',
  )
  const { issues: explicit, pending } = listeningStatus(plan, listening)
  issues.push(...explicit)
  if (!marks.length || !lips.length) pending.push('缺少实听或实看秒数。')
  else {
    issues.push(...dialogueTiming(result.plan, marks, config.seconds))
    if (
      lips.length !== marks.length ||
      lips.some(
        (v, i) =>
          v < 0 ||
          v > config.seconds ||
          Math.abs(v - marks[i]) > 0.125001 ||
          (i > 0 && (i % 2 ? v <= lips[i - 1] : v < lips[i - 1])),
      )
    )
      issues.push('实际开合与对白偏差超过 125 毫秒或分段不匹配。')
  }
  const state = issues.length ? 'reject' : pending.length ? 'uncertain' : 'pass'
  return {
    ...result,
    state,
    issues: [...issues, ...pending],
    reviewHash: digest(await readFile(file.path)),
    note,
  }
}

// Also discover older configurations without an index, including a pending
// submission. A new session must not use a different filename for a retry.
export async function findFallback(key, binding) {
  check(validName(key) && validName(binding.take), '回退来源无效。')
  const root = '.local/' + key + '/'
  const dir = await checkedPath(root.slice(0, -1), true)
  const entries = await readdir(dir.path, { withFileTypes: true })
  const results = []
  for (const row of entries) {
    const target = row.name.slice(0, -5)
    if (!row.isFile() || !row.name.endsWith('.json') || !validName(target) || target === binding.take)
      continue
    const config = await json(await checkedPath(root + row.name), 1024 ** 2).catch(() => null)
    const from = config?.story?.fallback
    if (from?.take !== binding.take || from.raw !== binding.raw) continue
    const file = await checkedPath(root + target + '.receipt.json').catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    const status = file ? (await json(file, 2 * 1024 ** 2)).state : 'prepared'
    results.push({ take: target, state: status })
  }
  return results
}

export async function verifyFallback(key, draft, config, inputs) {
  const from = config.story.fallback
  check(validName(from?.take) && typeof from.reviewHash === 'string', '缺少回退来源或听审凭证。')
  const old = await inspectVoice(key, draft, from.take)
  check(
    old.binding.route === 'native' &&
      old.state === 'reject' &&
      old.reviewHash === from.reviewHash &&
      old.binding.raw === from.raw &&
      old.binding.shot === config.story.shot &&
      old.config.story.draft === config.story.draft &&
      old.config.story.frameHash === inputs.frame &&
      old.config.story.endHash === inputs.endFrame &&
      old.config.seed === config.seed &&
      old.config.ratio === config.ratio &&
      old.config.resolution === config.resolution,
    '回退必须对应同一原生问题版、分镜、首尾图、种子及听审依据。',
  )
}
