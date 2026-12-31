import {
  dialogueTiming,
  listenProblems,
  routeNames,
  validListening,
  type Listening,
  type VoicePlan,
} from './dialogueReview.ts'
import { actions, type Beat, type Blocking } from './motionBeats.ts'

// All cut times and playback evidence are on the final file's millisecond
// clock. Only observed action times are in seconds from the selected in point.
export type CutClip = {
  id: string
  start: number
  end: number
  offset?: number
  description: string
  expectation?: string
  blocking?: Blocking
  prompt?: string
  dialogue?: string
  voice?: VoicePlan
  voiceHash?: string
}
export type Mode = 'picture' | 'audio' | 'mix'
export type AuditTask = {
  id: string
  label: string
  mode: Mode
  start: number
  end: number
  hint: string
  clip?: CutClip
  lipsFor?: string
  listen?: VoicePlan
}
export type Playback = { mode: Mode; start: number; end: number; elapsed: number; audio: boolean }
export type Movement = { samples: number; subject: number; background: number; relative: number }
export type Timing = {
  marks: number[]
  steps: number[]
  movement?: Movement
  // A real alternative observation, e.g. the hips if feet are occluded.
  reference?: string
}
export type Decision = {
  id: string
  state: 'pass' | 'uncertain' | 'reject'
  note: string
  playback?: Playback
  timing?: Timing
  listening?: Listening
}
export type CutReview = { v: 1; key: string; layout: string; decisions: Decision[] }
export type AuditContext = {
  key: string
  layout: string
  clips: CutClip[]
  duration: number
  silent?: string
  blockers: string[]
}
export const verdicts = { pass: '通过', uncertain: '存疑', reject: '不通过' }
export const boundaryMs = 1500

export function auditTasks({
  clips,
  duration,
  silent,
}: Pick<AuditContext, 'clips' | 'duration' | 'silent'>): AuditTask[] {
  const list: AuditTask[] = []
  for (const [i, clip] of clips.entries()) {
    const next = clips[i + 1]
    const beats = clip.blocking?.beats ?? []
    const speaks = beats.some((b) => b.kind === 'speak')
    const locomotion = beats.some((b) => b.kind === 'walk' || b.kind === 'run' || b.kind === 'stop')
    const hints = ['对照分镜和实发提示，核对首尾状态。']
    if (locomotion) hints.push('看脚步、承重和相对地面的位移，区分人物速度和运镜。')
    if (speaks) hints.push('静音看眉眼和口型，记录每段开始和结束咬字的时刻，区分换气、微笑和说话。')
    if (clip.voice?.route === 'native')
      hints.push('核对先说还是先反应，查看画面下沿是否意外烧入字幕、错字或水印。')
    if (!locomotion && !speaks) hints.push('看动作的起势、落点和收势，区分人物变化和运镜。')
    list.push({
      id: 'shot-' + (i + 1),
      label: '第 ' + (i + 1) + ' 镜 · 动作',
      mode: 'picture',
      start: clip.start,
      end: clip.end,
      clip,
      hint: hints.join(''),
    })
    if (clip.voice && !silent)
      list.push({
        id: 'voice-' + (i + 1),
        label: '第 ' + (i + 1) + ' 镜 · 对白听审',
        mode: 'audio',
        start: clip.start,
        end: clip.end,
        listen: clip.voice,
        hint:
          '先盲听并逐字记录实际对白。再对照说话人、跨镜音色、是否有额外人声、情绪和收音。' +
          (clip.voice.route === 'native'
            ? '原生失败时保留底片，切换一次配音引导。'
            : '配音不合格先返修干声或时码，避免重复生成。'),
      })
    if (speaks && !silent)
      list.push({
        id: 'lips-' + (i + 1),
        label: '第 ' + (i + 1) + ' 镜 · 口型与表情',
        mode: 'mix',
        start: clip.start,
        end: clip.end,
        clip,
        lipsFor: 'shot-' + (i + 1),
        hint: '听辨实际起音与尾音，对照静音时记录的开口和收口。看双唇音、换气、停顿、眼神及面部反应。不要把呼吸或微笑当成说话。',
      })
    if (next)
      list.push({
        id: 'cut-' + (i + 1),
        label: '切点 ' + (i + 1) + ' → ' + (i + 2),
        mode: 'mix',
        start: Math.max(clip.start, clip.end - boundaryMs),
        end: Math.min(next.end, clip.end + boundaryMs),
        hint:
          '连看前后动势、位置、视线、道具和声音。排查瞬移、漏动作、重复起势与速度突变。' +
          (clip.blocking ? ' 镜尾 ' + clip.blocking.exit : '') +
          (next.blocking ? ' → 下镜 ' + next.blocking.entry : ''),
      })
  }
  list.push({
    id: 'picture',
    label: '静音看画面',
    mode: 'picture',
    start: 0,
    end: duration,
    hint: '只看动作速度、叙事因果、视线和跨镜连续性。',
  })
  if (!silent)
    list.push({
      id: 'audio',
      label: '只听声音',
      mode: 'audio',
      start: 0,
      end: duration,
      hint: '画面已隐藏。听语速、停顿、情绪、拟音和环境声是否连贯。',
    })
  list.push({
    id: 'mix',
    label: silent ? '无声终审' : '声画合看',
    mode: 'mix',
    start: 0,
    end: duration,
    hint: silent ? '按无声片意图复看全片。' + silent : '将对白、反应、动作触发与音效合起来看，判断整体节奏。',
  })
  return list
}
const integer = (n: unknown, max = 86400000): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max
const finite = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 86400
const digest = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const note = (s: unknown) => typeof s === 'string' && s.trim().length >= 2 && s.length <= 600
export function validTiming(t: Timing) {
  const m = t?.movement
  return (
    !!t &&
    [t.marks, t.steps].every((a) => Array.isArray(a) && a.length <= 120 && a.every(finite)) &&
    (t.reference === undefined || note(t.reference)) &&
    (m === undefined || (!!m && integer(m.samples) && [m.subject, m.background, m.relative].every(finite)))
  )
}
export function validCutReview(value: unknown): value is CutReview {
  const r = value as CutReview
  if (
    !r ||
    r.v !== 1 ||
    !digest(r.key) ||
    !digest(r.layout) ||
    !Array.isArray(r.decisions) ||
    r.decisions.length > 20003
  )
    return false
  const seen = new Set<string>()
  return r.decisions.every((d) => {
    if (
      !d ||
      typeof d.id !== 'string' ||
      !/^(?:(?:shot|cut|lips|voice)-[1-9]\d{0,3}|picture|audio|mix)$/.test(d.id) ||
      seen.has(d.id) ||
      !note(d.note) ||
      !['pass', 'uncertain', 'reject'].includes(d.state)
    )
      return false
    seen.add(d.id)
    if (d.listening !== undefined && !validListening(d.listening)) return false
    const p = d.playback
    if (d.state === 'pass' && !p) return false
    if (
      p !== undefined &&
      (!p ||
        !['picture', 'audio', 'mix'].includes(p.mode) ||
        !integer(p.start) ||
        !integer(p.end) ||
        p.start >= p.end ||
        !integer(p.elapsed, 172800000) ||
        typeof p.audio !== 'boolean')
    )
      return false
    return d.timing === undefined || validTiming(d.timing)
  })
}

// A discontinuity invalidates a run. Never merge two scrubbed halves of a cut.
export function playbackProblem(task: AuditTask, p: Playback | undefined, silent?: string) {
  if (
    !p ||
    p.mode !== task.mode ||
    p.start !== task.start ||
    p.end !== task.end ||
    p.elapsed + 110 < task.end - task.start
  )
    return '请按本项模式原速完整播放，中途不能跳过。'
  if (p.audio !== (task.mode !== 'picture' && !silent)) return '此遍声音状态不符或未检测到音轨。'
}
export function targets(clip: CutClip) {
  const offset = (clip.offset ?? 0) / 1000
  const seconds = (clip.end - clip.start) / 1000
  return (clip.blocking?.beats ?? []).flatMap((b) => {
    const from = b.at - offset
    // A continuous activity may start before the in point. A distinct
    // action such as braking or speaking must be retained through its end.
    const until = b.until === undefined ? undefined : b.until - offset
    const continuous = b.kind === 'walk' || b.kind === 'run'
    const trimmed =
      from >= seconds ||
      (from < 0 && (!continuous || until === undefined || until <= 0)) ||
      (!continuous && until !== undefined && until > seconds + 0.001)
    const start = trimmed ? from : Math.max(0, from)
    const row = (time: number, tail = false) => ({
      beat: b,
      label: actions[b.kind] + (b.word ? ' ' + b.word : '') + (tail ? '结束' : '开始'),
      time,
      trimmed,
      tail,
    })
    return until === undefined ? [row(start)] : [row(start), row(Math.min(until, seconds), true)]
  })
}

function cadence(beat: Beat, from: number, to: number, t: Timing, slow: boolean) {
  if (beat.kind !== 'walk' && beat.kind !== 'run') return
  const times = t.steps.filter((at) => at >= from - 0.08 && at <= to + 0.08)
  if (!slow && times.length >= 2) {
    const gap = Math.max(...times.slice(1).map((v, i) => v - times[i]))
    const average = (times.at(-1)! - times[0]) / (times.length - 1)
    const run = beat.kind === 'run'
    // Screening thresholds for consecutive alternating landings, not gait
    // prescriptions. Half cycles and occluded feet need a different landmark.
    if (average > (run ? 0.68 : 1.08) || gap > (run ? 0.9 : 1.45) || average < 0.11)
      return actions[beat.kind] + '触地间隔异常，均值 ' + average.toFixed(2) + ' 秒，请复核步频或返修。'
  }
  if (to - from >= 1.1 && times.length < 2 && !t.reference)
    return '请标记连续触地秒数。足部被遮挡时另记可见的肩胯、承重或地面参照。'
}

export function timingProblems(clip: CutClip, t?: Timing) {
  const rows = targets(clip)
  if (rows.some((row) => row.trimmed)) return ['入剪范围已裁掉关键动作，请先调整剪点。']
  if (!rows.length) return []
  if (!t || !validTiming(t) || t.marks.length !== rows.length)
    return ['逐项记录实际可见的动作秒数，缺动作请标为存疑或不通过。']
  const max = (clip.end - clip.start) / 1000
  const slow = clip.blocking?.tempo === 'slow'
  const errors = new Set<string>()
  if (t.steps.some((s, i) => s >= max || (i > 0 && s <= t.steps[i - 1])))
    errors.add('触地秒数应在本镜内严格递增。')
  let previous = -1
  for (const [i, r] of rows.entries()) {
    const observed = t.marks[i]
    const kind = r.beat.kind
    if (observed > max || (!r.tail && observed === max) || (!r.tail && observed < previous))
      errors.add('动作时码超出本镜或顺序有误。')
    if (!r.tail) previous = observed
    const limit = kind === 'contact' || kind === 'speak' ? 0.24 : 0.4
    if (Math.abs(observed - r.time) > limit)
      errors.add(r.label + '偏离计划 ' + Math.abs(observed - r.time).toFixed(2) + ' 秒，请核对触发点或重剪。')
    if (r.tail) {
      const len = observed - t.marks[i - 1]
      const planned = r.time - rows[i - 1].time
      if (len <= 0 || (!slow && len > Math.max(planned * 1.7, planned + 0.28)))
        errors.add(r.label + '时长不符，请复核慢动作或动作缺失。')
    } else {
      const end = r.beat.until !== undefined ? t.marks[i + 1] : (t.marks[i + 1] ?? max)
      const risk = cadence(r.beat, observed, end, t, slow)
      if (risk) errors.add(risk)
    }
  }
  if (rows.some((r) => r.beat.kind === 'run' || r.beat.kind === 'walk')) {
    const m = t.movement
    // A short-lived track at the start cannot stand in for the full action.
    if (!m || m.samples < Math.max(4, Math.ceil(max * 4))) {
      if (!t.reference) errors.add('局部追踪证据不足，请选取主体和固定背景，或记录人工核对的位移依据。')
    } else if (!slow && m.relative < 0.7 && !t.reference)
      errors.add(
        m.background > 1
          ? '主体位移与背景近似，疑似只有运镜。请复看受力和独立位移。'
          : '主体相对背景几乎不动，请复看落脚和重心。',
      )
  }
  return [...errors]
}
export function spokenRows(clip: CutClip) {
  return targets(clip)
    .map((row, index) => ({ ...row, index }))
    .filter((row) => row.beat.kind === 'speak')
}
// Report the same offset in the player and in the final audit. Positive
// numbers mean the visible articulation trails the sound.
export function lipOffset(visual: number, audible: number) {
  return Math.round((visual - audible) * 1e6) / 1000
}
function lipProblems(clip: CutClip, t?: Timing, visual?: Decision) {
  const words = spokenRows(clip)
  const seen = visual?.timing
  if (visual?.state !== 'pass' || !seen || timingProblems(clip, seen).length)
    return ['请先静音逐镜复核，记录实际可见的开口与收口。']
  if (!t || !validTiming(t) || t.marks.length !== words.length) return ['请记录实际听到的起音与尾音秒数。']
  const problems: string[] = clip.voice
    ? dialogueTiming(clip.voice, t.marks, (clip.end - clip.start) / 1000)
    : []
  if (!t.reference) problems.push('请记录表情、视线或听者反应。')
  words.forEach(({ index, tail }, i) => {
    const at = t.marks[i],
      offset = lipOffset(seen.marks[index], at)
    if (at > (clip.end - clip.start) / 1000 || (i > 0 && (tail ? at <= t.marks[i - 1] : at < t.marks[i - 1])))
      problems.push('起音或尾音顺序有误。')
    if (Math.abs(offset) > 125)
      problems.push(
        (tail ? '收口' : '开口') +
          (offset > 0 ? '落后' : '早于') +
          '声音 ' +
          Math.round(Math.abs(offset)) +
          ' 毫秒，请复查音画同步。',
      )
  })
  return problems
}
export function passProblems(task: AuditTask, d: Decision, silent?: string, visual?: Decision): string[] {
  if (d.state !== 'pass') return [verdicts[d.state] + ' · ' + d.note]
  const p = playbackProblem(task, d.playback, silent)
  return [
    ...(p ? [p] : []),
    ...(task.listen
      ? listenProblems(task.listen, d.listening).map((m) => routeNames[task.listen!.route] + ' · ' + m)
      : []),
    ...(task.clip
      ? task.lipsFor
        ? lipProblems(task.clip, d.timing, visual)
        : timingProblems(task.clip, d.timing)
      : []),
  ]
}
export function reviewStatus(ctx: AuditContext, review?: CutReview) {
  const tasks = auditTasks(ctx)
  const blockers = [...ctx.blockers]
  if (
    !digest(ctx.key) ||
    !digest(ctx.layout) ||
    !ctx.clips.length ||
    !integer(ctx.duration) ||
    !ctx.duration ||
    ctx.clips.at(-1)?.end !== ctx.duration ||
    ctx.clips.some((c, i) => c.start !== (ctx.clips[i - 1]?.end ?? 0) || !integer(c.end) || c.start >= c.end)
  )
    blockers.push('请核对当前文件与完整入剪表。')
  const same = review && validCutReview(review) && review.key === ctx.key && review.layout === ctx.layout
  if (review && !same) blockers.push('审查记录与当前文件或分镜不符，请对该版本重新审片。')
  const entries = new Map(same ? review.decisions.map((d) => [d.id, d]) : [])
  const evidence = new Map(entries)
  if (ctx.silent && ctx.clips.some((c) => c.voice || c.blocking?.beats.some((b) => b.kind === 'speak')))
    blockers.push('有画内说话的镜头不能用无声片说明跳过听审，请核实剧本和声轨。')
  const results = tasks.map((t) => {
    const d = entries.get(t.id)
    entries.delete(t.id)
    const problems = d
      ? passProblems(t, d, ctx.silent, t.lipsFor ? evidence.get(t.lipsFor) : undefined)
      : ['待审']
    return {
      id: t.id,
      label: t.label,
      state: d?.state === 'reject' ? 'reject' : problems.length ? 'uncertain' : 'pass',
      problems,
    }
  })
  if (entries.size) blockers.push('审查记录含不属于本版的项目。')
  const state =
    blockers.length || results.some((d) => d.state === 'reject')
      ? 'reject'
      : results.some((d) => d.state !== 'pass')
        ? 'uncertain'
        : 'pass'
  return { state, blockers, results } as const
}

export function recordDecision(book: CutReview, d: Decision): CutReview {
  const prior = book.decisions.find((row) => row.id === d.id)
  if (prior?.state === 'reject') throw Error('同版不通过项须保留，请返修后另存新版复验。')
  const next = { ...book, decisions: [...book.decisions.filter((row) => row.id !== d.id), d] }
  if (!validCutReview(next)) throw Error('审查记录无效，请填写具体证据。')
  return next
}
