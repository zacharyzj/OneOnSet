// Local content identity, independent of the file name and modification date.
// Hash all bytes with a bounded working set, including the final short block.
// This is a versioned review key, not the delivery file's SHA-256 checksum.
const keys = new WeakMap<Blob, string>()
export async function mediaKey(file: Blob, signal: AbortSignal, report?: (n: number) => void) {
  signal.throwIfAborted()
  const cached = keys.get(file)
  if (cached) return cached
  if (!file.size || file.size > 128 * 1024 ** 3) throw Error('请选择不超过 128 GiB 的有效视频。')
  const block = 4 * 1024 ** 2
  const tag = new TextEncoder().encode('OneOnSet/review/1/' + file.size + '/')
  const data = new Uint8Array(tag.length + Math.ceil(file.size / block) * 32)
  data.set(tag)
  for (let pos = 0; pos < file.size; pos += block) {
    signal.throwIfAborted()
    const part = await file.slice(pos, pos + block).arrayBuffer()
    data.set(new Uint8Array(await crypto.subtle.digest('SHA-256', part)), tag.length + 32 * (pos / block))
    report?.(Math.min(100, Math.floor((100 * (pos + block)) / file.size)))
  }
  const key = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (c) =>
    c.toString(16).padStart(2, '0'),
  ).join('')
  signal.throwIfAborted()
  keys.set(file, key)
  return key
}
export function timecode(ms: number) {
  const n = Math.max(0, Math.round(ms))
  const pad = (v: number) => String(v).padStart(2, '0')
  return (
    pad(Math.floor(n / 60000)) +
    ':' +
    pad(Math.floor(n / 1000) % 60) +
    '.' +
    String(n % 1000).padStart(3, '0')
  )
}
