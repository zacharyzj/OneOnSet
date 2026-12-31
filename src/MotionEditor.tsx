import { actions, type Beat, type Blocking } from './motionBeats.ts'

export function MotionEditor({
  value,
  required,
  canCancel,
  onChange,
}: {
  value?: Blocking
  required: boolean
  canCancel: boolean
  onChange: (plan: Blocking | undefined) => void
}) {
  const add = () => onChange({ source: '', entry: '', exit: '', tempo: 'natural', beats: [] })
  if (!value)
    return (
      <div className="pr-row">
        <button type="button" className="pr-btn" onClick={add}>
          添加动作计划
        </button>
        {required && <small className="warn">投递前需补齐动作与首尾状态。</small>}
      </div>
    )
  const plan = value
  const patch = (change: Partial<Blocking>) => onChange({ ...plan, ...change })
  const beat = (i: number, row: Partial<Beat>) =>
    patch({ beats: plan.beats.map((b, n) => (n === i ? { ...b, ...row } : b)) })
  return (
    <details className="pr-blocking" open={canCancel || undefined}>
      <summary>动作与首尾状态 · {plan.beats.length} 个动作</summary>
      <div className="pr-form">
        <label>
          对应剧本原文
          <textarea
            rows={2}
            maxLength={320}
            placeholder="摘录本镜负责的动作，避免包含下一镜的内容"
            value={plan.source}
            onChange={(e) => patch({ source: e.target.value })}
          />
        </label>
        <div className="pr-fields">
          <label>
            首帧状态
            <input maxLength={160} value={plan.entry} onChange={(e) => patch({ entry: e.target.value })} />
          </label>
          <label>
            镜尾状态
            <input maxLength={160} value={plan.exit} onChange={(e) => patch({ exit: e.target.value })} />
          </label>
          <label>
            下镜首帧
            <input
              maxLength={160}
              placeholder="同下一镜的首帧状态，末镜留空"
              value={plan.next ?? ''}
              onChange={(e) => patch({ next: e.target.value || undefined })}
            />
          </label>
          <label>
            表演速度
            <select
              value={plan.tempo}
              onChange={(e) => patch({ tempo: e.target.value as Blocking['tempo'] })}
            >
              <option value="natural">正常速度</option>
              <option value="slow">有意慢动作</option>
              <option value="still">静态观察</option>
            </select>
          </label>
        </div>
        <small>按镜内秒数排列。持续动作填写结束秒数，瞬间动作可留空。</small>
        {plan.beats.map((b, i) => (
          <div className="pr-beat" key={i}>
            <label>
              动作 {i + 1}
              <select
                value={b.kind}
                onChange={(e) => beat(i, { kind: e.target.value as Beat['kind'], word: undefined })}
              >
                {Object.entries(actions).map(([kind, label]) => (
                  <option key={kind} value={kind}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              开始（秒）
              <input
                type="number"
                min={0}
                step="any"
                value={Number.isFinite(b.at) ? b.at : ''}
                onChange={(e) => beat(i, { at: e.target.valueAsNumber })}
              />
            </label>
            <label>
              结束（秒）
              <input
                type="number"
                min={0}
                step="any"
                value={b.until ?? ''}
                onChange={(e) =>
                  beat(i, { until: e.target.value === '' ? undefined : e.target.valueAsNumber })
                }
              />
            </label>
            <button
              type="button"
              aria-label={'删除动作 ' + (i + 1)}
              className="pr-btn"
              onClick={() => patch({ beats: plan.beats.filter((_, n) => n !== i) })}
            >
              删除
            </button>
            {(b.kind === 'other' || b.word !== undefined) && (
              <label className="pr-word">
                实发动作词
                <input
                  maxLength={60}
                  placeholder="将逐字核对这段提示词"
                  value={b.word ?? ''}
                  onChange={(e) => beat(i, { word: e.target.value || undefined })}
                />
              </label>
            )}
          </div>
        ))}
        <div className="pr-row">
          <button
            className="pr-btn"
            type="button"
            disabled={plan.beats.length >= 12}
            onClick={() =>
              patch({
                beats: [
                  ...plan.beats,
                  { kind: 'walk', at: plan.beats.at(-1)?.until ?? plan.beats.at(-1)?.at ?? 0 },
                ],
              })
            }
          >
            添加动作
          </button>
          {canCancel && (
            <button type="button" className="pr-btn" onClick={() => onChange(undefined)}>
              取消添加
            </button>
          )}
        </div>
      </div>
    </details>
  )
}
