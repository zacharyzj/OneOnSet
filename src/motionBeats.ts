// The plan is a claim about an action. Only actual playback can confirm it.
export const actions = {
  walk: '步行',
  run: '奔跑',
  stop: '收步停稳',
  turn: '转头或转身',
  speak: '画内说话',
  contact: '接触',
  other: '关键动作',
}
export type Action = keyof typeof actions
export type Beat = { kind: Action; at: number; until?: number; word?: string }
export type Blocking = {
  source: string
  entry: string
  exit: string
  next?: string
  tempo: 'natural' | 'slow' | 'still'
  beats: Beat[]
}
