import { useState } from 'react'
import { Check, MapPin, RotateCcw } from 'lucide-react'
import {
  atShot,
  decideIssue,
  reviewResult,
  anchor,
  locateIssue,
  pairedTime,
  timecode,
  type Alignment,
  type ReviewBook,
  type ReviewIssue,
  type ReviewMap,
  type ReviewSide,
} from './review.ts'

const kinds = { picture: '画面', sound: '声音', sync: '声画同步' }
type Monitor = { key?: string; name: string; duration: number; map?: ReviewMap }
type Props = {
  book: ReviewBook
  save: (v: ReviewBook) => void
  scope: ReviewIssue['scope']
  listen: boolean
  disabled: boolean
  map: ReviewMap
  focus: number
  a: Monitor
  b?: Monitor
  alignment: Alignment
  unmapped: boolean
  read: (s: ReviewSide) => number
  pause: () => void
  seek: (ms: number) => void
  goShot: (i: number, offset: number) => void
}
export function ReviewNotes({
  book,
  save,
  scope,
  listen,
  disabled,
  map,
  focus,
  a,
  b,
  alignment,
  unmapped,
  read,
  pause,
  seek,
  goShot,
}: Props) {
  const [text, write] = useState('')
  const [kind, choose] = useState<ReviewIssue['kind']>('picture')
  const [target, pick] = useState<ReviewSide>('A')
  const [all, showAll] = useState(false)
  const [marked, mark] = useState<{ at: number; key: string; side: ReviewSide }>()
  const side = b ? target : 'A',
    source = b && side === 'B' ? b : a
  const valid = !!source.key && !!source.duration && !disabled && !(side === 'B' && unmapped)
  const point = marked && marked.key === source.key && marked.side === side ? marked.at : undefined
  function pin() {
    if (!source.key) return
    pause()
    mark({ at: Math.max(0, Math.min(read(side), source.duration - 1)), key: source.key, side })
  }
  function add() {
    if (!text.trim() || !source.key || !valid || book.issues.length >= 500) return
    const at = point ?? Math.max(0, Math.min(read(side), source.duration - 1))
    const issue: ReviewIssue = {
      id: crypto.randomUUID(),
      kind: listen ? 'sound' : kind,
      scope,
      key: source.key,
      version: side + ' · ' + source.name,
      at,
      shot: scope === 'shot' ? atShot(map, focus, at) : anchor(source.map, at),
      text: text.trim(),
    }
    save({ ...book, issues: [issue, ...book.issues] })
    write('')
    mark(undefined)
  }
  function setResult(item: ReviewIssue, state?: 'fixed' | 'keep') {
    if (!source.key || !valid) return
    const updated = decideIssue(item, source.key, state)
    save({ ...book, issues: book.issues.map((i) => (i === item ? updated : i)) })
  }
  const resolved = (item: ReviewIssue) =>
    source.key && (scope !== 'shot' || item.shot?.id === map[focus]?.id)
      ? reviewResult(item, source.key)
      : item.result
  const issues = book.issues
    .filter(
      (i) =>
        (i.scope === scope || (!!i.shot && (scope === 'shot' || !!source.map))) &&
        (!listen || i.kind !== 'picture') &&
        (scope === 'film' || all || i.shot?.id === map[focus]?.id),
    )
    .sort((x, y) => Number(!!resolved(x)) - Number(!!resolved(y)))
  const active = issues.filter((i) => !resolved(i)).length
  return (
    <aside className="rv-notes">
      <header>
        <strong>复审清单</strong>
        <span>{active} 待处理</span>
        {scope === 'shot' && (
          <label>
            <input type="checkbox" checked={all} onChange={(e) => showAll(e.target.checked)} /> 全集
          </label>
        )}
      </header>
      <div className="rv-compose">
        <div className="rv-line">
          {b && (
            <select aria-label="标记版本" value={side} onChange={(e) => pick(e.target.value as ReviewSide)}>
              <option value="A">A 版</option>
              <option value="B">B 版</option>
            </select>
          )}
          {!listen && (
            <select
              aria-label="问题类型"
              value={kind}
              onChange={(e) => choose(e.target.value as ReviewIssue['kind'])}
            >
              {Object.entries(kinds).map(([id, label]) => (
                <option value={id} key={id}>
                  {label}
                </option>
              ))}
            </select>
          )}
          <button disabled={!valid} onClick={pin} title="暂停并记录当前时码" className="rv-pin">
            <MapPin />
            {point === undefined ? '定位' : timecode(point)}
          </button>
        </div>
        <textarea
          rows={2}
          maxLength={300}
          value={text}
          aria-label="审片意见"
          onFocus={() => {
            if (point === undefined && valid) pin()
          }}
          placeholder={listen ? '听到的问题，或需要复核的声音…' : '哪里需要修改？输入时会暂停定位。'}
          onChange={(e) => write(e.target.value)}
        />
        <button
          className="rv-submit"
          disabled={!text.trim() || !valid || book.issues.length >= 500}
          onClick={add}
        >
          记录问题
        </button>
        {book.issues.length >= 500 && <small>本集已达 500 条记录上限。</small>}
      </div>
      <div className="rv-issues">
        {!issues.length && (
          <p className="rv-empty">
            尚无问题记录
            <br />
            标记会保留版本和时码
          </p>
        )}
        {issues.map((item) => {
          const i = map.findIndex((s) => s.id === item.shot?.id)
          const t =
            source.key && locateIssue(item, source.key, scope, source.duration, source.map, map[focus]?.id)
          const mapped =
            typeof t === 'number' && side === 'B'
              ? pairedTime(t, source.duration, a.duration, alignment, source.map, a.map)
              : t
          const other = scope === 'shot' && i !== focus && i >= 0
          const canSeek = other || (typeof mapped === 'number' && mapped < a.duration)
          const current = item.key === source.key && item.scope === scope
          const result = resolved(item)
          const neighboursChanged =
            item.shot &&
            i >= 0 &&
            (item.shot.previous !== map[i - 1]?.id || item.shot.next !== map[i + 1]?.id)
          return (
            <article key={item.id} className={result ? 'rv-done' : ''}>
              <div className="rv-note-head">
                <button
                  disabled={!canSeek}
                  onClick={() => {
                    pause()
                    if (other) goShot(i, item.shot!.offset)
                    else if (typeof mapped === 'number') seek(mapped)
                  }}
                >
                  {i >= 0 ? '镜 ' + (i + 1) + ' · ' : ''}
                  {timecode(item.at)}
                </button>
                <small>{kinds[item.kind]}</small>
              </div>
              <p>{item.text}</p>
              <small>
                {item.version} · {item.key.slice(0, 7)}
                {!canSeek && !other
                  ? ' · 暂无法定位'
                  : !current && typeof t === 'number'
                    ? ' → ' + timecode(t)
                    : ''}
                {neighboursChanged ? ' · 前后镜已变化' : ''}
              </small>
              {!result && item.result && (
                <small>
                  其他版本{item.result.state === 'fixed' ? '已修正' : '保留原样'} ·{' '}
                  {item.result.key.slice(0, 7)} · 本版待复核
                </small>
              )}
              <div className="rv-line">
                {result ? (
                  <>
                    <span>
                      {result.state === 'fixed' ? '已修正' : '保留原样'} · {result.key.slice(0, 7)}
                    </span>
                    <button disabled={!valid || other} onClick={() => setResult(item)}>
                      <RotateCcw />
                      重开
                    </button>
                  </>
                ) : (
                  <>
                    <button disabled={!valid || !canSeek || other} onClick={() => setResult(item, 'fixed')}>
                      <Check />
                      已修正
                    </button>
                    <button disabled={!valid || !canSeek || other} onClick={() => setResult(item, 'keep')}>
                      保留原样
                    </button>
                  </>
                )}
              </div>
            </article>
          )
        })}
      </div>
    </aside>
  )
}
