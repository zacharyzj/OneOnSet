import { GetObjectCommand, ListObjectsCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import {
  archiveRoot,
  chunkName,
  objectLimit,
  versionName,
  type CloudCommand,
} from '../src/archiveProtocol.ts'
import { field, readLimited, type Bucket } from './archiveTransport.ts'

// Server configuration, rather than a URL embedded in an imported project, can
// enable a private S3 host. The user must explicitly choose that endpoint.
export function extraEndpoint() {
  const raw = process.env.ONEONSET_S3_ENDPOINT
  const url = raw && URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    return ''
  return url.origin
}

export function s3Settings(input: CloudCommand) {
  const bucket = field(input, 'bucket', 63)
  const region = field(input, 'region', 48)
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$/.test(region))
    throw Error('请填写正确的存储桶名称和区域 ID。')
  const oss = input.kind === 'oss'
  const custom = !oss && !!input.endpoint
  if (custom && input.endpoint !== extraEndpoint()) throw Error('本机未配置此 S3 服务地址。')
  const endpoint = oss
    ? 'https://s3.oss-' + region + '.aliyuncs.com'
    : custom
      ? extraEndpoint()
      : 'https://s3.' + region + '.amazonaws.com' + (region.startsWith('cn-') ? '.cn' : '')
  return {
    bucket,
    region,
    endpoint,
    forcePathStyle: custom,
    credentials: {
      accessKeyId: field(input, 'accessKeyId', 256),
      secretAccessKey: field(input, 'secretAccessKey', 512),
      ...(input.sessionToken ? { sessionToken: field(input, 'sessionToken', 8192) } : {}),
    },
  }
}
export function s3Archive(input: CloudCommand): Bucket {
  const { bucket, ...options } = s3Settings(input)
  const client = new S3Client({
    ...options,
    maxAttempts: 3,
    followRegionRedirects: false,
    disableHostPrefix: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  const prefix = archiveRoot + '/'
  const params = (key: string) => ({ Bucket: bucket, Key: prefix + key })
  async function safe<T>(sig: AbortSignal, fn: () => Promise<T>) {
    try {
      return await fn()
    } catch {
      sig.throwIfAborted()
      throw Error('访问存储桶失败，请检查区域、凭据、网络及归档目录的读写和列举权限。')
    }
  }
  return {
    label: (input.kind === 'oss' ? '阿里云 OSS' : 'S3') + ' · ' + bucket,
    close: () => client.destroy(),
    async list(signal) {
      const names: string[] = []
      const markers = new Set<string>()
      let marker = ''
      do {
        if (markers.has(marker) || markers.size >= 2000) throw Error('存储桶分页异常。')
        markers.add(marker)
        const page = await safe(signal, () =>
          client.send(
            new ListObjectsCommand({
              Bucket: bucket,
              Prefix: prefix,
              Marker: marker || undefined,
              MaxKeys: 1000,
            }),
            { abortSignal: signal },
          ),
        )
        for (const item of page.Contents ?? []) {
          if (!item.Key?.startsWith(prefix)) continue
          const key = item.Key.slice(prefix.length)
          if (versionName.test(key) || chunkName.test(key)) names.push(key)
        }
        if (!page.IsTruncated) break
        marker = page.NextMarker || page.Contents?.at(-1)?.Key || ''
        if (!marker) throw Error('存储桶分页不完整。')
      } while (marker)
      return names
    },
    async read(name, signal) {
      const limit = objectLimit(name)
      return safe(signal, async () => {
        const { Body } = await client.send(new GetObjectCommand(params(name)), { abortSignal: signal })
        if (!Body) throw Error('归档不可用。')
        return readLimited(Body.transformToWebStream(), limit)
      })
    },
    async write(name, bytes, signal) {
      objectLimit(name)
      await safe(signal, () =>
        client.send(
          new PutObjectCommand({
            ...params(name),
            Body: bytes,
            ContentType: 'application/octet-stream',
            ContentLength: bytes.byteLength,
          }),
          { abortSignal: signal },
        ),
      )
    },
  }
}
