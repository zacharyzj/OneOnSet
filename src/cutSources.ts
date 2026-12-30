import { intIn, isDigest, record, validSourceData, type TakeSource } from './takeSource.ts'

// V2 keeps the entire V1 binary section in place. Append only unique PNG
// end references after the soundtrack, addressed exclusively by SHA-256.
export type TailPart = { hash: string; size: number }
export const maxTailBytes = 96 * 1024 ** 2
export function cutSources(meta: Record<string, unknown>, v2: boolean) {
  const captures: (TakeSource | undefined)[] = []
  const tails: TailPart[] = []
  if (!v2) return { captures, tails }
  const invalid = () => Error('定稿内的生成参数、裁切范围或尾帧清单不匹配。')
  if (
    !Array.isArray(meta.shots) ||
    !Array.isArray(meta.tailFrames) ||
    meta.tailFrames.length > meta.shots.length
  )
    throw invalid()
  const used = new Set<string>()
  for (const item of meta.shots) {
    const { capture: s, rawHash, frameHash, cutHash, duration } = record(item)
    if (s === undefined) {
      captures.push(undefined)
      continue
    }
    if (
      !validSourceData(s) ||
      !s.outputHash ||
      s.outputHash !== rawHash ||
      !s.frameHash ||
      s.frameHash !== frameHash ||
      (s.edit &&
        (s.edit.cutHash !== cutHash ||
          typeof duration !== 'number' ||
          typeof meta.fps !== 'number' ||
          Math.abs(duration * meta.fps - s.edit.count) > 0.02))
    )
      throw invalid()
    if (s.endFrameHash) used.add(s.endFrameHash)
    captures.push(s)
  }
  let bytes = 0
  for (const t of meta.tailFrames) {
    const { hash, size } = record(t)
    if (!isDigest(hash) || !used.delete(hash) || !intIn(size, 12, 12 * 1024 ** 2)) throw invalid()
    bytes += size
    if (bytes > maxTailBytes) throw invalid()
    tails.push({ hash, size })
  }
  if (used.size) throw invalid()
  return { captures, tails }
}
