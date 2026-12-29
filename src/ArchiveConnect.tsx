import { useEffect, useState, type FormEvent } from 'react'
import { OpenListControl } from './OpenListControl.tsx'
import { WebDavConnect } from './WebDavConnect.tsx'
import { Cloud, FolderOpen, HardDrive, KeyRound, QrCode, ShieldCheck, Server } from 'lucide-react'
import { api } from './api.ts'
import type { CloudSession, ScanLogin, ScanResult, CloudKind } from './archiveProtocol.ts'
import { chooseDirectory, cloudArchive, directoryArchive, disconnectArchive } from './archiveTargets.ts'
import type { ArchiveTarget } from './archiveFormat.ts'

type ConnectProps = {
  autoConnect?: boolean
  working: boolean
  run: (stage: string, task: (signal: AbortSignal) => Promise<void>) => void
  connected: (store: ArchiveTarget, session?: CloudSession, keys?: string[]) => Promise<void>
  clear: () => void
}

export function ArchiveConnect({ working, run, connected, clear, autoConnect }: ConnectProps) {
  const [automatic, setAutomatic] = useState(autoConnect)
  const [kind, setKind] = useState<CloudKind>('alipan')
  const [method, setMethod] = useState<'direct' | 'folder' | 'developer'>('direct')
  const [qr, setQr] = useState('')
  const [scanned, setScanned] = useState(false)
  const [custom, setCustom] = useState('')
  const ali = kind === 'alipan'
  useEffect(() => {
    if (kind === 's3')
      void api<{ endpoint: string }>('archive', { action: 'target' })
        .then((x) => setCustom(x.endpoint))
        .catch(() => {})
  }, [kind])
  function folder() {
    run('打开归档目录', async (signal) => {
      const dir = await chooseDirectory()
      signal.throwIfAborted()
      const store = await directoryArchive(dir)
      const keys = await store.list(signal)
      signal.throwIfAborted()
      await connected(store, undefined, keys)
    })
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (working) return
    const fields = Object.fromEntries(new FormData(e.currentTarget))
    for (const el of e.currentTarget.querySelectorAll<HTMLInputElement>('input[type=password]')) el.value = ''
    connect(kind, fields, ali)
  }
  function connect(provider: CloudKind, fields: Record<string, unknown>, openQr = false, start = false) {
    setAutomatic(false)
    run(
      openQr
        ? '等待扫码授权'
        : provider === 'webdav'
          ? '连接 WebDAV'
          : provider === 'openlist'
            ? '连接已授权云盘'
            : '验证存储桶',
      async (signal) => {
        let id = ''
        try {
          if (start) await api('openlist', { action: 'start' }, signal)
          const data = { ...fields, kind: provider, action: 'connect' }
          if (!openQr) {
            const result = await api<{ connected: CloudSession; keys: string[] }>('archive', data, signal)
            id = result.connected.id
            signal.throwIfAborted()
            await connected(cloudArchive(result.connected), result.connected, result.keys)
          } else {
            const login = await api<ScanLogin>('archive', data, signal)
            id = login.id
            setQr(login.qr)
            setScanned(false)
            for (let tick = 0; ; tick++) {
              if (tick >= 90) throw Error('二维码已过期，请重新获取。')
              await new Promise((resolve) => window.setTimeout(resolve, 2000))
              signal.throwIfAborted()
              const state = await api<ScanResult>('archive', { action: 'poll', id }, signal)
              if (state.connected) {
                const store = cloudArchive(state.connected)
                const keys = await store.list(signal)
                signal.throwIfAborted()
                await connected(store, state.connected, keys)
                break
              }
              setScanned(!!state.scanned)
            }
          }
          id = ''
        } finally {
          setQr('')
          if (id) void disconnectArchive(id)
        }
      },
    )
  }
  return (
    <div className="archive-connect">
      <div className="archive-targets">
        {(
          [
            ['alipan', '阿里云盘', Cloud],
            ['webdav', 'WebDAV', Server],
            ['oss', '阿里云 OSS', HardDrive],
            ['s3', 'S3 兼容', HardDrive],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            type="button"
            key={id}
            disabled={working}
            aria-pressed={kind === id}
            onClick={() => {
              setAutomatic(false)
              setKind(id)
              setMethod('direct')
              clear()
            }}
          >
            <Icon size={17} />
            {label}
          </button>
        ))}
      </div>
      {ali && (
        <div className="archive-method">
          {(
            [
              ['direct', '直接扫码', QrCode],
              ['folder', '客户端文件夹', FolderOpen],
              ['developer', '开放平台扫码', KeyRound],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              disabled={working}
              aria-pressed={method === id}
              onClick={() => {
                setAutomatic(false)
                setMethod(id)
                clear()
              }}
            >
              <Icon size={16} />
              {label}
            </button>
          ))}
        </div>
      )}
      {kind === 'webdav' ? (
        <WebDavConnect {...{ working, run, clear }} connect={(fields) => connect('webdav', fields)} />
      ) : ali && method === 'direct' && !qr ? (
        <OpenListControl
          working={working}
          run={run}
          autoConnect={automatic}
          login={(drive, linked, start, remember) =>
            connect(
              'openlist',
              { login: !linked, drive, ...(remember ? { remember: true } : {}) },
              !linked,
              start,
            )
          }
        />
      ) : ali && method === 'folder' ? (
        <div className="archive-folder">
          <div className="archive-symbol">
            <FolderOpen size={27} />
          </div>
          <h3>把项目存入阿里云盘备份目录</h3>
          <p>
            选择阿里云盘电脑端的备份文件夹，或先存到普通文件夹再整目录上传。恢复时可选择已下载的归档目录。
          </p>
          <button className="primary" disabled={working} onClick={folder}>
            <FolderOpen size={16} />
            选择归档文件夹
          </button>
          <small>无需开放平台凭据。这里仅校验本地文件，云端状态请在阿里云盘客户端确认。</small>
        </div>
      ) : qr ? (
        <div className="archive-qr">
          <img width={208} height={208} src={qr} alt="阿里云盘授权二维码" />
          <b>{scanned ? '已扫码，请在手机上确认' : '使用阿里云盘 App 扫码'}</b>
          <small>
            {method === 'direct'
              ? '由 OpenList 协助授权，请确认手机上的应用与文件读写权限。'
              : '请核对应用名称及文件读写权限'}
          </small>
        </div>
      ) : (
        <form key={kind} className="archive-login" autoComplete="off" onSubmit={submit}>
          <fieldset disabled={working}>
            {ali ? (
              <>
                <p>
                  使用你自己的阿里云盘开放平台应用，需具备扫码授权和文件读写权限。没有应用凭据时可用客户端文件夹。
                </p>
                <label>
                  应用 ID
                  <input name="clientId" placeholder="Client ID" required maxLength={256} />
                </label>
                <label>
                  应用密钥
                  <input
                    name="clientSecret"
                    type="password"
                    placeholder="Client Secret"
                    autoComplete="new-password"
                    required
                    maxLength={512}
                  />
                </label>
              </>
            ) : (
              <>
                <p>
                  使用私有存储桶，凭据只需归档前缀下的列举、读取和写入权限。上传后会读回校验，可能产生下载流量费。
                </p>
                {kind === 's3' && (
                  <label className="archive-full">
                    服务地址
                    <select name="endpoint">
                      <option value="">Amazon S3</option>
                      {!!custom && <option value={custom}>{custom}</option>}
                    </select>
                    {!custom && (
                      <small>自建服务可在启动前设置 ONEONSET_S3_ENDPOINT 为 HTTPS 服务地址。</small>
                    )}
                  </label>
                )}
                <label>
                  存储桶
                  <input name="bucket" placeholder="Bucket" required maxLength={63} />
                </label>
                <label>
                  区域 ID
                  <input
                    name="region"
                    placeholder={kind === 'oss' ? 'cn-hangzhou' : 'us-west-2'}
                    required
                    maxLength={48}
                  />
                </label>
                <label>
                  访问密钥 ID
                  <input name="accessKeyId" autoComplete="off" required maxLength={256} />
                </label>
                <label>
                  访问密钥 Secret
                  <input
                    type="password"
                    name="secretAccessKey"
                    autoComplete="new-password"
                    required
                    maxLength={512}
                  />
                </label>
                <label className="archive-full">
                  临时令牌（可选）
                  <input name="sessionToken" type="password" autoComplete="new-password" maxLength={8192} />
                </label>
              </>
            )}
            <div className="row archive-full spread">
              <small>
                <KeyRound size={14} /> 凭据仅在本次连接中使用，关闭归档窗口后断开
              </small>
              <button className="primary" type="submit">
                {ali ? '获取二维码' : '连接存储桶'}
              </button>
            </div>
          </fieldset>
        </form>
      )}
      <footer>
        <ShieldCheck size={16} />
        可选择单版定稿或全量快照。恢复时创建独立副本。
      </footer>
    </div>
  )
}
