// Keep the standalone review player independent of studio media APIs.
export type VoicePlan = {
  route: 'native' | 'guided' | 'offscreen'
  reason: string
  words: string
  speakers: string[]
  windows: [number, number][]
  strict?: true
}
export const routeNames = { native: 'H3 原生对白', guided: '配音引导', offscreen: '独立画外音' }
export const voiceText = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/[\p{P}\p{Z}\s]/gu, '')
    .toLowerCase()

export const listenFields = {
  clean: '说话人正确，未混入额外人声或重复配音',
  continuity: '同一角色音色、空间感和底噪衔接自然',
  acting: '重音、情绪、停顿与表演相符',
  tail: '起音、尾字和气口完整，切点留有余量',
} as const
export type Listening = { heard: string } & Partial<Record<keyof typeof listenFields, boolean>>
export function validListening(v: unknown): v is Listening {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const values = v as Record<string, unknown>
  return (
    typeof values.heard === 'string' &&
    values.heard.length <= 4000 &&
    Object.keys(values).every(
      (k) => k === 'heard' || (Object.hasOwn(listenFields, k) && typeof values[k] === 'boolean'),
    )
  )
}
export function listeningStatus(plan: VoicePlan, evidence?: Listening) {
  const issues: string[] = [],
    pending: string[] = []
  if (!validListening(evidence)) return { issues, pending: ['请盲听并记录实际对白。'] }
  if (!voiceText(evidence.heard) && evidence.clean !== false) pending.push('请盲听并记录实际对白。')
  else if (voiceText(evidence.heard) !== voiceText(plan.words))
    issues.push('实听台词与分镜不一致，检查增字、漏句、错读和重复。')
  for (const [key, label] of Object.entries(listenFields)) {
    const value = evidence[key as keyof typeof listenFields]
    if (value === false) issues.push('未通过 · ' + label)
    else if (value !== true) pending.push('待核对 · ' + label)
  }
  return { issues, pending }
}
export function listenProblems(plan: VoicePlan, evidence?: Listening) {
  const { issues, pending } = listeningStatus(plan, evidence)
  return [...issues, ...pending]
}

export const dialogueTolerance = (plan: Pick<VoicePlan, 'strict'>) => (plan.strict ? 0.125 : 0.24)

// Caller supplies the in-point adjusted windows for the selected edit, in seconds.
export function dialogueTiming(plan: VoicePlan, marks: number[], length: number) {
  if (!plan.windows.length) return []
  if (marks.length !== 2 * plan.windows.length || !marks.every(Number.isFinite))
    return ['实际发声段数与计划不一致。']
  const problems: string[] = []
  const tolerance = dialogueTolerance(plan)
  plan.windows.forEach(([a, b], i) => {
    const start = marks[2 * i],
      end = marks[2 * i + 1]
    if (start < 0 || start >= end || end > length || (i > 0 && start < marks[2 * i - 1]))
      problems.push('实际发声顺序或时长不符。')
    else if (Math.max(Math.abs(start - a), Math.abs(end - b)) > tolerance + 1e-6)
      problems.push(
        '第 ' +
          (i + 1) +
          ' 段对白偏离计划超过 ' +
          Math.round(tolerance * 1000) +
          ' 毫秒，请重排或按干声返修。',
      )
  })
  if (plan.route === 'native' && marks[marks.length - 1] > length - 0.125 + 1e-6)
    problems.push('原生对白尾字离出点不足 125 毫秒，请核对收声并留出反应。')
  return problems
}
