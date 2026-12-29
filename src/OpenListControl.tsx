import './openlist.css'
import { useEffect, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  CircleStop,
  Download,
  HardDrive,
  LoaderCircle,
  Play,
  QrCode,
  RefreshCw,
} from 'lucide-react'
import { api, message } from './api.ts'
import type { OpenListStatus } from './archiveProtocol.ts'

type Action = 'install' | 'start' | 'stop'
type Props = {
  working?: boolean
  run?: (label: string, task: (signal: AbortSignal) => Promise<void>) => void
  login?: (drive: string, linked: boolean, start: boolean) => void
}
const titles = {
  unsupported: '当前系统请连接 WebDAV',
  missing: '未安装',
  invalid: '需修复',
  installing: '正在安装',
  installed: '已停止',
  starting: '正在启动',
  running: '运行中',
  stopping: '正在停止',
}
const control = (action: Action | 'status', signal: AbortSignal) =>
  api<OpenListStatus>('openlist', { action }, signal)
export function OpenListControl({ working, run, login }: Props) {
  const [status, set] = useState<OpenListStatus>()
  const [busy, act] = useState<Action>()
  const [error, fail] = useState('')
  const [drive, pick] = useState('resource')
  const [tick, refresh] = useState(0)
  const local = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => local.current?.abort(), [])
  useEffect(() => {
    const ctrl = new AbortController()
    let timer = 0
    async function update() {
      try {
        const state = await control('status', ctrl.signal)
        if (ctrl.signal.aborted) return
        set(state)
        timer = window.setTimeout(
          update,
          busy || ['installing', 'starting', 'stopping'].includes(state.phase) ? 500 : 7000,
        )
      } catch (e) {
        if (!ctrl.signal.aborted) fail(message(e))
      }
    }
    void update()
    return () => {
      ctrl.abort()
      window.clearTimeout(timer)
    }
  }, [tick, busy])
  const phase = status?.phase
  const install = phase === 'missing' || phase === 'invalid'
  const running = phase === 'running'
  const changing = !!busy || phase === 'installing' || phase === 'starting' || phase === 'stopping'
  const locked = !!working || changing
  function operate(action: Action) {
    if (locked) return
    const label =
      action === 'install'
        ? '下载并校验 OpenList'
        : action === 'start'
          ? '启动本机 OpenList'
          : '停止本机 OpenList'
    async function task(signal: AbortSignal) {
      act(action)
      fail('')
      try {
        const res = await control(action, signal)
        set(res)
        if (action === 'install') {
          signal.throwIfAborted()
          act('start')
          set(await control('start', signal))
        }
      } finally {
        act(undefined)
        refresh((i) => i + 1)
      }
    }
    if (run) run(label, task)
    else {
      const ctrl = new AbortController()
      local.current = ctrl
      void task(ctrl.signal)
        .catch((e) => {
          if (!ctrl.signal.aborted) fail(message(e))
        })
        .finally(() => {
          local.current = undefined
        })
    }
  }
  const mib = (n: number) => (n / 1048576).toFixed(1) + ' MiB'
  return (
    <section className="ol-service" aria-label="本机 OpenList">
      <div className="ol-top">
        <span className="ol-icon">
          {changing ? <LoaderCircle className="spin" size={21} /> : <HardDrive size={21} />}
        </span>
        <div className="ol-name">
          <div>
            <strong>OpenList</strong>
            {status && <small>v{status.version}</small>}
          </div>
          <small className={running ? 'ol-running' : ''}>
            {phase ? titles[phase] : error ? '状态不可用' : '检查组件中…'}
            {running && status?.port ? ' · 127.0.0.1:' + status.port : ''}
          </small>
        </div>
        <div className="ol-controls">
          <button
            type="button"
            className="icon-btn"
            aria-label="刷新 OpenList 状态"
            title="刷新状态"
            disabled={locked}
            onClick={() => {
              fail('')
              refresh((i) => i + 1)
            }}
          >
            <RefreshCw size={15} />
          </button>
          {install && (
            <button type="button" className="primary" disabled={locked} onClick={() => operate('install')}>
              <Download size={15} />
              {phase === 'invalid' ? '修复并启动' : '安装并启动'}
            </button>
          )}
          {phase === 'installed' && (
            <button type="button" className="btn" disabled={locked} onClick={() => operate('start')}>
              <Play size={14} />
              启动
            </button>
          )}
          {running && (
            <button type="button" className="btn" disabled={locked} onClick={() => operate('stop')}>
              <CircleStop size={15} />
              {status?.drive ? '停止并退出账号' : '停止'}
            </button>
          )}
          {!run && busy && (
            <button className="btn" type="button" onClick={() => local.current?.abort()}>
              取消操作
            </button>
          )}
        </div>
      </div>
      {status && (phase === 'installing' || busy === 'install') && (
        <div className="ol-meter">
          <progress value={status.received} max={status.total} />
          <small>
            {status.received >= status.total
              ? '正在校验与解压'
              : mib(status.received) + ' / ' + mib(status.total)}
          </small>
        </div>
      )}
      {error && (
        <p className="archive-alert" role="alert">
          {error}
        </p>
      )}
      {login ? (
        <div className="ol-signin">
          {phase === 'unsupported' ? (
            <>
              <h3>本机安装支持 Windows x64</h3>
              <p>可通过上方 WebDAV 连接已有的 OpenList，或选择客户端文件夹、开放平台扫码。</p>
            </>
          ) : !status?.drive ? (
            <>
              <h3>用阿里云盘 App 扫码登录</h3>
              <p>无需申请开发者应用。授权后自动连接所选云盘，可读取同一盘根目录里的旧归档。</p>
              {install && status && (
                <small>
                  可选组件 · Windows x64 · 从 GitHub 下载 {mib(status.total)}，安装时校验 SHA-256。
                </small>
              )}
              {(running || phase === 'installed') && (
                <div className="ol-link">
                  <select
                    aria-label="云盘类型"
                    disabled={locked}
                    value={drive}
                    onChange={(e) => pick(e.target.value)}
                  >
                    <option value="resource">资源库</option>
                    <option value="default">默认盘</option>
                    <option value="backup">备份盘</option>
                  </select>
                  <button
                    type="button"
                    disabled={locked}
                    className="primary"
                    onClick={() => login(drive, false, !running)}
                  >
                    <QrCode size={17} />
                    {running ? '获取登录二维码' : '启动并扫码登录'}
                  </button>
                </div>
              )}
              <small>
                OpenList 在线服务会处理扫码授权和令牌刷新，请核对手机上的文件读写权限。
                <br />
                停止组件或正常退出工作室后，会清理本机临时登录数据。
              </small>
            </>
          ) : (
            <>
              <h3>
                <CheckCircle2 size={19} /> 已挂载阿里云盘 · {status.drive}
              </h3>
              <button
                type="button"
                className="primary"
                disabled={locked}
                onClick={() => login('', true, false)}
              >
                连接已授权云盘
              </button>
              <small>
                本次运行可直接重连。切换账号或盘时，请先停止组件再扫码。撤销应用授权请在阿里云盘内操作。
              </small>
            </>
          )}
        </div>
      ) : (
        <small>云归档可选组件。仅管理工作室启动的实例。请在「云归档 → 阿里云盘」扫码授权。</small>
      )}
    </section>
  )
}

export function OpenListSettings() {
  const [expanded, open] = useState(false)
  return (
    <details className="ol-details" onToggle={(e) => open(e.currentTarget.open)}>
      <summary className="row">
        <ChevronDown size={15} />
        <strong>OpenList 本机组件 · 云归档</strong>
        <small>安装与启停</small>
      </summary>
      {expanded && <OpenListControl />}
    </details>
  )
}
