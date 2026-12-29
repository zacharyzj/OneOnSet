import { useRef, useState, type FormEvent } from 'react'
import { ChevronUp, FolderOpen, Folder, KeyRound, Plug } from 'lucide-react'
import { api } from './api.ts'

type Props = {
  working: boolean
  run: (label: string, task: (signal: AbortSignal) => Promise<void>) => void
  connect: (fields: Record<string, FormDataEntryValue>) => void
  clear: () => void
}
export function WebDavConnect({ working, run, connect, clear }: Props) {
  const form = useRef<HTMLFormElement>(null)
  const [path, select] = useState('')
  const [folders, show] = useState<string[]>()
  const [limit, more] = useState(40)
  const pass = useRef<HTMLInputElement>(null)
  function browse(folder: string) {
    if (!form.current?.reportValidity() || working) return
    const data = Object.fromEntries(new FormData(form.current))
    run('读取 WebDAV 目录', async (signal) => {
      const names = await api<string[]>(
        'archive',
        { ...data, path: folder, action: 'browse', kind: 'webdav' },
        signal,
      )
      signal.throwIfAborted()
      show(names)
      select(folder)
      more(40)
    })
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (working) return
    const fields = Object.fromEntries(new FormData(e.currentTarget))
    if (pass.current) pass.current.value = ''
    connect(fields)
  }
  function reset() {
    show(undefined)
    clear()
  }
  return (
    <form ref={form} className="archive-login" autoComplete="off" onSubmit={submit}>
      <fieldset disabled={working}>
        <p>连接已有的 OpenList、NAS 或其他 WebDAV 服务。请使用专用账号和已有的私人目录。</p>
        <label className="archive-full">
          WebDAV 地址
          <input
            type="url"
            name="endpoint"
            required
            maxLength={2048}
            spellCheck={false}
            placeholder="https://cloud.example.com/dav/"
            onChange={() => {
              reset()
              if (pass.current) pass.current.value = ''
              select('')
            }}
          />
          <small>本机 OpenList 示例 http://127.0.0.1:5244/dav/　其他设备请使用 HTTPS。</small>
        </label>
        <label>
          用户名
          <input name="username" required autoComplete="off" maxLength={256} onChange={reset} />
        </label>
        <label>
          应用密码
          <input
            name="password"
            type="password"
            ref={pass}
            autoComplete="new-password"
            required
            maxLength={4096}
            onChange={reset}
          />
        </label>
        <div className="archive-full dav-choose">
          <label>
            归档父目录
            <input
              name="path"
              placeholder="留空使用上述目录"
              maxLength={2048}
              value={path}
              onChange={(e) => {
                select(e.target.value)
                reset()
              }}
            />
          </label>
          <button type="button" className="btn" onClick={() => browse(path)}>
            <FolderOpen size={15} />
            浏览目录
          </button>
        </div>
        {folders && (
          <div className="archive-full dav-browser" aria-label="WebDAV 子目录">
            <div className="row spread">
              <small>
                {folders.length ? '共 ' + folders.length + ' 个子目录' : '没有子目录，可连接当前目录'}
              </small>
              <button
                className="btn"
                type="button"
                disabled={!path.split('/').some(Boolean)}
                onClick={() => browse(path.split('/').filter(Boolean).slice(0, -1).join('/'))}
              >
                <ChevronUp size={14} />
                上一级
              </button>
            </div>
            {folders.slice(0, limit).map((folder) => (
              <button
                key={folder}
                className="dav-dir"
                type="button"
                onClick={() => browse([...path.split('/').filter(Boolean), folder].join('/'))}
              >
                <Folder size={15} />
                <span>{folder}</span>
              </button>
            ))}
            {limit < folders.length && (
              <button className="btn" type="button" onClick={() => more((n) => n + 100)}>
                显示更多
              </button>
            )}
          </div>
        )}
        <div className="row archive-full spread">
          <small>
            <KeyRound size={14} /> 凭据仅在本次连接中使用。浏览时不会写入文件。
          </small>
          <button className="primary" type="submit">
            <Plug size={16} />
            连接 WebDAV
          </button>
        </div>
      </fieldset>
    </form>
  )
}
