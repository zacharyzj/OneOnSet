import { voiceKey } from './characterVoice.ts'
import { parseDialogue } from './voiceTurns.ts'
import type { Project, Shot, ComfyModelStatus } from './types.ts'

import { voiceText, type VoicePlan } from './dialogueReview.ts'
export { routeNames, voiceText, type VoicePlan } from './dialogueReview.ts'

export type VoiceMode = 'auto' | 'native' | 'guided'

type Scene = Pick<
  Shot,
  'dialogue' | 'seconds' | 'characters' | 'blocking' | 'beatCue' | 'voiceDirection' | 'voiceMode'
>
type Conditions = {
  style?: string
  series?: boolean
  locked?: boolean
  strict?: boolean
  mode?: VoiceMode
  available?: boolean
}

// No model output may enable a service. The director can request tighter
// timing, but eligibility is re-evaluated from the actual cast and shot.
export function voicePlan(s: Scene, c: Conditions = {}): VoicePlan | undefined {
  const lines = parseDialogue(s.dialogue, s.characters)
  if (!lines.length) return
  const visible = lines.filter((l) => !l.offscreen)
  const speakers = [...new Set(lines.map((l) => l.name))]
  const words = lines.map((l) => l.text).join(' ')
  const windows: VoicePlan['windows'] = (s.blocking?.beats ?? []).flatMap((b) =>
    b.kind === 'speak' && b.until !== undefined ? [[b.at, b.until] as [number, number]] : [],
  )
  const mode = c.mode ?? s.voiceMode ?? 'auto'
  const strict = c.strict || !!s.beatCue || /严格卡点|精确对时|必须同步|固定时码/.test(s.voiceDirection ?? '')
  const plan = (route: VoicePlan['route'], reason: string): VoicePlan => ({
    route,
    reason,
    words,
    speakers,
    windows,
    ...(strict ? { strict: true as const } : {}),
  })
  if (!visible.length) return plan('offscreen', '画外音单独混入，不驱动嘴部')
  const guide = (reason: string) => plan('guided', reason)
  if (c.locked) return guide('保留选定的干声或角色音色')
  if (
    visible.length !== lines.length ||
    speakers.length !== 1 ||
    !speakers[0] ||
    s.characters.length !== 1 ||
    voiceKey(s.characters[0]) !== voiceKey(speakers[0])
  )
    return guide('多人、说话人待定位或混合画外音')
  if (strict) return guide('对白需要严格卡点')
  if (c.series) return guide('系列角色需要跨集保持音色')
  if (mode === 'guided') return guide('指定独立配音')
  if (
    !windows.length ||
    windows.some(([a, b], i) => a < 0 || b <= a || b > s.seconds || (i > 0 && a < windows[i - 1][1]))
  )
    return guide('需先锁定表演时码')
  if (windows.at(-1)![1] > s.seconds - 0.125) return guide('末句过于靠近出点，先核对干声并保留收尾')
  if (c.available === false) return guide('当前 H3 实例无法生成原生对白')
  if (mode === 'native') return plan('native', '指定单人原生试拍')
  if (voiceText(words).length > Math.min(16, s.seconds * 4) || windows.length > 2)
    return guide('长句或多段停顿先排干声')
  if (
    !/写实|真人|实拍|realistic|live[ -]?action|photoreal/i.test(c.style ?? '') ||
    /动画|动漫|卡通|手绘|非写实|非真人|anime|cartoon/i.test(c.style ?? '')
  )
    return guide('按分镜和角色音色安排配音')
  return plan('native', '写实单人短句，优先保留现场气息与表情')
}

export function projectVoicePlan(p: Project, s: Shot, status?: ComfyModelStatus, mode?: VoiceMode) {
  const selected = mode ?? s.voiceMode
  // Absence means a legacy or imported shot. Never opt existing takes in silently.
  if (!selected && !s.dubbing?.native && !s.renderRun?.h3Native && !s.capture?.nativeVoice) return
  const locked =
    !!(s.dubbing && !s.dubbing.native) ||
    s.characters.some((n) => Object.hasOwn(p.characterVoices ?? {}, voiceKey(n)))
  return voicePlan(s, {
    mode: selected,
    style: [p.style?.name, p.style?.prompt].join(' '),
    series: p.episodes.length > 1,
    strict: !!p.audioPlan,
    locked,
    available: status?.ready ? !!(s.h3EndFrame ? status.h3LastNative : status.h3Native) : undefined,
  })
}

export function nativeDirection(plan: VoicePlan, direction: string | undefined, seconds: number) {
  if (plan.route !== 'native') throw Error('本镜不符合原生对白条件。')
  const times = plan.windows.map(([a, b]) => a + '–' + b + ' 秒').join('、')
  return [
    '单人同期声，只有画面中的人开口说话。仅说这一遍，不读人名、语气说明和时间。',
    '按原文说：“' + plan.words + '”。发声时间为镜内 ' + times + '。',
    direction?.trim(),
    '呼吸、眼神、口型和声音同步，最后一个字说完整，闭唇保留反应到第 ' + seconds + ' 秒。',
    '无他人声音、无旁白、无配乐、无字幕，环境安静。',
  ]
    .filter(Boolean)
    .join(' ')
}
