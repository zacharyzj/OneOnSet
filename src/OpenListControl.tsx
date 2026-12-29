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
  ShieldCheck,
} from 'lucide-react'
import { api, message } from './api.ts'
import type { OpenListStatus } from './archiveProtocol.ts'

type Action = 'install' | 'start' | 'stop' | 'remember' | 'forget'
type Props = {
  working?: boolean
  run?: (label: string, task: (signal: AbortSignal) => Promise<void>) => void
  autoConnect?: boolean
  login?: (drive: string, linked: boolean, start: boolean, remember?: boolean) => void
}
const titles = {
  unsupported: '当前系统请连接 WebDAV',
  missing: '未安装',
  invalid: '需修复',
  installing: '正在安装',
  installed: '已停止',
  starting: '正在启动',
  saving: '正在加密保存',
  restoring: '正在恢复阿里云盘登录',
  running: '运行中',
  stopping: '正在停止',
}
const control = (action: Action | 'status', signal: AbortSignal) =>
  api<OpenListStatus>('openlist', { action }, signal)
const changingPhases = new Set(['installing', 'starting', 'stopping', 'restoring', 'saving'])
export function OpenListControl({ working, run, login, autoConnect }: Props) {
  const [status, set] = useState<OpenListStatus>()
  const [busy, act] = useState<Action>()
  const [error, fail] = useState('')
  const [remember, chooseRemember] = useState(false)
  const attempted = useRef(false)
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
        timer = window.setTimeout(update, busy || changingPhases.has(state.phase) ? 500 : 7000)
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
  const changing = !!busy || (!!phase && changingPhases.has(phase))
  const locked = !!working || changing
  const remembered = !!status?.remembered
  useEffect(() => {
    if (
      autoConnect &&
      login &&
      running &&
      remembered &&
      status?.drive &&
      !status.notice &&
      !locked &&
      !attempted.current
    ) {
      attempted.current = true
      login('', true, false)
    }
  }, [autoConnect, login, running, remembered, status, locked])
  function operate(action: Action) {
    if (locked) return
    const label = {
      install: '下载并校验 OpenList',
      start: remembered ? '恢复阿里云盘登录' : '启动本机 OpenList',
      stop: '停止本机 OpenList',
      remember: '加密保存阿里云盘登录',
      forget: '退出账号并清除本机登录记录',
    }[action]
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
              {remembered ? '恢复登录' : '启动'}
            </button>
          )}
          {running && status?.drive && status.canRemember && (!remembered || status.notice) && (
            <button type="button" className="btn" disabled={locked} onClick={() => operate('remember')}>
              <ShieldCheck size={15} />
              {status.notice ? '重试保存登录' : '记住此设备'}
            </button>
          )}
          {(running || remembered) && (
            <button
              type="button"
              className="btn"
              disabled={locked}
              onClick={() => operate(remembered ? 'forget' : 'stop')}
            >
              <CircleStop size={15} />
              {remembered
                ? running
                  ? '退出并忘记此设备'
                  : '忘记此设备'
                : status?.drive
                  ? '停止并退出账号'
                  : '停止'}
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
      {status?.notice && !error && !changing && (
        <p className="archive-alert" role="alert">
          {status.notice}
        </p>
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
          ) : phase === 'restoring' ? (
            <p role="status">正在恢复已记住的账号和云盘…</p>
          ) : remembered && !status?.drive ? (
            <>
              <h3>这台设备已保存登录</h3>
              <p>可重新连接原来的云盘。要改用其他账号或云盘，请先忘记此设备。</p>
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
              {status?.canRemember && (
                <label className="ol-remember">
                  <input
                    type="checkbox"
                    checked={remember}
                    disabled={locked}
                    onChange={(e) => chooseRemember(e.currentTarget.checked)}
                  />
                  <span>
                    记住此设备<small>用当前 Windows 账户加密保存登录信息，下次启动自动登录。</small>
                  </span>
                </label>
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
                    onClick={() => login(drive, false, !running, remember)}
                  >
                    <QrCode size={17} />
                    {running ? '获取登录二维码' : '启动并扫码登录'}
                  </button>
                </div>
              )}
              <small>
                OpenList 在线服务会处理扫码授权和令牌刷新，请核对手机上的文件读写权限。
                <br />
                {remember
                  ? '只在私人设备上勾选。随时可退出并忘记此设备。'
                  : '未勾选时，停止组件或退出工作室会清除临时登录。'}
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
                {remembered
                  ? '已记住此设备，下次启动自动登录。切换账号或盘前，请先退出并忘记此设备。'
                  : '本次运行可直接重连。切换账号或盘时，请先停止组件再扫码。'}
                撤销应用授权请在阿里云盘内操作。
              </small>
            </>
          )}
        </div>
      ) : (
        <small>
          {remembered
            ? '已记住此设备。退出工作室后，下次启动仍会自动登录。'
            : '云归档可选组件。仅管理工作室启动的实例。请在「云归档 → 阿里云盘」扫码授权。'}
        </small>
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
