import { useEffect, useMemo, useState } from 'react'
import { DeliveryReview } from './DeliveryReview.tsx'
import { exportTake } from './cutSelection.ts'
import { reviewResult, type FilmReview, type ReviewMap } from './review.ts'
import { motionConflicts } from './motionPlan.ts'
import { download } from './project.ts'
import { isPreview } from './videoSource.ts'
import type { Episode } from './types.ts'

type Props = {
  episode: Episode
  record: FilmReview
  map: ReviewMap
  file: Blob
  locked: boolean
  save: (record: FilmReview) => void
}
async function signature(data: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)))
  return Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('')
}
export function EpisodeDelivery({ episode, record, map, file, locked, save }: Props) {
  const { key, duration } = record
  const blockers: string[] = []
  const selection = episode.shots.map(exportTake)
  const clips = map.map((r, i) => {
    const s = selection[i]
    const label = '第 ' + (i + 1) + ' 镜'
    const prompt = s?.renderRun?.prompt || s?.direction?.motion
    if (!s || s.id !== r.id) blockers.push(label + '与当前工程不符，请重新核对导出版本。')
    else {
      if (
        s.pendingRun ||
        s.videoOutdated ||
        s.takeState === 'pending' ||
        s.takeState === 'rejected' ||
        s.timing?.state === 'rejected' ||
        s.quality?.review?.verdict === 'reject' ||
        isPreview(s)
      )
        blockers.push(label + '有未解决的制作问题或仍是离线预演，请先处理。')
      if (s.voiceTake?.fault) blockers.push(label + ' · ' + s.voiceTake.fault)
      if (
        s.voiceTake &&
        (!s.dubbing?.audio.size || (s.voiceTake.plan.route === 'native') !== !!s.dubbing.native)
      )
        blockers.push(label + ' · 声轨缺失或已更换，请重新核实版本。')
      for (const issue of motionConflicts({ shot: s, next: selection[i + 1], script: episode.body, prompt }))
        blockers.push(label + ' · ' + issue)
    }
    return {
      id: r.id,
      start: map[i - 1]?.end ?? 0,
      end: i === map.length - 1 ? duration : r.end,
      description: s?.description ?? '',
      expectation: s?.expectation,
      blocking: s?.blocking,
      dialogue: s?.dialogue || undefined,
      ...(s?.voiceTake
        ? { voice: s.voiceTake.plan, voiceHash: s.renderRun?.recipe?.outputHash ?? s.capture?.outputHash }
        : {}),
      prompt,
    }
  })
  if (map.length !== selection.length) blockers.push('当前工程与文件镜数不符。')
  const open = episode.reviewBook?.issues.filter(
    (i) => (i.scope === 'film' || map.some((m) => m.id === i.shot?.id)) && !reviewResult(i, key),
  ).length
  if (open) blockers.push('复审清单仍有 ' + open + ' 项，请到成片对比定位处理。')
  const encoded = JSON.stringify([clips, episode.body])
  const [stamp, store] = useState<{ encoded: string; layout: string }>()
  useEffect(() => {
    let current = true
    void signature(encoded).then((layout) => {
      if (current) store({ encoded, layout })
    })
    return () => {
      current = false
    }
  }, [encoded])
  const layout = stamp?.encoded === encoded ? stamp.layout : undefined
  const review = record.checks
  const stale = review && review.layout !== layout
  const priorReject = stale && review.decisions.some((d) => d.state === 'reject')
  const context = useMemo(
    () => ({ key, duration, clips, layout: layout ?? '', blockers }),
    [key, duration, encoded, layout, JSON.stringify(blockers)],
  )
  if (!layout) return <small>正在核对演出与剪辑版本…</small>
  if (priorReject)
    return <p className="rv-caution">此文件有未通过的记录。更改分镜文字不能解除问题，请返修后载入新版。</p>
  return (
    <>
      {stale && <p className="rv-caution">分镜或剧本已改变，以前的结论不再适用。请按当前剪辑重新验收。</p>}
      <DeliveryReview
        key={key + layout}
        file={file}
        review={stale ? undefined : review}
        context={context}
        locked={locked}
        save={(checks) => save({ ...record, map, checks })}
        finishLabel="保存已验收成片"
        finish={() => {
          const url = URL.createObjectURL(file)
          download(
            url,
            (episode.title || '本集') +
              '-已验收-' +
              key.slice(0, 8) +
              (file.type.includes('webm') ? '.webm' : '.mp4'),
          )
          setTimeout(() => URL.revokeObjectURL(url), 60000)
        }}
      />
    </>
  )
}
