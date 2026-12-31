import { shotTimeline } from './shotTimeline.ts'
import { useMediaUrl } from './ui.tsx'
import { takeFrames, takeSource } from './takeSource.ts'
import { selectTake } from './cutSelection.ts'
import { snapshot } from './localTake.ts'
import { playable } from './sound.ts'
import { wanLabel, h3Model } from './media.ts'
import { comfyProfiles, isComfyProfile, isWanAttention, wanAttentionOptions } from './comfyPerformance.ts'
import type { Shot } from './types.ts'

const labels = { approved: '通过', pending: '复核中', rejected: '未通过', uncertain: '未判定' }
const kinds = { snap: '断裂', creak: '绷紧', impact: '撞击', gallop: '奔跑', turn: '转向', wake: '惊醒' }
function get(file: Blob, name: string) {
  const el = document.createElement('a')
  el.href = URL.createObjectURL(file)
  el.download = name
  el.click()
  setTimeout(() => URL.revokeObjectURL(el.href), 60000)
}

function ReferenceStrip({ shot }: { shot: Partial<Shot> }) {
  const frames = takeFrames(shot)
  const first = useMediaUrl(frames?.first)
  const end = useMediaUrl(frames?.end)
  if (!frames?.first && !frames?.end) return null
  return (
    <div className="take-reference-strip">
      {(
        [
          ['首帧', first, frames?.first],
          ['尾帧', end, frames?.end],
        ] as const
      ).map(([name, url, image]) =>
        image && url ? (
          <button
            className="pr-btn"
            key={name}
            title={'保存实际送入模型的' + name}
            onClick={() => get(image, '本镜-' + name + '.' + image.type.split('/')[1])}
          >
            <img src={url} alt={'实际' + name} width={42} height={44} style={{ objectFit: 'contain' }} />
            {name}
          </button>
        ) : null,
      )}
    </div>
  )
}

export function TakeDetails({
  shot,
  locked,
  save,
}: {
  shot: Shot
  locked: boolean
  save: (s: Shot) => void
}) {
  const timeline = shotTimeline(shot)
  if (!shot.video && !shot.alternative && !timeline.actions.length && !timeline.speech.length) return null
  return (
    <details className="retake-prompt">
      <summary>
        表演时间表与版本{shot.takeState && ' · ' + labels[shot.takeState]}
        {shot.alternative?.video && ' · 有候选'}
      </summary>
      {timeline.speech.map((line, i) => (
        <p key={i}>
          {line.name}
          {line.offscreen ? ' · 画外' : ''}　{line.start.toFixed(2)}–{line.end.toFixed(2)} 秒　{line.text}
          {line.words?.map((w, j) => (
            <small key={j}>
              {' '}
              {w.text} {w.start.toFixed(2)}s
            </small>
          ))}
        </p>
      ))}
      {timeline.actions.map((a, i) => (
        <p key={i}>
          {a.start.toFixed(2)} 秒 · {kinds[a.kind]} · {a.source === 'observed' ? '导演观察' : '分镜计划'}
        </p>
      ))}
      {shot.video && shot.videoSource === 'comfyui' && !takeSource(shot) && (
        <small>生成模型和种子未记录。当前设置只影响下次生成。</small>
      )}
      {(
        [
          ['当前', shot],
          ['候选', shot.alternative],
          ['上次通过', shot.lastApproved],
          ['回退前原生试拍', shot.nativeTrial],
        ] as const
      ).map(([name, v]) => {
        if (
          !v?.video ||
          (name === '回退前原生试拍' &&
            [shot, shot.alternative].some(
              (t) => t?.video === v.video || (v.renderRun?.id && t?.renderRun?.id === v.renderRun.id),
            )) ||
          (name === '上次通过' &&
            (v.video === shot.alternative?.video ||
              (v.renderRun?.id && v.renderRun.id === shot.alternative?.renderRun?.id)))
        )
          return null
        const r = v.renderRun
        const env = r?.recipe?.environment
        const info = takeSource(v)
        const edit = info?.edit
        const post = playable(v as Shot)
        return (
          <div key={name}>
            <p>
              {name} {v.takeState && labels[v.takeState]}{' '}
              {info &&
                [
                  '本镜使用',
                  wanLabel(info.model),
                  info.resolution,
                  info.width && info.height && info.width + '×' + info.height,
                  info.fps && info.fps + ' fps',
                  info.frames && info.frames + ' 帧',
                  info.model === h3Model.id &&
                    (info.nativeVoice
                      ? '原生对白'
                      : info.audio
                        ? '配音引导'
                        : info.audio === false
                          ? '仅图文'
                          : undefined),
                  info.continued && '接前镜尾帧',
                  info.end && '指定尾帧',
                  info.engine === 'sdcpp'
                    ? 'stable-diffusion.cpp'
                    : info.engine === 'comfyui'
                      ? 'ComfyUI'
                      : undefined,
                  info.engineVersion,
                  info.sampler,
                  info.steps && info.steps + ' 步',
                  info.lightx2v && 'LightX2V',
                  isComfyProfile(env?.profile) && comfyProfiles[env.profile] + '模式',
                  isWanAttention(env?.wanAttention) && wanAttentionOptions[env.wanAttention],
                  '种子 ' + (info.seed ?? '未记录'),
                  r?.motionFrames && '接续 ' + r.motionFrames + ' 帧',
                ]
                  .filter(Boolean)
                  .join(' · ')}
            </p>
            {v.voiceTake && (
              <small>
                {v.voiceTake.plan.reason} · {v.voiceTake.fault || v.voiceTake.warning || '请在成片验收中听审'}
              </small>
            )}
            {edit && (
              <small>
                从底片第 {edit.first + 1} 帧起保留 {edit.count} 帧{edit.superres ? ' · 已超分' : ''}
              </small>
            )}
            {info?.end && !takeFrames(v)?.end && <small>记录了尾帧条件，未留存原图。</small>}
            <ReferenceStrip shot={v} />
            {v.timing?.mismatch && <small>口型检查 · {v.timing.mismatch.detail}</small>}
            {r?.reason && <small>{r.reason}</small>}
            {v.quality?.review?.summary && <small>{v.quality.review.summary}</small>}
            <button className="pr-btn" onClick={() => get(v.video!, name + '-原片.mp4')}>
              保存原片
            </button>
            {post && post !== v.video && (
              <button className="pr-btn" onClick={() => get(post, name + '-后期.mp4')}>
                保存后期
              </button>
            )}
            {(r || info) && (
              <button
                className="pr-btn"
                onClick={() =>
                  get(
                    new Blob([JSON.stringify(r ? { ...r, frames: undefined } : info, null, 2)], {
                      type: 'application/json',
                    }),
                    r
                      ? (env?.engine === 'sdcpp' ? 'sdcpp-' : 'ComfyUI-') + r.id + '.json'
                      : name + '-生成参数.json',
                  )
                }
              >
                保存参数
              </button>
            )}
            {name !== '当前' && v.takeState === 'approved' && (
              <button
                className="pr-btn"
                disabled={locked || !!shot.pendingRun}
                onClick={() =>
                  save({
                    ...selectTake(shot, v),
                    alternative: snapshot(shot),
                    lastApproved: shot.takeState === 'approved' ? snapshot(shot) : undefined,
                  })
                }
              >
                恢复通过版
              </button>
            )}
          </div>
        )
      })}
      {shot.takeHistory
        ?.slice(-5)
        .reverse()
        .map((h) => (
          <small key={h.id}>
            {new Date(h.created).toLocaleString()} · {h.state && labels[h.state]} · {h.seed} {h.reason}
          </small>
        ))}
    </details>
  )
}
