import { useEffect, useRef, useState } from 'react'
import type { Shot } from './types.ts'
import { readDataURL } from './importFiles.ts'
import { Modal } from './ui.tsx'
import { matchReceipts, acceptsReceipt } from './matchReceipts.ts'

export function ReceiptImport({
  shots,
  locked,
  apply,
  close,
}: {
  shots: Shot[]
  locked: boolean
  apply: (shots: Shot[]) => void
  close: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [progress, setProgress] = useState('')
  const [error, fail] = useState('')
  const [preview, show] = useState<{
    base: Shot[]
    next: Shot[]
    count: number
    ends: number
    edits: number
  }>()
  const ctrl = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => ctrl.current?.abort(), [])
  async function inspect(files: File[]) {
    ctrl.current?.abort()
    const c = new AbortController()
    ctrl.current = c
    setProgress('核对回执与尾帧…')
    fail('')
    show(undefined)
    try {
      const local = files
        .map((data) => ({ path: data.webkitRelativePath.split('/').slice(1).join('/'), data }))
        .filter((f) => acceptsReceipt(f.path))
      const matches = await matchReceipts(shots, local, c.signal, (n) =>
        setProgress('核对底片 ' + n + ' / ' + shots.length),
      )
      if (!matches.size) throw Error('未找到可补录的镜头。请核对单集目录、底片、首帧和尾帧是否齐全。')
      const next = shots.slice()
      let ends = 0,
        edits = 0
      for (const [i, { capture, first, end }] of matches) {
        const s = shots[i]
        if (end) ends++
        if (capture.edit) edits++
        next[i] = {
          ...s,
          capture,
          takeFrames: { first, end },
          videoH3End: capture.end,
          videoLightx2v: undefined,
          h3EndFrame: s.h3EndFrame ?? (end ? await readDataURL(end) : undefined),
          processed:
            s.processed && capture.edit ? { ...s.processed, cutHash: capture.edit.cutHash } : s.processed,
        }
        c.signal.throwIfAborted()
      }
      show({ base: shots, next, count: matches.size, ends, edits })
    } catch (e) {
      if (!c.signal.aborted) fail(e instanceof Error ? e.message : '无法读取本机生成记录。')
    } finally {
      if (!c.signal.aborted) setProgress('')
    }
  }
  const changed = !!preview && preview.base !== shots
  return (
    <Modal title="补录本集生成参数" close={close}>
      <p>
        选择单集目录，内含 clips 下的 H3 回执、frames 下的参考图。如有 editlist.json 和 shots
        下的剪辑记录，也会核对裁切范围。
      </p>
      <small>
        只在本机核对文件内容。跳过已记录、正在生成、回执冲突或参考图不符的镜头。保留现有影片、已选尾帧和下次生成设置。
      </small>
      <input
        ref={input}
        hidden
        type="file"
        multiple
        {...{ webkitdirectory: '' }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) void inspect(files)
        }}
      />
      <div className="row" style={{ marginTop: 16 }}>
        <button className="pr-btn" disabled={!!progress || locked} onClick={() => input.current?.click()}>
          选择回执目录
        </button>
        <span role="status">{progress}</span>
      </div>
      {preview && (
        <p>
          可补录 {preview.count} / {shots.length} 镜 · 含尾帧 {preview.ends} 镜 · 裁切记录 {preview.edits} 镜
        </p>
      )}
      {(changed || error) && (
        <p className="warn" role="alert">
          {changed ? '本集已变更，请重新选择回执目录。' : error}
        </p>
      )}
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
        <button className="pr-btn" onClick={close}>
          取消
        </button>
        <button
          className="pr-btn pr-main"
          disabled={locked || changed || !preview || !!progress}
          onClick={() => {
            if (preview && !changed) {
              apply(preview.next)
              close()
            }
          }}
        >
          确认补录
        </button>
      </div>
    </Modal>
  )
}
