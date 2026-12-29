import { createHash } from 'node:crypto'
import { objectHash, objectLimit } from '../src/archiveProtocol.ts'
import type { CloudCommand } from '../src/archiveProtocol.ts'

export interface Bucket {
  label: string
  readonly notice?: string
  list(signal: AbortSignal): Promise<string[]>
  read(name: string, signal: AbortSignal): Promise<Uint8Array>
  write(name: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>
  close?(): void
}
export function field(input: CloudCommand, key: string, max = 2048) {
  const value = input[key]
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value))
    throw Error('请补全归档连接信息，并检查格式。')
  return value.trim()
}
export function checkBytes(name: string, bytes: Uint8Array) {
  if (
    !bytes.length ||
    bytes.length > objectLimit(name) ||
    createHash('sha256').update(bytes).digest('hex') !== objectHash(name)
  )
    throw Error('归档数据校验失败。请重试，原项目仍然保留。')
}

export async function qrImage(img: Response) {
  if (!img.ok || !img.body) throw Error('无法获取阿里云盘授权二维码。')
  const data = await readLimited(img.body, 1024 * 1024)
  const format =
    data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      ? 'png'
      : data.subarray(0, 3).toString('hex') === 'ffd8ff'
        ? 'jpeg'
        : ''
  if (!format) throw Error('阿里云盘未返回二维码图片。')
  return 'data:image/' + format + ';base64,' + data.toString('base64')
}

// Both fetch and the AWS SDK expose asynchronously iterable streams on Node.
export async function readLimited(
  stream: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  limit: number,
) {
  if (!(Symbol.asyncIterator in stream)) throw Error('无法读取归档响应流。')
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of stream) {
    length += chunk.byteLength
    if (length > limit) throw Error('归档文件超过大小上限。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}
