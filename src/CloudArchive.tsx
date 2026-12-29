import { useEffect, useRef, useState } from 'react'
import {
  Archive,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudDownload,
  CloudUpload,
  Download,
  Files,
  FolderOpen,
  History,
  LoaderCircle,
  Paperclip,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
  Unplug,
  X,
} from 'lucide-react'
import type { Project } from './types.ts'
import { archiveSnapshot, restoreArchive } from './store.ts'
import { Modal } from './ui.tsx'
import { message } from './api.ts'
import { ArchiveConnect } from './ArchiveConnect.tsx'
import { chooseDirectory, disconnectArchive } from './archiveTargets.ts'
import { attachmentPath } from './archiveValidation.ts'
import { blockBytes, versionName, type CloudSession } from './archiveProtocol.ts'
import {
  archiveProject,
  attachments,
  downloadFile,
  receipt,
  restoreVersion,
  saveAttachments,
  versionKeys,
  type ArchiveProgress,
  type ArchiveTarget,
  type Attachment,
  type Extra,
  type VersionEntry,
} from './archiveFormat.ts'
import { FinalCutPanel, useFinalCuts, getFinalProject } from './FinalCutPanel.tsx'
import './archive.css'

type Props = {
  initialId?: string
  projects: Project[]
  close: () => void
  working: (active: boolean) => void
  blocked: (id: string) => boolean
  restored: (p: Project) => void
  release: (id: string, revision: string) => Promise<void>
}
const pageSize = 5
function bytes(n: number) {
  if (n < 1024) return n + ' B'
  const i = Math.min(3, Math.floor(Math.log(n) / Math.log(1024)))
  return (n / 1024 ** i).toFixed(i === 1 ? 0 : 1) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][i]
}
const date = (n: number) => new Date(n).toLocaleString('zh-CN', { hour12: false })
type HistoryRow = { key: string; version?: VersionEntry }
type Done = {
  final: boolean
  version: VersionEntry
  uploaded: number
  reused: number
  local?: { id: string; revision: string }
}
function explain(e: unknown) {
  if (e instanceof DOMException) {
    if (e.name === 'NotFoundError') return '归档缺少文件，请先确认云盘已完整同步。'
    if (['NotAllowedError', 'SecurityError', 'NoModificationAllowedError'].includes(e.name))
      return '无法读写此文件夹，请重新授权或选择其他目录。'
    if (e.name === 'QuotaExceededError') return '可用空间不足，未覆盖已有项目。'
  }
  return message(e)
}

export function CloudArchive(props: Props) {
  const { initialId, projects } = props
  const current = useRef(props)
  current.current = props
  const [autoConnect, setAutoConnect] = useState(true)
  const [target, setTarget] = useState<ArchiveTarget>()
  const [account, setAccount] = useState<CloudSession>()
  const [projectId, select] = useState('')
  const [tab, setTab] = useState<'backup' | 'history'>('backup')
  const [note, setNote] = useState('')
  const [files, setFiles] = useState<Attachment[]>([])
  const [keys, setKeys] = useState<string[]>([])
  const [history, setHistory] = useState<HistoryRow[]>([])
  const [page, setPage] = useState(0)
  const [extras, setExtras] = useState<{ version: VersionEntry; files: Extra[] }>()
  const [limit, setLimit] = useState(50)
  const [draftLimit, setDraftLimit] = useState(100)
  const [confirm, setConfirm] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const [done, setDone] = useState<Done>()
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [working, setWorking] = useState('')
  const [progress, setProgress] = useState<ArchiveProgress>()
  const controller = useRef<AbortController | undefined>(undefined)
  const fileInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const project = projects.find((p) => p.id === projectId)
  const choices = useFinalCuts(project, projects, !!target && initialId !== undefined)
  const picked = choices.selected
  const disabled = !!working
  const remote = account?.kind === 'webdav' ? 'WebDAV' : '云端'
  function clear() {
    setStatus('')
    setError('')
  }
  function resetDraft() {
    clear()
    setDone(undefined)
    setFiles([])
    setNote('')
    setDraftLimit(100)
    setConfirm(false)
    setConfirmation('')
  }
  useEffect(() => {
    if (initialId === undefined) {
      setAutoConnect(true)
      return
    }
    select(initialId || current.current.projects[0]?.id || '')
    setTab('backup')
    setExtras(undefined)
    resetDraft()
  }, [initialId])
  function close() {
    if (controller.current) {
      setError('请等待任务完成，或先取消操作。')
      return
    }
    disconnect()
    props.close()
  }
  async function run(stage: string, fn: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return
    const ctrl = new AbortController()
    controller.current = ctrl
    clear()
    setWorking(stage)
    props.working(true)
    try {
      await fn(ctrl.signal)
    } catch (e) {
      if (ctrl.signal.aborted || (e instanceof Error && e.name === 'AbortError'))
        setStatus('已取消操作，原项目未更改。')
      else setError(explain(e))
    } finally {
      controller.current = undefined
      setWorking('')
      setProgress(undefined)
      props.working(false)
    }
  }
  async function connected(store: ArchiveTarget, session?: CloudSession, found: string[] = []) {
    clear()
    setAccount(session)
    setTarget(store)
    setKeys(
      found
        .filter((k) => versionName.test(k))
        .sort()
        .reverse(),
    )
    setHistory([])
    setPage(0)
    if (!projects.length)
      await showHistory(
        store,
        0,
        found
          .filter((k) => versionName.test(k))
          .sort()
          .reverse(),
        controller.current!.signal,
      )
  }
  function disconnect() {
    setAutoConnect(false)
    if (account) void disconnectArchive(account.id)
    resetDraft()
    setAccount(undefined)
    setTarget(undefined)
    setExtras(undefined)
    setTab('backup')
    setHistory([])
    setKeys([])
  }
  function addFiles(input: HTMLInputElement) {
    const next = [...files]
    const seen = new Set(files.map((f) => f.path.toLowerCase()))
    let skipped = 0
    for (const f of Array.from(input.files || [])) {
      const path = f.webkitRelativePath || f.name
      try {
        attachmentPath(path)
      } catch {
        skipped++
        continue
      }
      if (!seen.has(path.toLowerCase())) {
        next.push({ path, data: f })
        seen.add(path.toLowerCase())
      } else skipped++
    }
    input.value = ''
    clear()
    setFiles(next)
    if (skipped) setStatus('已跳过 ' + skipped + ' 个重复、隐藏或不支持的文件。请核对附件列表。')
  }
  function canArchive(id: string) {
    if (current.current.blocked(id)) throw Error('项目正在处理或含未保存的草稿，请完成任务并保存后再试。')
  }
  function upload() {
    if (!project || !target || !picked || choices.loading) return
    void run(picked.kind === 'workspace' ? '准备项目快照' : '校验定稿素材', async (signal) => {
      if (picked.kind !== 'cut') canArchive(picked.project.id)
      setDone(undefined)
      const { snap, payload } =
        picked.kind === 'workspace'
          ? await archiveSnapshot(project.id).then((snap) => ({ snap, payload: snap.project }))
          : { snap: undefined, payload: await getFinalProject(picked, project, signal) }
      signal.throwIfAborted()
      const final = picked.kind !== 'workspace'
      const result = await archiveProject(
        target,
        payload,
        final ? [] : files,
        final ? ('定稿 · ' + (note.trim() || payload.title)).slice(0, 100) : note,
        signal,
        setProgress,
      )
      const same =
        snap && current.current.projects.find((p) => p.id === project.id)?.updated === snap.project.updated
      setDone({
        final,
        version: result,
        uploaded: result.uploaded,
        reused: result.reused,
        local:
          snap && target.cloud && same && !snap.hasPending && !current.current.blocked(project.id)
            ? { id: project.id, revision: snap.revision }
            : undefined,
      })
      setKeys((old) => [result.key, ...old.filter((k) => k !== result.key)])
      setNote('')
      setFiles([])
    })
  }
  async function showHistory(
    dest: ArchiveTarget,
    n: number,
    index: string[] | undefined,
    signal: AbortSignal,
  ) {
    setTab('history')
    setExtras(undefined)
    setHistory([])
    const found = index ?? (await versionKeys(dest, signal))
    const start = Math.max(0, Math.min(n, Math.ceil(found.length / pageSize) - 1))
    setKeys(found)
    setPage(start)
    const list: HistoryRow[] = []
    for (const key of found.slice(start * pageSize, start * pageSize + pageSize)) {
      try {
        list.push({ key, version: await receipt(dest, key, signal) })
      } catch (e) {
        signal.throwIfAborted()
        list.push({ key })
      }
    }
    setHistory(list)
  }
  function browse(n = 0, refresh = true) {
    if (target)
      void run('读取归档版本', (signal) => showHistory(target, n, refresh ? undefined : keys, signal))
  }
  function restore(version: VersionEntry) {
    if (target)
      void run('读取项目副本', async (signal) => {
        const snapshot = await restoreVersion(target, version.key, signal, setProgress)
        const copy = await restoreArchive(snapshot, signal)
        disconnect()
        current.current.restored(copy)
      })
  }
  function verify(version: VersionEntry) {
    if (target)
      void run('校验归档', async (signal) => {
        await restoreVersion(target, version.key, signal, setProgress, true)
        setStatus((target.cloud ? remote : '本地文件夹') + '项目和附件完整性校验通过。')
      })
  }
  function release() {
    if (!target?.cloud || !done?.local || confirmation !== '确认释放') return
    const { id, revision } = done.local
    void run('重新校验' + remote + '副本', async (signal) => {
      canArchive(id)
      const latest = await archiveSnapshot(id)
      if (latest.revision !== revision || latest.hasPending)
        throw Error('项目已有修改或待处理任务，请重新归档。')
      if (!(await versionKeys(target, signal)).includes(done.version.key))
        throw Error(remote + '版本已不可用。')
      const copy = await restoreVersion(target, done.version.key, signal, setProgress, true)
      if (copy.id !== id || copy.updated !== latest.project.updated)
        throw Error(remote + '版本与本地项目不一致。')
      signal.throwIfAborted()
      canArchive(id)
      await current.current.release(id, revision)
      resetDraft()
      select('')
      setStatus('已从本机工作区移除项目。外部文件保留，可从历史版本恢复。')
    })
  }
  function showExtras(version: VersionEntry) {
    if (target)
      void run('读取附件清单', async (signal) => {
        setLimit(50)
        setExtras({ version, files: await attachments(target, version.key, signal) })
      })
  }
  function getFile(file: Extra) {
    if (!target) return
    // Stream multi-block attachments into a new directory even when just one is selected.
    if (file.size > blockBytes) return saveFiles([file])
    void run('下载附件', async (signal) => {
      const data = await downloadFile(target, file, signal)
      signal.throwIfAborted()
      const url = URL.createObjectURL(data)
      const a = document.createElement('a')
      a.download = file.path.split('/').at(-1)!
      a.href = url
      a.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 60000)
      setStatus('已提交到浏览器或桌面版下载。')
    })
  }
  function saveFiles(selected: Extra[]) {
    if (target && selected.length)
      void run('选择附件保存位置', async (signal) => {
        const dir = await chooseDirectory()
        signal.throwIfAborted()
        const name = await saveAttachments(target, selected, dir, signal, setProgress)
        setStatus('已保存至 ' + dir.name + '/' + name)
      })
  }
  if (initialId === undefined) return null
  const detail = done?.version.info
  const totalFiles = files.reduce((s, f) => s + f.data.size, 0)
  return (
    <Modal wide title="云归档" close={close}>
      <section className="archive-panel">
        {!target ? (
          <ArchiveConnect {...{ working: disabled, run, connected, clear, autoConnect }} />
        ) : (
          <>
            <div className="archive-path row">
              {target.cloud ? <Cloud size={18} /> : <FolderOpen size={18} />}
              <span title={target.label}>{target.label}</span>
              <button disabled={disabled} onClick={disconnect}>
                <Unplug size={14} />
                切换存储
              </button>
            </div>
            {account?.notice && (
              <p className="archive-alert" role="alert">
                {account.notice}
              </p>
            )}
            <div className="archive-method archive-tabs">
              <button
                disabled={disabled}
                aria-pressed={tab === 'backup'}
                onClick={() => {
                  clear()
                  setTab('backup')
                }}
              >
                <CloudUpload size={16} />
                归档项目
              </button>
              <button disabled={disabled} aria-pressed={tab === 'history'} onClick={() => browse()}>
                <History size={16} />
                历史版本 <span>{keys.length}</span>
              </button>
            </div>
            {tab === 'backup' ? (
              <div className="archive-backup">
                {done && detail ? (
                  <div className="archive-done">
                    <div className="archive-symbol">
                      <ShieldCheck size={27} />
                    </div>
                    <h3>{target.cloud ? remote + '归档校验通过' : '本地归档校验通过'}</h3>
                    <p>
                      《{detail.title}》 · {date(detail.created)}
                      <br />
                      素材及附件 {bytes(detail.bytes)} · 新增写入 {bytes(done.uploaded)} · 复用{' '}
                      {bytes(done.reused)} · {detail.attachments} 个附件
                    </p>
                    {!target.cloud && <small>请在阿里云盘客户端确认已完成上传。此处只校验了本地文件。</small>}
                    {done.final && <small>定稿可从历史版本恢复，原工作区和本机工程均保留。</small>}
                    {!done.final && account?.kind === 'webdav' && (
                      <small>
                        已从 WebDAV 服务读回归档。释放本地项目前，请确认服务端已持久保存这份副本。
                      </small>
                    )}
                    {target.cloud && !done.final && !done.local && (
                      <small>项目有未完成的任务或已发生变化，本次保留本机项目。</small>
                    )}
                    {!confirm ? (
                      <div className="row wrap">
                        <button disabled={disabled} className="btn" onClick={resetDraft}>
                          继续归档
                        </button>
                        <button disabled={disabled} className="primary" onClick={() => browse()}>
                          查看版本
                        </button>
                        {!!done.local && (
                          <button className="btn warn" disabled={disabled} onClick={() => setConfirm(true)}>
                            释放本地项目
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="archive-warning">
                        <b>确定从本机移除《{detail.title}》？</b>
                        <p>
                          将再次校验{remote}
                          版本，再移除本机项目和其中的媒体、任务记录。独立的素材文件不会删除。恢复后需重新开始未归档的任务。
                        </p>
                        <div className="row">
                          <input
                            disabled={disabled}
                            aria-label="确认释放"
                            placeholder="输入“确认释放”"
                            value={confirmation}
                            onChange={(e) => setConfirmation(e.target.value)}
                          />
                          <button
                            className="btn"
                            disabled={disabled}
                            onClick={() => {
                              setConfirm(false)
                              setConfirmation('')
                            }}
                          >
                            返回
                          </button>
                          <button
                            className="btn warn"
                            disabled={disabled || confirmation !== '确认释放'}
                            onClick={release}
                          >
                            校验并释放
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    {!projects.length ? (
                      <div className="archive-empty">
                        <Archive />
                        本机暂无项目，可切换到历史版本恢复。
                      </div>
                    ) : (
                      <>
                        <label>
                          本机项目
                          <select
                            disabled={disabled}
                            value={projectId}
                            onChange={(e) => {
                              select(e.target.value)
                              resetDraft()
                            }}
                          >
                            {!project && <option value="">请选择项目</option>}
                            {projects.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.title}
                              </option>
                            ))}
                          </select>
                        </label>
                        {project && (
                          <FinalCutPanel
                            options={choices}
                            locked={disabled}
                            reset={resetDraft}
                            bytes={bytes}
                            extra={totalFiles}
                            run={run}
                          />
                        )}
                        <label>
                          版本备注
                          <input
                            maxLength={100}
                            disabled={disabled}
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                            placeholder="可选，如「第一集调色完成」"
                          />
                        </label>
                      </>
                    )}
                    {!!project && (
                      <>
                        {picked?.kind === 'workspace' && (
                          <div className="archive-extra">
                            <div>
                              <b>
                                <Paperclip size={15} /> 外部附件
                              </b>
                              <small>可附加原片、音源、字幕或工程文档。不会自动收集工作区外的文件。</small>
                            </div>
                            <div className="row">
                              <input
                                hidden
                                type="file"
                                multiple
                                ref={fileInput}
                                onChange={(e) => addFiles(e.currentTarget)}
                              />
                              <input
                                hidden
                                type="file"
                                multiple
                                ref={(el) => {
                                  folderInput.current = el
                                  el?.setAttribute('webkitdirectory', '')
                                }}
                                onChange={(e) => addFiles(e.currentTarget)}
                              />
                              <button
                                disabled={disabled}
                                className="btn"
                                onClick={() => fileInput.current?.click()}
                              >
                                添加文件
                              </button>
                              <button
                                disabled={disabled}
                                className="btn"
                                onClick={() => folderInput.current?.click()}
                              >
                                添加文件夹
                              </button>
                            </div>
                          </div>
                        )}
                        {picked?.kind === 'workspace' && !!files.length && (
                          <details className="archive-filelist">
                            <summary>
                              {files.length} 个附件 · {bytes(totalFiles)}　核对清单
                            </summary>
                            <button className="btn" disabled={disabled} onClick={() => setFiles([])}>
                              清空附件
                            </button>
                            {files.slice(0, draftLimit).map((f) => (
                              <div key={f.path} className="row">
                                <span>{f.path}</span>
                                <small>{bytes(f.data.size)}</small>
                                <button
                                  className="icon-btn"
                                  disabled={disabled}
                                  aria-label={'移除附件 ' + f.path}
                                  onClick={() => setFiles((fs) => fs.filter((i) => i !== f))}
                                >
                                  <X size={14} />
                                </button>
                              </div>
                            ))}
                            {files.length > draftLimit && (
                              <button
                                type="button"
                                disabled={disabled}
                                className="btn"
                                onClick={() => setDraftLimit((n) => n + 100)}
                              >
                                显示更多（还有 {files.length - draftLimit} 项）
                              </button>
                            )}
                          </details>
                        )}
                        <small>
                          {picked?.kind === 'workspace'
                            ? '包含剧本、分镜、对话、内嵌素材及参考音频。请检查附件中是否含密钥。'
                            : ''}
                          归档未额外加密，请用私人目录。
                          {target.cloud
                            ? '校验会读回全部数据，可能产生下载流量费。'
                            : '请用网盘客户端上传整个归档目录。'}
                        </small>
                        <div className="row spread archive-go">
                          <small>每次归档都会创建一个版本，已存在的分块将复用。</small>
                          <button
                            className="primary"
                            disabled={disabled || choices.loading || !picked}
                            onClick={upload}
                          >
                            <CloudUpload size={16} />
                            开始归档
                          </button>
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            ) : extras ? (
              <div className="archive-history">
                <div className="row spread">
                  <button
                    className="btn"
                    disabled={disabled}
                    onClick={() => {
                      setExtras(undefined)
                      clear()
                    }}
                  >
                    <ChevronLeft size={15} />
                    返回版本
                  </button>
                  <b>附件 · {extras.files.length}</b>
                  <button className="btn" disabled={disabled} onClick={() => saveFiles(extras.files)}>
                    <FolderOpen size={15} />
                    保存全部附件
                  </button>
                </div>
                <div className="archive-filelist">
                  {extras.files.slice(0, limit).map((f) => (
                    <div className="row" key={f.path}>
                      <span>{f.path}</span>
                      <small>{bytes(f.size)}</small>
                      <button
                        className="icon-btn"
                        disabled={disabled}
                        aria-label={'下载 ' + f.path}
                        title={f.size > blockBytes ? '选择文件夹，分块保存此附件' : '下载附件'}
                        onClick={() => getFile(f)}
                      >
                        {f.size > blockBytes ? <FolderOpen size={16} /> : <Download size={16} />}
                      </button>
                    </div>
                  ))}
                  {extras.files.length > limit && (
                    <button className="btn" onClick={() => setLimit((v) => v + 100)}>
                      显示更多
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="archive-history">
                <div className="row spread">
                  <small>恢复为可编辑的本机副本。外部附件按需下载，任务不会重新执行。</small>
                  <button className="btn" disabled={disabled} onClick={() => browse()}>
                    <RefreshCw size={14} />
                    刷新
                  </button>
                </div>
                {!history.length && !disabled && (
                  <div className="archive-empty">
                    <History />
                    此目录暂时没有可读取的版本
                  </div>
                )}
                {history.map(({ key, version }) => (
                  <article key={key}>
                    {version ? (
                      <>
                        <div className="archive-info">
                          <b>{version.info.title}</b>
                          {version.info.note && <p>{version.info.note}</p>}
                          <small>
                            {date(version.info.created)} · {version.info.episodes} 集 · {version.info.shots}{' '}
                            镜 · 素材及附件 {bytes(version.info.bytes)}
                          </small>
                        </div>
                        <div className="row wrap">
                          {!!version.info.attachments && (
                            <button disabled={disabled} className="btn" onClick={() => showExtras(version)}>
                              <Files size={15} />
                              附件 {version.info.attachments}
                            </button>
                          )}
                          <button className="btn" disabled={disabled} onClick={() => verify(version)}>
                            校验
                          </button>
                          <button className="primary" disabled={disabled} onClick={() => restore(version)}>
                            <CloudDownload size={16} />
                            恢复副本
                          </button>
                        </div>
                      </>
                    ) : (
                      <small className="warn">
                        {date(Number(versionName.exec(key)?.[1]))} · 版本记录读取失败，请检查连接或同步状态。
                      </small>
                    )}
                  </article>
                ))}
                {keys.length > pageSize && (
                  <div className="row archive-pagination">
                    <button
                      className="icon-btn"
                      aria-label="上一页"
                      disabled={disabled || !page}
                      onClick={() => browse(page - 1, false)}
                    >
                      <ChevronLeft />
                    </button>
                    <small>
                      {page + 1} / {Math.ceil(keys.length / pageSize)}
                    </small>
                    <button
                      className="icon-btn"
                      aria-label="下一页"
                      disabled={disabled || (page + 1) * pageSize >= keys.length}
                      onClick={() => browse(page + 1, false)}
                    >
                      <ChevronRight />
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
        {disabled && (
          <div className="archive-progress" role="status">
            <div className="row">
              <LoaderCircle className="spin" size={16} />
              <b>{progress?.stage || working}</b>
              <span className="spacer" />
              {progress && (
                <small>
                  {bytes(progress.done)} / {bytes(progress.total)}
                </small>
              )}
              <button className="btn" onClick={() => controller.current?.abort()}>
                取消操作
              </button>
            </div>
            {progress && <progress value={progress.done} max={Math.max(1, progress.total)} />}
          </div>
        )}
        {error && (
          <p className="archive-alert" role="alert">
            <TriangleAlert size={16} />
            {error}
          </p>
        )}
        {status && (
          <p className="archive-status" role="status">
            <CheckCircle2 size={16} />
            {status}
          </p>
        )}
      </section>
    </Modal>
  )
}
