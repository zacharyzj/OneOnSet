import { useState } from 'react'
import { api, message, type Connections } from './api.ts'
import {
  localEngines,
  postBackends,
  type ComfyPreferences,
  type LocalEngine,
  type PostBackend,
} from './comfyPerformance.ts'

export function LocalAcceleration({
  connections,
  changes,
  update,
  refresh,
}: {
  connections: Connections
  changes: ComfyPreferences
  update: (next: ComfyPreferences) => void
  refresh: (value: Connections) => void
}) {
  const engine = changes.localEngine ?? connections.localEngine ?? 'auto'
  const backend = changes.postBackend ?? connections.postBackend ?? 'auto'
  const reuse = changes.reuseWorkers ?? connections.reuseWorkers ?? true
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const snapshot = connections.workers
  const state = connections.acceleration
  const models = [snapshot?.cpu, snapshot?.gpu].filter((w) => !!w)
  async function release() {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await api<string>('free-workers')
      refresh(await api<Connections>('status'))
      setNotice(result)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="local-media-service local-acceleration" aria-label="本机批量与推理引擎">
      <div className="row spread wrap">
        <strong>本机批量与推理引擎</strong>
        <button type="button" className="btn" disabled={busy} onClick={() => void release()}>
          {busy ? '正在释放…' : '释放常驻组件'}
        </button>
      </div>
      <label className="reuse-workers">
        <input
          type="checkbox"
          checked={reuse}
          onChange={(e) => update({ ...changes, reuseWorkers: e.currentTarget.checked })}
        />
        复用配音、口型、配乐、TensorRT 后期和 C++ 生图进程
      </label>
      <small>
        {reuse
          ? '连续制作可省去重复启动。更换模型会释放原组件，GPU 空闲 120 秒、CPU 空闲 60 秒后自动退出。'
          : '新任务各自启动，用完立即退出。已有空闲进程会按原定时间退出。'}
        CPU 与 GPU 各有一个队列，可同时工作。
      </small>
      {snapshot && (
        <small>
          上次检测 · CPU 队列 {snapshot.cpuQueue} · GPU 队列 {snapshot.gpuQueue} ·{' '}
          {models.length
            ? models.map((w) => w.model + (w.busy ? ' 生成中' : ' 待用')).join('、')
            : '没有常驻组件'}
        </small>
      )}
      {error && <small role="alert">{error}</small>}
      {notice && <small role="status">{notice}</small>}
      <div className="comfy-preferences">
        <label>
          图片与视频引擎
          <select
            aria-label="图片与视频引擎"
            value={engine}
            onChange={(e) => update({ ...changes, localEngine: e.target.value as LocalEngine })}
          >
            {Object.entries(localEngines).map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          补帧与超分引擎
          <select
            aria-label="补帧与超分引擎"
            value={backend}
            onChange={(e) => update({ ...changes, postBackend: e.target.value as PostBackend })}
          >
            {Object.entries(postBackends).map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <small>
        {engine === 'comfy'
          ? '全部使用已连接的 ComfyUI 服务。'
          : engine === 'sdcpp'
            ? '优先用 stable-diffusion.cpp，采样和画面可能变化。未支持的工作流仍需 ComfyUI。'
            : '已就绪的 ComfyUI 优先。未连接时，兼容模型且显存、内存充足才用 C++。切换后同一种子可能产生不同画面。'}
        {engine !== 'comfy' && state && ' ' + state.sdcpp.detail}
      </small>
      <small>
        {backend === 'native'
          ? '补帧、超分只用原生 PyTorch。'
          : 'TensorRT 仅使用本机编译的引擎。缺少引擎或加速失败时使用 PyTorch。'}
        {backend !== 'native' && state && ' ' + state.tensorrt}
      </small>
      {state?.last && <small>最近一次引擎选择 · {state.last}</small>}
      <small>保存后对新任务生效。更改引擎无需重启本机服务。</small>
    </section>
  )
}
