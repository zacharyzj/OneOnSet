import { parseDialogue } from './voiceTurns.ts'

import { actions, type Action, type Beat, type Blocking } from './motionBeats.ts'
export { actions, type Action, type Beat, type Blocking } from './motionBeats.ts'

export type MotionShot = {
  seconds: number
  description: string
  dialogue?: string
  characters?: string[]
  expectation?: string
  blocking?: Blocking
  needsBlocking?: true
}
const words: Record<Exclude<Action, 'other'>, RegExp> = {
  walk: /步行|迈步|迈出|走[向进出动过来去近到]|缓步|踱步|步入|步出|快步|步履|走路|行走|\b(?:walk|stride|step|pace)(?:s|d|ed|ing)?\b/i,
  run: /奔[跑来向]|狂奔|疾驰|飞奔|急奔|跑[向进出来去过近到动]|奔至|跑步|跑入|疾冲|冲刺|猛冲|疾跑|追逐|快跑|小跑|撒腿|\b(?:run(?:s|ning)?|ran|jog(?:s|ged|ging)?|(?:sprint|gallop|dash|race)(?:es|s|ing|ed)?)\b/i,
  stop: /急停|收步|刹(?:车|住|停|步)|站稳|站定|停步|停稳|停下|止步|停住|驻足|\b(?:stop(?:s|ped|ping)?|brak(?:e[sd]?|ing)|hal(?:t|ts|ted|ting)|standstill|plant(?:s|ed|ing)? (?:his|her|both) (?:feet|foot))\b/i,
  turn: /转(?:身|头|向|过头|过身|过脸)|回(?:头|眸|身)|扭头|转脸|\b(?:turn|pivot|spin|swivel|whip|glance)(?:s|ned|ning|ed|ing)?\b/i,
  speak:
    /开口|说[话出着道]|呼喊|喊[出道叫]|张口|嘴[部形型]|口型|说完|发声|唇形|\b(?:speak|say|talk|shout|call|mouth|lip|vocaliz\w*)(?:s|ing|ed)?\b/i,
  contact:
    /接触|接住|抓住|握住|触碰|按下|点按|碰到|撞[上击]|落地|触地|伸手接|\b(?:touch|hit|grab|catch|press|contact|strike|land|tap|impact|collide)(?:es|s|ed|ing)?\b/i,
}
const slow = /慢动作|慢放|慢镜头|升格|\bslow[ -]?mo(?:tion)?\b/i
function positive(value: string) {
  // Ignore negative instructions and explicit camera movements, including
  // "camera stops" when it is the performer who has to brake.
  return value
    .replace(
      /(?:不要|禁止|避免|切勿|没有|不再|不得|无需|不用|不能|不准|未曾|不|未)(?:再|做|出现|使用|要)?[^，。；、,\n.!?]{0,10}/g,
      ' ',
    )
    .replace(/\b(?:no|never|not|without|avoid|doesn't|don't)\s+[^.,;!?\n]{1,35}/gi, ' ')
    .replace(
      /(?:镜头|相机|摄影机|机位)(?:缓慢|立刻|迅速|跟随)?(?:停止移动|停下|停住|急停|转向|转身)|\b(?:the )?camera (?:slowly |suddenly )?(?:stop|halt|turn|pivot|brake)s?\b/gi,
      ' ',
    )
}
const compact = (value: string) => value.toLowerCase().replace(/[\s\p{P}]+/gu, '')
function field(v: unknown, max = 160) {
  if (typeof v !== 'string' || !compact(v) || v.length > max || /[\p{Cc}\p{Cf}]/u.test(v))
    throw Error('请填写有效的动作原文、起止状态和提示词。')
  return v.trim()
}
export function readBlocking(v: unknown, seconds: number): Blocking {
  const p = v as Blocking
  if (
    !p ||
    !['natural', 'slow', 'still'].includes(p.tempo) ||
    !Array.isArray(p.beats) ||
    p.beats.length > 12 ||
    (p.tempo !== 'still' && !p.beats.length)
  )
    throw Error('请给出动作速度和可见动作的镜内时刻。')
  let last = -1
  const beats = p.beats.map((b) => {
    if (
      !b ||
      typeof b.kind !== 'string' ||
      !Object.hasOwn(actions, b.kind) ||
      !Number.isFinite(b.at) ||
      b.at < 0 ||
      b.at >= seconds ||
      b.at < last ||
      (b.until !== undefined && (!Number.isFinite(b.until) || b.until <= b.at || b.until > seconds))
    )
      throw Error('动作类型或时刻无效，按镜内起始秒数顺序填写。')
    last = b.at
    return {
      kind: b.kind,
      at: b.at,
      ...(b.until !== undefined ? { until: b.until } : {}),
      ...(b.word !== undefined || b.kind === 'other' ? { word: field(b.word, 60) } : {}),
    }
  })
  return {
    source: field(p.source, 320),
    entry: field(p.entry),
    exit: field(p.exit),
    ...(p.next !== undefined ? { next: field(p.next) } : {}),
    tempo: p.tempo,
    beats,
  }
}
export type FrameStates = { entry: string; exit?: string; next?: string }
type Input = { shot: MotionShot; script?: string; next?: MotionShot; prompt?: string; states?: FrameStates }
function includes(text: string, beat: Pick<Beat, 'kind' | 'word'>) {
  if (!beat.word) return beat.kind !== 'other' && words[beat.kind].test(text)
  if (!/[a-z]/i.test(beat.word)) return compact(text).includes(compact(beat.word))
  const tokens = (s: string) =>
    ' ' +
    s
      .toLowerCase()
      .replace(/[\s\p{P}]+/gu, ' ')
      .trim() +
    ' '
  return tokens(text).includes(tokens(beat.word))
}
// A pose already held at the cut is not another braking action.
const actionText = (s: string) =>
  positive(s)
    .replace(
      /(?:停住|停下)(?:了)?(?:嘴部|嘴唇|嘴巴|口型|说话|交谈|手上|手中|手里的|手部|指尖|笔尖|视线|呼吸|笑声|哭泣)|(?:双唇|嘴唇|嘴部|指尖|手指|笔尖|视线|目光)(?:轻轻|短暂|忽然|慢慢)?(?:停住|停下)/g,
      ' ',
    )
    .replace(
      /(?:已经?|仍然?|继续|保持|原地|始终|留在.{0,6}|接住已)(?:停稳|站稳|站定|停下|停住)(?:着|的)?|(?:站稳|站定|停稳)的/g,
      ' ',
    )
export function motionConflicts({ shot, script, next, prompt, states }: Input) {
  const plan = shot.blocking
  const issues = new Set<string>()
  if (!plan && shot.needsBlocking) issues.add('新分镜缺少动作与首尾状态计划，请在编辑镜头中补齐')
  const board = [shot.description, shot.expectation ?? '']
    .map((s) => actionText(s.split(/(?:下(?:一)?镜|切至|切到|切停下)/)[0]))
    .join('。')
  const sent = prompt !== undefined ? positive(prompt) : undefined
  const mandatory: Pick<Beat, 'kind' | 'word'>[] = [...(plan?.beats ?? [])]
  if (plan) {
    if (script !== undefined && !compact(script).includes(compact(plan.source)))
      issues.add('动作原文在本集剧本中找不到')
    if (next && (!plan.next || !next.blocking || compact(plan.next) !== compact(next.blocking.entry)))
      issues.add('预告的下镜状态与下镜首帧设计不一致')
    if (!next && plan.next && script !== undefined) issues.add('末镜仍要求承接缺失的下一镜')
    if (states)
      for (const k of ['entry', 'exit', 'next'] as const) {
        const value = states[k]
        if (
          (k === 'entry' || value !== undefined) &&
          (!value || !plan[k] || compact(value) !== compact(plan[k]!))
        )
          issues.add({ entry: '首帧', exit: '指定尾帧', next: '下镜首帧' }[k] + '实看状态与分镜不一致')
      }
    if (sent !== undefined && slow.test(sent) !== (plan.tempo === 'slow'))
      issues.add('实际提示词与计划的常速或慢动作不符')
    if (
      shot.dialogue &&
      !plan.beats.some((b) => b.kind === 'speak') &&
      parseDialogue(shot.dialogue, shot.characters ?? []).some((line) => !line.offscreen)
    )
      issues.add('画内对白缺少说话动作和时刻。若声音来自画外，请在台词中标注画外音')
    if (plan.beats.some((b) => b.kind === 'speak' && b.until === undefined))
      issues.add('画内说话需给出起音和尾音，停顿前后分段标记')
    const move = plan.beats.find((b) => b.kind === 'run' || b.kind === 'walk')
    const brake = move && plan.beats.find((b) => b.kind === 'stop' && b.at > move.at)
    if (move && brake && sent && move.kind !== 'other') {
      const start = sent.search(words[move.kind])
      const stop = sent.search(words.stop)
      if (
        (start > stop &&
          stop >= 0 &&
          !words.stop.test(sent.slice(start)) &&
          /then|before|and|followed by|随后|然后|再|之后|接着/i.test(sent.slice(stop, start))) ||
        /(?:全程|始终|从头到尾)(?:持续|保持|在)?(?:奔跑|冲刺|快跑|疾跑|跑步)|\b(?:run(?:s|ning)?|sprint(?:s|ing)?) (?:throughout|for the entire (?:shot|take))\b/i.test(
          sent,
        )
      )
        issues.add('实发动作顺序冲突，应先行进再收步')
    }
    if (plan.tempo === 'still' && plan.beats.some((b) => b.kind === 'run' || b.kind === 'walk'))
      issues.add('静止镜与行进动作冲突')
    for (const b of plan.beats)
      if (b.kind !== 'other' && !words[b.kind].test(board)) issues.add('分镜描述缺少' + actions[b.kind])
    // A quoted clause is deliberately local to this shot, never the whole script.
    for (const kind of ['run', 'stop', 'turn', 'walk'] as const) {
      if (words[kind].test(actionText(plan.source)) && !words[kind].test(board))
        issues.add('剧本要求的' + actions[kind] + '未落到分镜')
    }
  }
  // Older shots have no structured contract. Catch high-confidence omissions
  // without retroactively demanding new fields or parsing arbitrary dialogue.
  if (plan || shot.expectation)
    for (const kind of ['run', 'stop', 'turn', 'walk'] as const) {
      if (
        words[kind].test(board) &&
        !mandatory.some((b) => b.kind === kind) &&
        (plan || (kind === 'stop' && /急停|收步|刹住|刹停|停稳|止步/.test(board)))
      ) {
        if (plan) issues.add('分镜缺少' + actions[kind] + '的计划时刻')
        mandatory.push({ kind })
      }
    }
  if (sent !== undefined)
    for (const beat of mandatory)
      if (!includes(sent, beat))
        issues.add('实发动作提示词缺少' + actions[beat.kind] + (beat.word ? '「' + beat.word + '」' : ''))
  return [...issues]
}
export function requireMotion(input: Input) {
  const issues = motionConflicts(input)
  if (issues.length)
    throw Error('投递前校验未通过。' + issues.join('。') + '。请先修正分镜、参考帧或实际动作提示词。')
}
