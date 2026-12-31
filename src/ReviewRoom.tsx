import { useMemo, useState } from 'react'
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  FileVideo,
  Headphones,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  X,
} from 'lucide-react'
import { Modal } from './ui.tsx'
import type { Episode, Shot } from './types.ts'
import { selectTake } from './cutSelection.ts'
import { playable } from './sound.ts'
import { takeSource } from './takeSource.ts'
import { activeAmbience } from './shotAmbience.ts'
import {
  canBind,
  cutMap,
  emptyReview,
  parseTimecode,
  putFilm,
  shotAt,
  stepFrame,
  timecode,
  validReview,
  type Alignment,
  type FilmReview,
  type ReviewBook,
  type ReviewMap,
  type ReviewSide,
} from './review.ts'
import { useReviewPlayback, useSourceKey, type Source } from './useReviewPlayback.ts'
import { ReviewNotes } from './ReviewNotes.tsx'
import { EpisodeDelivery } from './EpisodeDelivery.tsx'
import { ListenPanel } from './ListenPanel.tsx'
import './review.css'

type Mode = 'shot' | 'film' | 'listen' | 'check'
const modes = { shot: '镜头对比', film: '成片对比', listen: '整片听审', check: '成片验收' }
type Props = {
  episode: Episode
  initial: number
  enabled: boolean
  locked: boolean
  recent?: Source
  save: (book: ReviewBook) => void
  close: () => void
  go: (index: number) => void
  restore: (i: number, take: Partial<Shot>) => void
}
function takes(ep: Episode, i: number, offset: number) {
  const s = ep.shots[i]
  if (!s) return []
  const found: { id: string; take: Shot; source: Source }[] = []
  function append(id: string, label: string, v?: Partial<Shot>, raw = false) {
    if (!v?.video) return
    const take = v === s ? s : selectTake(s, v)
    const file = raw ? take.video : playable(take)
    if (!file || found.some((x) => x.source.file === file)) return
    const list = ep.shots.slice()
    list[i] = take
    const ambience = activeAmbience({ ...ep, shots: list }, i)
    const meta = takeSource(take)
    const trim =
      raw && meta?.edit && meta.fps
        ? { start: meta.edit.first / meta.fps, duration: meta.edit.count / meta.fps, first: meta.edit.first }
        : undefined
    found.push({
      id,
      take,
      source: {
        file,
        label,
        trim,
        fps: file === take.processed?.video ? take.processed.fps : meta?.fps,
        mix: { shot: take, ambience, music: ep.music, offset: offset / 1000, trimIn: trim?.start },
      },
    })
  }
  append('current', '当前版', s)
  append('other', '候选版', s.alternative)
  append('approved', '上次通过', s.lastApproved)
  append('raw', '原始底片', s, true)
  return found
}
function chooseFile(file: File): Source {
  return { file, label: file.name }
}
function FileButton({
  side,
  set,
  exists,
}: {
  side: ReviewSide
  set: (source: Source) => void
  exists: boolean
}) {
  return (
    <label className="rv-file">
      <FileVideo />
      {exists ? '更换' : '选择'} {side} 版
      <input
        aria-label={'载入 ' + side + ' 版'}
        type="file"
        hidden
        accept="video/mp4,video/webm,.mp4,.webm"
        onChange={(e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (f) set(chooseFile(f))
        }}
      />
    </label>
  )
}
function SeekField({
  seek,
  position,
  duration,
}: {
  seek: (n: number) => void
  position: number
  duration: number
}) {
  const [draft, type] = useState<string>()
  const n = draft === undefined ? undefined : parseTimecode(draft)
  const invalid = draft !== undefined && (n === undefined || n > duration)
  return (
    <input
      className="rv-time"
      aria-label="跳转时码"
      aria-invalid={invalid}
      value={draft ?? timecode(position)}
      onChange={(e) => type(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      title="输入分秒或秒数，回车跳转"
      onBlur={() => {
        if (!invalid && n !== undefined) seek(n)
        type(undefined)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !invalid) e.currentTarget.blur()
        if (e.key === 'Escape') {
          e.preventDefault()
          type(undefined)
        }
      }}
    />
  )
}
export function ReviewRoom({ episode, initial, enabled, locked, recent, save, close, go, restore }: Props) {
  const [mode, switchMode] = useState<Mode>('shot')
  const [index, select] = useState(initial)
  const [chain, sequence] = useState<number>()
  const [aSlot, setA] = useState('current')
  const [bSlot, setB] = useState('')
  const [primary, setPrimary] = useState<Source | undefined>(recent)
  const [returnMap, rememberMap] = useState<ReviewMap | undefined>(recent?.map)
  const [secondary, setSecondary] = useState<Source>()
  const [alignment, align] = useState<Alignment>('time')
  const [audio, hear] = useState<ReviewSide | 'mute'>('A')
  const [speed, rate] = useState(1)
  const [error, warn] = useState('')
  const [linking, link] = useState<ReviewSide>()
  const shot = mode === 'shot',
    listen = mode === 'listen',
    check = mode === 'check'
  const chosen = episode.shots[index]
  const map = useMemo(() => cutMap(episode), [episode.shots])
  const offset = map[index - 1]?.end ?? 0
  const options = useMemo(() => takes(episode, index, offset), [episode.shots, episode.music, index, offset])
  const aTake = options.find((v) => v.id === aSlot) ?? options[0]
  const bTake =
    bSlot === 'none'
      ? undefined
      : (options.find((v) => v.id === bSlot && v !== aTake) ?? options.find((v) => v !== aTake))
  const a = shot ? aTake?.source : primary
  const b = shot ? bTake?.source : listen || check ? undefined : secondary
  const stateA = useSourceKey(a),
    stateB = useSourceKey(b)
  const keyA = stateA?.key,
    keyB = stateB?.key
  const book = episode.reviewBook ?? emptyReview
  const oldA = book.films.find((v) => v.key === keyA)
  const oldB = book.films.find((v) => v.key === keyB)
  const mapA = shot ? undefined : (oldA?.map ?? a?.map)
  const mapB = shot ? undefined : (oldB?.map ?? b?.map)
  const modeSync =
    b && alignment === 'shots' && mapA && mapB
      ? 'shots'
      : b && shot && alignment === 'progress'
        ? 'progress'
        : 'time'
  function next() {
    if (chain === undefined) return
    if (!shot || index >= chain || !playable(episode.shots[index + 1])) {
      sequence(undefined)
      return
    }
    player.prepare(0, true)
    select(index + 1)
  }
  const activeAudio = b || audio !== 'B' ? audio : 'A'
  const player = useReviewPlayback({
    a,
    b,
    alignment: modeSync,
    mapA,
    mapB,
    listen,
    enabled,
    audio: activeAudio,
    rate: speed,
    onEnd: next,
  })
  const { ready, position, running, duration, left, right } = player
  const aBound = mapA && canBind(mapA, duration) ? mapA : undefined
  const bBound = mapB && canBind(mapB, right.duration) ? mapB : undefined
  const where = shot ? index : shotAt(aBound, position)?.i
  const actual = where === undefined ? -1 : shot ? index : map.findIndex((s) => s.id === aBound?.[where].id)
  const currentEntry =
    oldA?.duration === duration ? oldA : { key: keyA ?? '', duration, heard: [], map: aBound }
  const problem = error || player.error || stateA?.problem || stateB?.problem
  const canWrite = !locked && enabled
  function persist(v: ReviewBook) {
    if (!canWrite) return
    if (!validReview(v)) {
      warn('无法保存，请检查时码或审片记录容量。')
      return
    }
    warn('')
    save(v)
  }
  function saveFilm(f: FilmReview) {
    if (book.films.length >= 50 && !book.films.some((v) => v.key === f.key)) {
      warn('本集已有 50 个成片版本记录，无法继续添加。')
      return
    }
    persist(putFilm(book, f))
  }
  function reset(at = 0) {
    player.prepare(at)
    sequence(undefined)
    warn('')
    link(undefined)
  }
  function changeMode(v: Mode) {
    if (mode === v) return
    if (v === 'shot' && actual >= 0 && where !== undefined && aBound) {
      rememberMap(aBound)
      goShot(actual, Math.max(0, position - (aBound[where - 1]?.end ?? 0)))
    } else if (shot) {
      const i = returnMap?.findIndex((c) => c.id === chosen.id) ?? -1
      const start = returnMap?.[i - 1]?.end ?? 0
      reset(i >= 0 && returnMap ? Math.min(start + position, returnMap[i].end - 1) : 0)
    } else {
      if (v === 'shot') rememberMap(undefined)
      reset(v === 'shot' ? 0 : position)
    }
    switchMode(v)
    align('time')
    hear('A')
    rate(1)
  }
  function goShot(i: number, ms = 0) {
    if (!episode.shots[i]) return
    reset(ms)
    select(i)
    setA('current')
    setB('')
    hear('A')
  }
  function startChain() {
    const before = index > 0 && playable(episode.shots[index - 1]) ? index - 1 : index
    const after = index + 1 < episode.shots.length && playable(episode.shots[index + 1]) ? index + 1 : index
    if (chain !== undefined) {
      reset(position)
      return
    }
    sequence(after)
    player.prepare(0, true)
    select(before)
  }
  function bind(which: ReviewSide) {
    const key = which === 'A' ? keyA : keyB
    const length = which === 'A' ? duration : right.duration
    const old = which === 'A' ? oldA : oldB
    if (!key || !canBind(map, length)) return
    saveFilm({
      key,
      duration: length,
      checks: old?.checks,
      heard: old?.duration === length ? old.heard : [],
      map,
    })
    link(undefined)
  }
  function pickVersion(side: ReviewSide, value: string) {
    reset(position)
    if (side === 'A') {
      if (bTake?.id === value) setB(aTake?.id ?? '')
      setA(value)
    } else {
      if (aTake?.id === value) setA(bTake?.id ?? '')
      setB(value)
    }
  }
  function versionRow(side: ReviewSide) {
    const isA = side === 'A',
      source = isA ? a : b,
      take = isA ? aTake : bTake
    const state = isA ? stateA : stateB
    const length = isA ? duration : right.duration
    const bound = isA ? aBound : bBound
    return (
      <div className="rv-version">
        <b>{side}</b>
        {shot ? (
          <select
            aria-label={side + ' 版镜头'}
            value={take?.id ?? 'none'}
            onChange={(e) => pickVersion(side, e.target.value)}
          >
            {(!isA || !take) && <option value="none">{options.length > 1 ? '关闭对比' : '暂无版本'}</option>}
            {options.map((v) => (
              <option key={v.id} value={v.id}>
                {v.source.label}
                {v.take.takeState === 'approved' ? ' · 通过' : ''}
              </option>
            ))}
          </select>
        ) : (
          <>
            {source && (
              <span className="rv-filename" title={source.label}>
                {source.label}
              </span>
            )}
            <FileButton
              side={side}
              exists={!!source}
              set={(s) => {
                reset(position)
                if (isA) {
                  setPrimary(s)
                  rememberMap(undefined)
                } else setSecondary(s)
              }}
            />
            {!isA && source && (
              <button
                aria-label="移除 B 版"
                onClick={() => {
                  reset(position)
                  setSecondary(undefined)
                }}
              >
                <X />
              </button>
            )}
          </>
        )}
        {source?.trim && <small>底片第 {source.trim.first + 1} 帧起</small>}
        {source && (
          <small className="rv-id" title={state?.key}>
            {state?.key?.slice(0, 7) ?? '校验 ' + (state?.progress ?? 0) + '%'}
          </small>
        )}
        {!shot &&
          !listen &&
          length > 0 &&
          state?.key &&
          (bound ? (
            <small>已对齐 {bound.length} 镜</small>
          ) : canBind(map, length) ? (
            <button
              disabled={!canWrite}
              onClick={() => {
                player.pause()
                link(side)
              }}
            >
              关联分镜
            </button>
          ) : (
            <small>时长与工程不符</small>
          ))}
      </div>
    )
  }
  const compare = !!b && !!a
  const fps = a?.fps || 24
  const stepTitle = a?.fps ? '按 A 版 ' + fps + ' fps 步进' : '未记录帧率，按 24 fps 近似步进'
  const approved =
    shot &&
    bTake?.take.takeState === 'approved' &&
    bTake.id !== 'raw' &&
    bTake.id !== 'current' &&
    bTake.take.video !== chosen?.video
      ? bTake
      : undefined
  return (
    <Modal
      wide
      title="审片与对比"
      close={() => {
        player.pause()
        close()
      }}
    >
      <div className="rv">
        <nav className="rv-tabs">
          {(Object.keys(modes) as Mode[]).map((id) => (
            <button key={id} aria-pressed={mode === id} onClick={() => changeMode(id)}>
              {modes[id]}
            </button>
          ))}
          <span className="rv-spacer" />
          {actual >= 0 && (
            <button
              className="rv-return"
              onClick={() => {
                player.pause()
                go(actual)
              }}
            >
              回到第 {actual + 1} 镜
            </button>
          )}
        </nav>
        <div className={check ? 'rv-checks' : 'rv-body'}>
          <main className="rv-stage">
            {shot && (
              <div className="rv-line rv-shots">
                <button aria-label="审片上一镜" disabled={!index} onClick={() => goShot(index - 1)}>
                  <ChevronLeft />
                </button>
                <select aria-label="审片镜头" value={index} onChange={(e) => goShot(Number(e.target.value))}>
                  {episode.shots.map((s, i) => (
                    <option key={s.id} value={i}>
                      {String(i + 1).padStart(2, '0')} · {s.scene || '镜头'} ·{' '}
                      {timecode(map[i - 1]?.end ?? 0)}
                    </option>
                  ))}
                </select>
                <button
                  aria-label="审片下一镜"
                  disabled={index >= episode.shots.length - 1}
                  onClick={() => goShot(index + 1)}
                >
                  <ChevronRight />
                </button>
                <button
                  disabled={!ready || episode.shots.length < 2}
                  aria-pressed={chain !== undefined}
                  onClick={startChain}
                >
                  {chain !== undefined ? '停止连看' : '连看前后镜'}
                </button>
                {approved && (
                  <button
                    disabled={!canWrite || !!chosen.pendingRun}
                    onClick={() => {
                      player.pause()
                      restore(index, approved.take)
                    }}
                  >
                    恢复通过版
                  </button>
                )}
              </div>
            )}
            <div className={'rv-sources' + (listen || check ? ' solo' : '')}>
              {versionRow('A')}
              {!listen && !check && versionRow('B')}
            </div>
            {linking && (
              <div className="rv-caution">
                请确认 {linking} 版与当前工程的 {map.length} 镜顺序和切点一致。时长相近不能证明剪辑相同。
                <button onClick={() => bind(linking)}>确认关联</button>
                <button onClick={() => link(undefined)}>取消</button>
              </div>
            )}
            {check && a && keyA && aBound && (
              <EpisodeDelivery
                episode={episode}
                record={currentEntry}
                map={aBound}
                locked={!canWrite}
                file={a.file}
                save={saveFilm}
              />
            )}
            {check && (!a || !aBound) && (
              <small>
                选择要交付的 A
                版文件，确认分镜和切点。原速复查动作、每个切点与三个整片项目后，才能另存已验收版。
              </small>
            )}
            <div
              style={check ? { display: 'none' } : undefined}
              className={'rv-screens' + (compare ? ' pair' : '') + (listen ? ' blind' : '')}
            >
              <div className="rv-screen">
                <video aria-label="A 版视频" {...left.props} {...player.events} />
                {(!a || listen) && (
                  <div className="rv-placeholder">
                    {listen ? <Headphones /> : <FileVideo />}
                    <strong>{!a ? (shot ? '本镜还没有视频' : '选择本地成片开始审片') : '只听原声'}</strong>
                    <small>{!a ? 'MP4 / WebM · 文件仅在本机播放' : '已隐藏画面 · 1× 速度'}</small>
                  </div>
                )}
                {a && !listen && <span>A {activeAudio === 'A' && <Volume2 />}</span>}
              </div>
              {b && (
                <div className="rv-screen">
                  <video aria-label="B 版视频" {...right.props} />
                  <span>B {activeAudio === 'B' && <Volume2 />}</span>
                  {player.unmapped && <div className="rv-placeholder">此处没有对应镜头</div>}
                </div>
              )}
            </div>
            {!a && recent && !shot && (
              <button
                onClick={() => {
                  reset()
                  setPrimary(recent)
                }}
              >
                使用最近导出
              </button>
            )}
            {!listen && !check && (
              <div className="rv-line rv-options">
                {compare && (
                  <>
                    <select
                      aria-label="对齐方式"
                      value={modeSync}
                      onChange={(e) => {
                        player.pause()
                        align(e.target.value as Alignment)
                      }}
                    >
                      <option value="time">按时码</option>
                      {shot ? (
                        <option value="progress">按镜内进度</option>
                      ) : (
                        <option value="shots" disabled={!aBound || !bBound}>
                          按镜号与偏移
                        </option>
                      )}
                    </select>
                    <button
                      title="交换版本，保留播放位置"
                      aria-label="交换版本"
                      onClick={() => {
                        reset(modeSync === 'time' ? position : player.read('B'))
                        if (shot) {
                          setA(bTake!.id)
                          setB(aTake!.id)
                        } else {
                          rememberMap(bBound)
                          setPrimary(secondary)
                          setSecondary(primary)
                        }
                      }}
                    >
                      <ArrowLeftRight />
                    </button>
                  </>
                )}
                <span className="rv-spacer" />
                <label>
                  声音{' '}
                  <select
                    aria-label="监听版本"
                    value={activeAudio}
                    onChange={(e) => hear(e.target.value as typeof audio)}
                  >
                    <option value="A">A 版</option>
                    {compare && <option value="B">B 版</option>}
                    <option value="mute">静音</option>
                  </select>
                </label>
                <select aria-label="播放速度" value={speed} onChange={(e) => rate(Number(e.target.value))}>
                  {[0.5, 0.75, 1, 1.5].map((n) => (
                    <option key={n} value={n}>
                      {n}×
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div style={check ? { display: 'none' } : undefined} className="rv-timeline">
              <input
                type="range"
                aria-label="审片进度"
                min={0}
                max={duration || 1}
                step={1}
                value={Math.min(position, duration)}
                disabled={!ready}
                onChange={(e) => {
                  player.pause()
                  player.seek(+e.target.value)
                }}
              />
              <div className="rv-line">
                {!listen && (
                  <button
                    aria-label="上一帧"
                    title={stepTitle}
                    disabled={!ready}
                    onClick={() => {
                      player.pause()
                      player.seek(stepFrame(position, fps, -1))
                    }}
                  >
                    <SkipBack />
                  </button>
                )}
                <button
                  className="rv-primary"
                  aria-label={running ? '暂停审片' : '播放审片'}
                  disabled={!ready}
                  onClick={player.toggle}
                >
                  {running ? <Pause /> : <Play />}
                </button>
                {!listen && (
                  <button
                    aria-label="下一帧"
                    title={stepTitle}
                    disabled={!ready}
                    onClick={() => {
                      player.pause()
                      player.seek(stepFrame(position, fps, 1))
                    }}
                  >
                    <SkipForward />
                  </button>
                )}
                <SeekField
                  position={position}
                  duration={duration}
                  seek={(ms) => {
                    player.pause()
                    player.seek(ms)
                  }}
                />
                <small>/ {timecode(duration)}</small>
                <span className="rv-spacer" />
                {shot ? (
                  <small>全片 {timecode(offset + position)}</small>
                ) : !listen && actual >= 0 ? (
                  <small>第 {actual + 1} 镜</small>
                ) : null}
              </div>
            </div>
            {problem && (
              <small className="warn" role="alert">
                {problem}
              </small>
            )}
            {listen && a && (
              <ListenPanel
                record={currentEntry}
                verified={!!keyA}
                audible={player.audible}
                position={position}
                played={player.played}
                jump={(ms) => {
                  player.pause()
                  player.seek(ms)
                }}
                save={saveFilm}
                disabled={!canWrite}
              />
            )}
            {!shot && !listen && a && (!aBound || (b && !bBound)) && (
              <small>尚未确认分镜对应关系，按文件时码对比。不同剪辑的标记不会自动套用。</small>
            )}
            {shot && compare && Math.abs(duration - right.duration) > 85 && (
              <small>两版时长不同。按时码对比时 B 版到尾停帧，可切换镜内进度或交换版本。</small>
            )}
            {locked && <small>制作任务进行中，暂时只能回看记录。</small>}
          </main>
          {!check && (
            <ReviewNotes
              key={mode}
              book={book}
              save={persist}
              scope={shot ? 'shot' : 'film'}
              listen={listen}
              disabled={!canWrite || !ready}
              map={map}
              focus={index}
              alignment={modeSync}
              unmapped={player.unmapped}
              a={{ name: shot ? (a?.label ?? '镜头') : '成片', duration, key: keyA, map: aBound }}
              b={
                b
                  ? { name: shot ? b.label : '成片', duration: right.duration, key: keyB, map: bBound }
                  : undefined
              }
              read={player.read}
              seek={player.seek}
              pause={player.pause}
              goShot={goShot}
            />
          )}
        </div>
      </div>
    </Modal>
  )
}
