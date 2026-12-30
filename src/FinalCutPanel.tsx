import { useEffect, useRef, useState } from 'react'
import { Clapperboard, FolderOpen } from 'lucide-react'
import { api, message } from './api.ts'
import { type LocalCut, inspectFinalCut } from './finalCutInfo.ts'
import { archiveCutSnapshot, currentCutSnapshot } from './finalCutArchive.ts'
import { archiveSnapshot } from './store.ts'
import { archiveMediaSize } from './archiveFormat.ts'
import type { Project } from './types.ts'
import './finalCut.css'

type Choice =
  | { kind: 'workspace'; key: 'workspace'; project: Project }
  | { kind: 'timeline'; key: string; project: Project }
  | { kind: 'cut'; key: string; cut: LocalCut; file?: File }
type State = {
  id: string
  cuts: LocalCut[]
  selected: string
  manual?: { cut: LocalCut; file: File }
  problem?: string
}
const source = (p: Project) => p.sourceProjectId || p.id
function label(option: Choice) {
  if (option.kind === 'workspace') return '工作区全量快照（含历史和对话）'
  if (option.kind === 'timeline') return '仅当前剪辑 · ' + option.project.title
  return '仅定稿 · ' + option.cut.title
}

export async function getFinalProject(
  selection: Exclude<Choice, { kind: 'workspace' }>,
  p: Project,
  signal: AbortSignal,
) {
  if (selection.kind === 'timeline') {
    const snap = await archiveSnapshot(selection.project.id)
    signal.throwIfAborted()
    return currentCutSnapshot(snap.project)
  }
  const { cut } = selection
  if (cut.sourceId !== source(p)) throw Error('项目已切换，请重新选择定稿。')
  let file: Blob | undefined = selection.file
  if (!file) {
    const res = await fetch('/api/archive-cut-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: cut.sourceId, key: cut.key }),
      signal,
      redirect: 'error',
    })
    if (
      !res.ok ||
      res.headers.get('content-type') !== 'application/octet-stream' ||
      Number(res.headers.get('content-length')) !== cut.fileBytes
    ) {
      await res.body?.cancel()
      throw Error('定稿已移动或修改，请重新选择成片工程。')
    }
    file = await res.blob()
  }
  return archiveCutSnapshot(file, cut, p.agents, signal)
}

export function useFinalCuts(p: Project | undefined, projects: Project[], active: boolean) {
  const [data, set] = useState<State>()
  const id = active ? p?.id : undefined
  const sourceId = p && source(p)
  const linked = id
    ? projects
        .filter((other) => other.id !== id && other.sourceProjectId === id && other.cutId)
        .sort((a, b) => b.updated - a.updated)
    : []
  const containsShots = (p: Project) => p.episodes.some((e) => e.shots.length)
  const current = p && containsShots(p) ? id : undefined
  const defaultTimeline = p?.cutId && current ? current : linked.find(containsShots)?.id
  const fallback = defaultTimeline ?? current ?? 'workspace'
  useEffect(() => {
    if (!id || !sourceId) {
      set(undefined)
      return
    }
    const ctrl = new AbortController()
    set(undefined)
    void api<LocalCut[]>(
      'archive-cuts',
      { sourceId },
      AbortSignal.any([ctrl.signal, AbortSignal.timeout(12000)]),
    )
      .then((cuts) => {
        if (!ctrl.signal.aborted)
          set({ id, cuts, selected: defaultTimeline === id ? id : (cuts[0]?.key ?? fallback) })
      })
      .catch(() => {
        if (!ctrl.signal.aborted)
          set({
            id,
            cuts: [],
            selected: '',
            problem: '未能查找本机定稿，请手动选择 .muxucut 或确认使用工作区版本。',
          })
      })
    return () => ctrl.abort()
  }, [id, sourceId, defaultTimeline, fallback])
  const ready = !!id && data?.id === id
  const choices: Choice[] = []
  if (ready && p && data) {
    if (data.manual) choices.push({ kind: 'cut', key: 'manual', ...data.manual })
    for (const cut of data.cuts) choices.push({ kind: 'cut', key: cut.key, cut })
    for (const project of [...linked, p])
      if (project.episodes.some((e) => e.shots.length))
        choices.push({ kind: 'timeline', key: project.id, project })
    choices.push({ kind: 'workspace', key: 'workspace', project: p })
  }
  const selected = choices.find((c) => c.key === data?.selected)
  return {
    selected,
    choices,
    loading: !!id && !ready,
    problem: ready ? data?.problem : undefined,
    choose: (key: string) => set((old) => old && { ...old, selected: key, problem: undefined }),
    async pick(file: File, signal: AbortSignal) {
      if (!sourceId || !id) return
      // Never let a failed manual selection silently fall back to a larger workspace upload.
      set((old) => (old?.id === id ? { ...old, selected: '', manual: undefined, problem: undefined } : old))
      const info = await inspectFinalCut(file, sourceId)
      signal.throwIfAborted()
      const cut = { ...info, key: 'manual', modified: file.lastModified, name: file.name }
      set((old) =>
        old?.id === id ? { ...old, selected: 'manual', manual: { file, cut }, problem: undefined } : old,
      )
    },
  }
}

type Props = {
  options: ReturnType<typeof useFinalCuts>
  locked: boolean
  reset: () => void
  bytes: (n: number) => string
  extra: number
  run: (label: string, task: (s: AbortSignal) => Promise<void>) => void
}
function Inventory({ cut, bytes }: { cut: LocalCut; bytes: Props['bytes'] }) {
  const { clips, designs, music } = cut.inventory
  const sum = (key: 'raw' | 'cut' | 'frame' | 'sound') => clips.reduce((n, c) => n + c[key], 0)
  return (
    <details className="cut-inventory">
      <summary>查看素材清单</summary>
      <div className="cut-inventory-scroll" role="region" aria-label="逐镜素材明细" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">分镜</th>
              <th scope="col">源片</th>
              <th scope="col">成片片段</th>
              <th scope="col">首帧</th>
              <th scope="col">音效及配音</th>
            </tr>
          </thead>
          <tbody>
            {clips.map((clip, i) => (
              <tr key={i}>
                <th scope="row">
                  <span>
                    {String(i + 1).padStart(2, '0')}　{clip.name}
                  </span>
                  <small>
                    {Number(clip.seconds.toFixed(2))} 秒{clip.sources ? ' · 来源镜号 ' + clip.sources : ''}
                  </small>
                </th>
                <td>{bytes(clip.raw)}</td>
                <td>{bytes(clip.cut)}</td>
                <td>{bytes(clip.frame)}</td>
                <td>{bytes(clip.sound)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">分镜小计</th>
              <td>{bytes(sum('raw'))}</td>
              <td>{bytes(sum('cut'))}</td>
              <td>{bytes(sum('frame'))}</td>
              <td>{bytes(sum('sound'))}</td>
            </tr>
          </tfoot>
        </table>
        <div className="cut-designs">
          {music > 0 && (
            <div>
              <span>配乐</span>
              <b>{bytes(music)}</b>
            </div>
          )}
          {!!cut.tailImages && (
            <div>
              <span>指定尾帧 · {cut.tailImages} 张（去重）</span>
              <b>{bytes(cut.tailBytes ?? 0)}</b>
            </div>
          )}
          {designs.map((asset, i) => (
            <div key={i}>
              <span>{asset.name}</span>
              <b>{asset.bytes ? bytes(asset.bytes) : '仅描述'}</b>
            </div>
          ))}
        </div>
      </div>
    </details>
  )
}

export function FinalCutPanel({ options, locked, reset, bytes, extra, run }: Props) {
  const { selected, choices, loading, problem } = options
  const input = useRef<HTMLInputElement>(null)
  const [estimate, setEstimate] = useState<{
    choice: string
    size?: number
    assets?: number
    warning?: string
  }>()
  const local = selected?.kind !== 'cut' ? selected?.project : undefined
  const choice = selected?.key
  const kind = selected?.kind
  useEffect(() => {
    setEstimate(undefined)
    if (!local || !choice) return
    let current = true
    void archiveSnapshot(local.id)
      .then((snap) => {
        if (!current) return
        const project = kind === 'timeline' ? currentCutSnapshot(snap.project) : snap.project
        setEstimate({ choice, size: archiveMediaSize(project), assets: project.assets.length })
      })
      .catch((e) => {
        if (current) setEstimate({ choice, warning: message(e) })
      })
    return () => {
      current = false
    }
  }, [choice, local?.id, local?.updated, kind])
  const cut = selected?.kind === 'cut' ? selected.cut : undefined
  const size = cut ? cut.bytes : estimate?.choice === choice ? estimate?.size : undefined
  const seconds = cut ? Math.round(cut.seconds) : 0
  const workspace = selected?.kind === 'workspace'
  return (
    <section className={'final-cut' + (workspace ? ' is-workspace' : '')} aria-label="归档内容">
      <div className="final-pick">
        <label>
          归档范围
          <select
            disabled={locked || loading}
            value={choice ?? ''}
            onChange={(e) => {
              reset()
              options.choose(e.target.value)
            }}
          >
            {!selected && <option value="">{loading ? '正在查找定稿…' : '请选择版本'}</option>}
            {choices.map((item) => (
              <option value={item.key} key={item.key}>
                {label(item)}
                {item.kind === 'cut' ? ' · ' + item.cut.shots + ' 镜' : ''}
              </option>
            ))}
          </select>
        </label>
        <input
          hidden
          type="file"
          accept=".muxucut"
          aria-label="选取成片工程文件"
          ref={input}
          onChange={(e) => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ''
            if (file)
              run('检查定稿清单', async (signal) => {
                await options.pick(file, signal)
                reset()
              })
          }}
        />
        <button
          type="button"
          disabled={locked || loading}
          className="btn"
          onClick={() => input.current?.click()}
        >
          <FolderOpen size={15} />
          选择定稿工程
        </button>
      </div>
      {problem && <small>{problem}</small>}
      {selected && (
        <>
          <div className="final-summary">
            <div className="final-meta">
              {cut ? (
                <>
                  <span>
                    {cut.width} × {cut.height}
                  </span>
                  <span>{cut.frameRate} fps</span>
                  <span>
                    {Math.floor(seconds / 60)} 分 {seconds % 60} 秒
                  </span>
                  <span>{cut.shots} 个分镜</span>
                  <span>{cut.assets} 项资产</span>
                </>
              ) : (
                local && (
                  <>
                    <span>{local.episodes.length} 集</span>
                    <span>{local.episodes.reduce((s, e) => s + e.shots.length, 0)} 个分镜</span>
                    {estimate?.choice === choice && estimate?.assets !== undefined ? (
                      <span>{estimate.assets} 项资产</span>
                    ) : workspace ? (
                      <span>{local.assets.length} 项资产</span>
                    ) : null}
                    {workspace && <span>{local.versions.length} 个剧本版本</span>}
                  </>
                )
              )}
            </div>
            {size !== undefined && <strong>素材约 {bytes(size + (workspace ? extra : 0))}</strong>}
          </div>
          {cut && (
            <>
              <div className="final-parts">
                <span>视频 {bytes(cut.videos)}</span>
                <span>图片 {bytes(cut.images)}</span>
                {cut.sources !== undefined && (
                  <span>
                    生成记录 {cut.sources}/{cut.shots} 镜 · 尾帧 {cut.tailImages} 张（
                    {bytes(cut.tailBytes ?? 0)}）
                  </span>
                )}
                <span>音频 {bytes(cut.audio)}</span>
              </div>
              <small className="final-name">
                <Clapperboard size={14} />
                {cut.name}
              </small>
              <Inventory key={cut.key + cut.digest} cut={cut} bytes={bytes} />
            </>
          )}
          {estimate?.warning && estimate.choice === choice && <small role="alert">{estimate.warning}</small>}
          <small>
            {workspace
              ? '包含本机项目的剧本历史、对话和内嵌素材。外部剪辑请用「选择定稿工程」指定 .muxucut。'
              : '仅保存这一版的可编辑分镜及所用源片、成片片段、首帧、资产和音轨。跳过历史试剪、聊天与外部附件。'}
          </small>
        </>
      )}
    </section>
  )
}
