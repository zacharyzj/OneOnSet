import { useEffect, useMemo, useRef, useState } from 'react'
import {
  auditTasks,
  lipOffset,
  passProblems,
  recordDecision,
  reviewStatus,
  spokenRows,
  targets,
  verdicts,
  validTiming,
  type AuditContext,
  type AuditTask,
  type CutReview,
  type Decision,
  type Movement,
  type Playback,
} from './cutChecks.ts'
import { motionTrack, sampleVideo, type Point } from './motionTrack.ts'
import { timecode } from './reviewMedia.ts'
import { VoiceCheck } from './VoiceCheck.tsx'
import type { Listening } from './dialogueReview.ts'
import './delivery.css'

type Props = {
  context: AuditContext
  file: Blob
  review?: CutReview
  locked: boolean
  save: (r: CutReview) => void
  finish: (r: CutReview) => void
  finishLabel: string
}
function hasSound(v: HTMLVideoElement) {
  const t = v as HTMLVideoElement & {
    audioTracks?: { length: number }
    webkitAudioDecodedByteCount?: number
    mozHasAudio?: boolean
  }
  return !!(t.audioTracks?.length || t.webkitAudioDecodedByteCount || t.mozHasAudio)
}

// The compositor can receive the next shot before a clock-based pause
// finishes. During the last few frames only paint timestamps in this range.
// Audio, progress and playback evidence still come from the original video.
function guardOutPoint(video: HTMLVideoElement, layer: HTMLCanvasElement, end: number, signal: AbortSignal) {
  if (!video.requestVideoFrameCallback) return
  const render: VideoFrameRequestCallback = (_, frame) => {
    const remaining = end - frame.mediaTime * 1000
    if (signal.aborted || remaining <= 0.5) return
    if (remaining <= 180) {
      if (layer.hidden) {
        layer.width = video.videoWidth
        layer.height = video.videoHeight
      }
      const pen = layer.getContext('2d', { alpha: false })
      if (!pen) return
      pen.drawImage(video, 0, 0)
      layer.hidden = false
    }
    token = video.requestVideoFrameCallback(render)
  }
  let token = video.requestVideoFrameCallback(render)
  signal.addEventListener('abort', () => video.cancelVideoFrameCallback(token), { once: true })
}

export function DeliveryReview({ context, file, review, locked, save, finish, finishLabel }: Props) {
  const [index, select] = useState(0)
  const [url, setUrl] = useState('')
  useEffect(() => {
    const u = URL.createObjectURL(file)
    setUrl(u)
    return () => URL.revokeObjectURL(u)
  }, [file])
  const tasks = useMemo(() => auditTasks(context), [context])
  const task = tasks[index] ?? tasks[0]
  const book = review ?? { v: 1, key: context.key, layout: context.layout, decisions: [] }
  const status = reviewStatus(context, book)
  const passed = status.results.filter((r) => r.state === 'pass').length
  const value = book.decisions.find((d) => d.id === task.id)
  return (
    <section className="delivery" aria-label="成片验收">
      <header>
        <strong data-status={status.state}>{verdicts[status.state]}</strong>
        <span>
          {passed} / {tasks.length} 项通过
        </span>
        <small>本版 {context.key.slice(0, 12)}</small>
        <button
          className="dc-finish"
          disabled={locked || status.state !== 'pass'}
          onClick={() => {
            if (!locked && reviewStatus(context, book).state === 'pass') finish(book)
          }}
        >
          {finishLabel}
        </button>
      </header>
      {status.blockers.map((s, i) => (
        <p key={i} role="alert">
          {s}
        </p>
      ))}
      <div className="dc-main">
        <nav aria-label="验收项目">
          {tasks.map((t, i) => (
            <button key={t.id} aria-pressed={t.id === task.id} onClick={() => select(i)}>
              <span>{t.label}</span>
              <span data-status={status.results[i].state}>
                {status.results[i].problems[0] === '待审'
                  ? '待审'
                  : verdicts[status.results[i].state as Decision['state']]}
              </span>
            </button>
          ))}
        </nav>
        {url && (
          <Run
            key={task.id + url}
            task={task}
            context={context}
            url={url}
            locked={locked}
            previous={value}
            visual={task.lipsFor ? book.decisions.find((d) => d.id === task.lipsFor) : undefined}
            save={(d) => {
              save(recordDecision(book, d))
              const next = status.results.findIndex((r, i) => i > index && r.state !== 'pass')
              if (next >= 0 && d.state === 'pass') select(next)
            }}
          />
        )}
      </div>
    </section>
  )
}
type RunProps = {
  task: AuditTask
  url: string
  context: AuditContext
  locked: boolean
  previous?: Decision
  visual?: Decision
  save: (d: Decision) => void
}
function Run({ task, url, context, previous, visual, locked, save }: RunProps) {
  const player = useRef<HTMLVideoElement>(null)
  const tail = useRef<HTMLCanvasElement>(null)
  const [running, run] = useState(false)
  const [ready, prepare] = useState(false)
  const [message, warn] = useState('')
  const [at, move] = useState(task.start)
  const [proof, confirm] = useState<Playback>()
  const [points, point] = useState<Point[]>([])
  const [movement, measure] = useState<Movement>()
  const [note, write] = useState(previous?.note ?? '')
  const [listening, listen] = useState<Listening>(previous?.listening ?? { heard: '' })
  const [marks, setMarks] = useState<string[]>(previous?.timing?.marks.map(String) ?? [])
  const [steps, setSteps] = useState(previous?.timing?.steps.join(' ') ?? '')
  const [reference, refer] = useState(previous?.timing?.reference ?? '')
  const cancel = useRef<(() => void) | undefined>(undefined)
  const mute = task.mode === 'picture' || !!context.silent
  const blind = task.mode === 'audio'
  const clip = task.clip
  const rows = clip ? (task.lipsFor ? spokenRows(clip) : targets(clip)) : []
  const track = rows.some((r) => r.beat.kind === 'run' || r.beat.kind === 'walk')
  const frozen = previous?.state === 'reject'
  useEffect(() => () => cancel.current?.(), [])
  useEffect(() => {
    if (locked) cancel.current?.()
  }, [locked])

  function play() {
    const v = player.current
    if (!v || !ready || locked || running || document.hidden) return
    warn('')
    confirm(undefined)
    measure(undefined)
    run(true)
    const layer = tail.current
    if (layer) layer.hidden = true
    const controller = new AbortController()
    const opts = { signal: controller.signal }
    const canvas = document.createElement('canvas')
    canvas.width = 256
    canvas.height = Math.round((256 * v.videoHeight) / v.videoWidth)
    const tracker =
      points.length === 2
        ? motionTrack(
            ...(points.map((p) => ({ x: p.x * canvas.width, y: p.y * canvas.height })) as [Point, Point]),
          )
        : undefined
    let began = 0,
      frame = 0,
      last = task.start,
      started = false
    const stop = (reason = '') => {
      if (controller.signal.aborted) return
      controller.abort()
      cancelAnimationFrame(frame)
      v.pause()
      cancel.current = undefined
      run(false)
      if (reason) {
        if (layer) layer.hidden = true
        warn(reason)
      }
    }
    cancel.current = () => stop('已中断，请重新连播本项。')
    const invalid = () => stop('跳转、暂停、隐藏页面或播放设置变化，请重新连播本项。')
    const check = () => {
      if (controller.signal.aborted || !started) return
      const now = Math.round(v.currentTime * 1000)
      const elapsed = Math.round(performance.now() - began)
      if (
        document.hidden ||
        v.seeking ||
        v.playbackRate !== 1 ||
        v.muted !== mute ||
        (!mute && v.volume === 0) ||
        now < last - 2 ||
        now - task.start > elapsed + 110 ||
        (v.paused && !v.ended)
      )
        return invalid()
      last = now
      move(Math.min(now, task.end))
      if (tracker && now < task.end) {
        try {
          const data = sampleVideo(v, canvas)
          if (data) tracker.sample(data, now)
        } catch {
          warn('局部追踪不可用，请记录可见位移依据。')
        }
      }
      if (now >= task.end || v.ended) {
        const range = v.played
        let covered = false
        for (let i = 0; i < range.length; i++)
          if (range.start(i) * 1000 <= task.start + 5 && range.end(i) * 1000 >= task.end - 12) covered = true
        if (!covered || now < task.end - 12 || elapsed + 110 < task.end - task.start) return invalid()
        if (!mute && !hasSound(v)) return stop('未检测到解码的音轨。请检查声音或确认项目的无声设计。')
        confirm({ mode: task.mode, start: task.start, end: task.end, elapsed, audio: !mute })
        measure(tracker?.result())
        stop()
        // The out point is exclusive. After the full run, park just
        // inside it so the reviewer sees this shot, not the next one.
        if (task.end < context.duration) {
          if (layer && !layer.hidden) {
            v.addEventListener(
              'seeked',
              () =>
                requestAnimationFrame(() => {
                  if (v.paused) layer.hidden = true
                }),
              { once: true },
            )
          }
          v.currentTime = Math.max(task.start, task.end - 2) / 1000
        }
      } else frame = requestAnimationFrame(check)
    }
    const start = () => {
      if (controller.signal.aborted) return
      if (v.seeking || Math.abs(v.currentTime * 1000 - task.start) > 5) return invalid()
      document.addEventListener('visibilitychange', invalid, opts)
      for (const event of ['seeking', 'ratechange', 'volumechange', 'error'])
        v.addEventListener(event, invalid, opts)
      v.addEventListener(
        'pause',
        () => {
          if (!v.ended) invalid()
        },
        opts,
      )
      v.addEventListener('ended', check, opts)
      if (layer) guardOutPoint(v, layer, task.end, controller.signal)
      began = performance.now()
      started = true
      void v.play().then(
        () => {
          if (!controller.signal.aborted) frame = requestAnimationFrame(check)
        },
        () => stop('播放失败，请重新选择文件。'),
      )
    }
    v.muted = mute
    v.playbackRate = 1
    v.volume = 1
    if (v.seeking || Math.abs(v.currentTime * 1000 - task.start) > 1) {
      v.addEventListener('seeked', start, { ...opts, once: true })
      v.currentTime = task.start / 1000
    } else start()
  }

  const timing =
    clip && rows.length
      ? {
          marks: rows.map((_, i) => (marks[i]?.trim() ? Number(marks[i]) : NaN)),
          steps: steps.trim()
            ? steps
                .trim()
                .split(/[\s,，]+/)
                .map(Number)
            : [],
          ...(reference.trim() ? { reference: reference.trim() } : {}),
          ...(movement ? { movement } : {}),
        }
      : undefined
  const seen = visual?.state === 'pass' ? visual.timing?.marks : undefined
  const offsets =
    clip && task.lipsFor && seen && seen.length === targets(clip).length && timing && validTiming(timing)
      ? spokenRows(clip).map(({ index, tail }, i) => {
          const difference = lipOffset(seen[index], timing.marks[i])
          const subject = tail ? '收口' : '开口'
          return (
            subject +
            (difference === 0
              ? '同步'
              : (difference < 0 ? '早' : '晚') + Math.round(Math.abs(difference)) + ' 毫秒')
          )
        })
      : undefined
  const decision: Decision = {
    id: task.id,
    state: 'pass',
    note: note.trim(),
    playback: proof,
    timing,
    ...(task.listen ? { listening } : {}),
  }
  const problems = passProblems(task, decision, context.silent, visual)
  const disabled =
    locked ||
    running ||
    frozen ||
    note.trim().length < 2 ||
    /^(通过|不通过|存疑|ok|pass|reject|uncertain)[。.!！]*$/i.test(note.trim())
  return (
    <article>
      <div className="dc-title">
        <strong>{task.label}</strong>
        <small>
          {timecode(task.start)} – {timecode(task.end)} · 1×
        </small>
      </div>
      <p>{task.hint}</p>
      <div className={'dc-screen' + (blind ? ' dc-blind' : '')}>
        <div className="dc-holder">
          <video
            aria-label="验收播放"
            src={url}
            ref={player}
            playsInline
            preload="auto"
            muted={mute}
            disablePictureInPicture
            onLoadedMetadata={({ currentTarget: v }) => {
              if (
                !Number.isFinite(v.duration) ||
                Math.abs(Math.round(v.duration * 1000) - context.duration) > 85 ||
                v.videoWidth === 0
              ) {
                warn('影片与剪辑表时长不符或无画面。')
                return
              }
              v.currentTime = task.start / 1000
              prepare(true)
            }}
            onError={() => warn('视频解码失败，请检查选中的版本。')}
            onClick={(e) => {
              if (!track || running || !ready) return
              const v = e.currentTarget
              if (Math.abs(v.currentTime * 1000 - task.start) > 25) {
                v.currentTime = task.start / 1000
                point([])
                move(task.start)
                return
              }
              const b = v.getBoundingClientRect()
              const p = { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height }
              point(points.length === 2 ? [p] : [...points, p])
            }}
          />
          {!blind && task.end < context.duration && (
            <canvas className="dc-tail" ref={tail} aria-hidden="true" hidden />
          )}
          {!running &&
            at === task.start &&
            points.map((p, i) => (
              <b className="dc-mark" key={i} style={{ left: p.x * 100 + '%', top: p.y * 100 + '%' }}>
                {i + 1}
              </b>
            ))}
        </div>
        {blind && <strong>只听声音 · 已隐藏画面</strong>}
      </div>
      <div className="dc-controls">
        <button disabled={!ready || locked} onClick={() => (running ? cancel.current?.() : play())}>
          {running ? '中断回放' : proof ? '重新连播' : '原速连播'}
        </button>
        <progress value={Math.max(0, at - task.start)} max={task.end - task.start} />
        <small>
          {timecode(at)} · {mute ? '静音' : blind ? '盲听' : '声画'}
        </small>
      </div>
      {track && (
        <small>
          可在起始画面依次点选人物纹理和固定地标，第三次重选。追踪只提示风险，失跟时另写可见依据。
        </small>
      )}
      {movement && (
        <small>
          追踪 {movement.samples} 组 · 每秒位移占画宽 主体 {movement.subject}% / 背景 {movement.background}% /
          相对 {movement.relative}%
        </small>
      )}
      {task.listen && (
        <VoiceCheck
          plan={task.listen}
          value={listening}
          change={listen}
          disabled={locked || frozen || running}
          reveal={!!proof || !!previous}
        />
      )}
      {clip?.dialogue && <p>台词 · {clip.dialogue}</p>}
      {clip && (
        <details open={!clip.blocking}>
          <summary>分镜与实发动作</summary>
          {clip.blocking && (
            <p>
              {clip.blocking.source} · {clip.blocking.entry} → {clip.blocking.exit} ·{' '}
              {{ natural: '常速', slow: '有意慢镜', still: '静态观察' }[clip.blocking.tempo]}
            </p>
          )}
          <p>
            {clip.description} {clip.expectation}
          </p>
          <small>{clip.prompt || '没有实发记录，请回查制作记录和画面，在下方补充核对依据。'}</small>
        </details>
      )}
      {rows.length > 0 && (
        <div className="dc-timing">
          <small>
            {task.lipsFor
              ? '以本镜入点为 0 秒，填写听到的起音与尾音，括号内为计划。与静看开合相差超过 125 毫秒时需复核。'
              : '以本镜入点为 0 秒，填写实看秒数。括号内为计划。'}
          </small>
          <div>
            {rows.map((r, i) => (
              <label key={i}>
                {task.lipsFor ? (r.tail ? '尾音' : '起音') : r.label}（{Number(r.time.toFixed(3))}）
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={marks[i] ?? ''}
                  disabled={locked || frozen}
                  onChange={(e) => {
                    const next = marks.slice()
                    next[i] = e.target.value
                    setMarks(next)
                  }}
                />
              </label>
            ))}
          </div>
          {offsets && <small>画面相对声音 · {offsets.join('，')}</small>}
          {task.lipsFor && (
            <label>
              表情和视线变化
              <input
                placeholder="例如眉心放松、眼角抬起的具体时刻"
                maxLength={600}
                value={reference}
                disabled={locked || frozen}
                onChange={(e) => refer(e.target.value)}
              />
            </label>
          )}
          {track && (
            <>
              <label>
                连续触地秒数
                <input
                  placeholder="用空格分隔"
                  value={steps}
                  disabled={locked || frozen}
                  onChange={(e) => setSteps(e.target.value)}
                />
              </label>
              <label>
                其他位移依据
                <input
                  placeholder="足部不可见或跟踪不足时填写"
                  maxLength={600}
                  value={reference}
                  disabled={locked || frozen}
                  onChange={(e) => refer(e.target.value)}
                />
              </label>
            </>
          )}
        </div>
      )}
      {previous && (
        <p data-status={previous.state}>
          已记为{verdicts[previous.state]} · {previous.note}
        </p>
      )}
      {frozen ? (
        <p role="alert">已保留本版问题。请先返修，再对新版复验。</p>
      ) : (
        <>
          <textarea
            rows={2}
            placeholder="记录具体时刻、所见或所闻，存疑和不通过写明下一步"
            aria-label="本项审查依据"
            value={note}
            maxLength={600}
            disabled={locked}
            onChange={(e) => write(e.target.value)}
          />
          {proof &&
            problems.map((s) => (
              <p key={s} role="alert">
                {s}
              </p>
            ))}
          <div className="dc-choices">
            <small>
              {proof
                ? '已完整播放，请判断'
                : previous
                  ? '已保留记录，重新连播后可复核'
                  : '播放完成后方可通过'}
            </small>
            {(['reject', 'uncertain', 'pass'] as const).map((state) => (
              <button
                key={state}
                data-status={state}
                disabled={disabled || (state === 'pass' && !!problems.length)}
                onClick={() => {
                  if (disabled || (state === 'pass' && problems.length)) return
                  save({ ...decision, state, timing: timing && validTiming(timing) ? timing : undefined })
                  // A doubt requires a fresh uninterrupted run before promotion.
                  confirm(undefined)
                }}
              >
                {verdicts[state]}
              </button>
            ))}
          </div>
        </>
      )}
      {message && <p role="alert">{message}</p>}
    </article>
  )
}
