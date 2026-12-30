import { Headphones } from 'lucide-react'
import {
  addRange,
  confirmHeard,
  covered,
  nextGap,
  segments,
  timecode,
  type FilmReview,
  type Segment,
} from './review.ts'

type Props = {
  record: FilmReview
  verified: boolean
  audible: boolean
  played: Segment[]
  position: number
  jump: (ms: number) => void
  save: (f: FilmReview) => void
  disabled: boolean
}
export function ListenPanel({ record, verified, audible, played, position, jump, save, disabled }: Props) {
  const { duration, heard } = record
  const parts = segments(duration)
  const next = audible ? confirmHeard(heard, played, duration) : heard
  const confirmed = parts.filter((p) => covered(heard, p)).length
  const ready = parts.filter((p) => !covered(heard, p) && covered(next, p)).length
  const ranges = audible ? played.reduce((all, r) => addRange(all, ...r), heard) : heard
  const gap = nextGap(ranges, duration)
  const total = parts.length
  const done = !!total && confirmed === total
  return (
    <section className="rv-listening" aria-label="听审记录">
      <div className="rv-hear-head">
        <Headphones />
        <strong>{done ? '已完成听审' : confirmed ? '听审中' : '待听审'}</strong>
        <span>
          已确认 {confirmed} / {total} 段
        </span>
      </div>
      <small>仅统计 A 版原声正常速度的连续播放。拖动跳过的区间需补听，已播放的段落由你确认后保存。</small>
      <div className="rv-intervals">
        {parts.map(([start, end], i) => {
          const part: Segment = [start, end]
          const checked = covered(heard, part),
            eligible = covered(next, part)
          const state = checked ? '已确认' : eligible ? '可确认' : '待听'
          const listened = ranges.reduce(
            (n, [a, b]) => n + Math.max(0, Math.min(b, end) - Math.max(a, start)),
            0,
          )
          const percent = Math.floor((100 * listened) / (end - start))
          return (
            <button
              key={start}
              className={checked ? 'rv-checked' : eligible ? 'rv-ready' : ''}
              title={timecode(start) + ' – ' + timecode(end) + ' · ' + state + ' · ' + percent + '%'}
              aria-label={'第 ' + (i + 1) + ' 段 ' + state}
              aria-current={position >= start && position < end ? 'true' : undefined}
              onClick={() => jump(start)}
            >
              {timecode(start).slice(0, -4)}
              <small>{!eligible && percent ? percent + '%' : state}</small>
            </button>
          )
        })}
      </div>
      <div className="rv-line">
        <button
          disabled={gap === undefined}
          onClick={() => gap !== undefined && jump(Math.max(0, gap - 250))}
        >
          跳到漏听处
        </button>
        <button
          className="rv-primary"
          disabled={disabled || !verified || !audible || !ready}
          onClick={() => save({ ...record, heard: next })}
        >
          {done ? '全部已确认' : ready ? '确认已听 ' + ready + ' 段' : '暂无可确认段落'}
        </button>
      </div>
      {!audible && position > 350 && (
        <small className="warn">尚未检测到解码的音轨，不能确认听审。请检查文件是否带声音。</small>
      )}
      {verified && <small>文件指纹 {record.key.slice(0, 12)} · 记录仅对这份成片有效</small>}
    </section>
  )
}
