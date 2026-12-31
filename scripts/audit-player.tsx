// Bundled as a self-contained HTML page. The user selects the exact local
// master. Neither the media nor the decisions are sent to a server.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { DeliveryReview } from '../src/DeliveryReview.tsx'
import { mediaKey } from '../src/reviewMedia.ts'
import { validCutReview, type AuditContext, type CutReview } from '../src/cutChecks.ts'

const { context, name, title, initial, expected } = JSON.parse(
  document.getElementById('data')!.textContent!,
) as {
  context: AuditContext
  name: string
  title: string
  initial?: CutReview
  expected: string
}
const storageKey = 'OneOnSet/review/' + context.key + '/' + context.layout
function restore() {
  try {
    const old = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (validCutReview(old) && old.key === context.key && old.layout === context.layout) {
      if (!initial) return old
      // A local draft can never clear a rejection saved on disk, or vice versa.
      const existing = new Map(initial.decisions.map((d) => [d.id, d]))
      for (const d of old.decisions) if (existing.get(d.id)?.state !== 'reject') existing.set(d.id, d)
      return { ...initial, decisions: [...existing.values()] }
    }
  } catch {}
  return initial
}
function Page() {
  const [review, update] = useState(restore)
  const [file, choose] = useState<File>()
  const [status, notify] = useState('载入送审文件，核对全部内容后才能开始。')
  const [loading, load] = useState(false)
  function report() {
    if (!review) return
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([JSON.stringify(review, null, 2)], { type: 'application/json' }))
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 10000)
  }
  return (
    <>
      <header>
        <span>OneOnSet · 独立审片</span>
        <h1>{title}</h1>
        <p>{status}</p>
        <label>
          选择同版成片
          <input
            type="file"
            accept="video/*"
            disabled={loading}
            onChange={async (e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (!f) return
              choose(undefined)
              load(true)
              try {
                const key = await mediaKey(f, new AbortController().signal, (p) =>
                  notify('正在核对影片 ' + p + '%'),
                )
                if (key !== expected) throw Error('内容不同，不能套用这份记录。请载入对应的成片。')
                choose(f)
                notify('已核对文件 · ' + f.name)
              } catch (e) {
                notify(e instanceof Error ? e.message : '读取失败，请核对文件。')
              } finally {
                load(false)
              }
            }}
          />
        </label>
        <button disabled={!review} onClick={report}>
          导出审查记录
        </button>
      </header>
      {file && (
        <DeliveryReview
          file={file}
          context={context}
          review={review}
          locked={false}
          finishLabel="导出验收记录"
          finish={report}
          save={(value) => {
            update(value)
            try {
              localStorage.setItem(storageKey, JSON.stringify(value))
            } catch {
              notify('浏览器无法暂存，请导出记录。')
            }
          }}
        />
      )}
      <footer>
        只在本机读取。请将记录保存到本项目的 {name}，再运行最终校验。中途也可导出存疑或未通过的记录。
      </footer>
    </>
  )
}
createRoot(document.getElementById('root')!).render(<Page />)
