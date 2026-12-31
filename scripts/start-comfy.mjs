import { once } from 'node:events'
import { parseArgs } from 'node:util'
import { launchComfy } from '../server/comfy-service.ts'
import { h3Port, launchH3 } from '../server/h3-service.ts'
import { assertH3Idle, comfyStatus } from '../server/comfy.ts'
import { h3Model } from '../src/media.ts'
import { defaultComfyProfile, isComfyProfile } from '../src/comfyPerformance.ts'

const { values } = parseArgs({
  options: {
    portable: { type: 'boolean' },
    s2v: { type: 'boolean' },
    port: { type: 'string' },
    profile: { type: 'string' },
  },
})
const profile = values.profile ?? defaultComfyProfile
if (!isComfyProfile(profile)) throw Error('请选择 --profile balanced、performance 或 low。')
const portable = values.portable || values.s2v || values.profile !== undefined
const port = values.port === undefined ? (portable ? 8188 : h3Port) : Number(values.port)
if (port === h3Port && portable) throw Error('8191 专用于 MiniMax H3。便携版请使用 8188 或 8000。')

async function startH3() {
  const instances = new Map()
  const signal = AbortSignal.timeout(30_000)
  const status = await comfyStatus(signal, instances)
  const h3 = status.videos?.[h3Model.id]
  if (h3?.ready) {
    console.log('MiniMax H3 已就绪，端口', h3.port)
    return
  }
  if (instances.has(h3Port)) throw Error('8191 已有服务，请检查 MiniMax H3 的节点和权重。')
  await assertH3Idle(instances, signal)
  console.log('正在启动 MiniMax H3，端口', h3Port, '，日志见 .local/comfy-instance-8191/comfy.log。')
  return launchH3()
}

const child = port === h3Port ? await startH3() : launchComfy(false, port, values.s2v, profile)
if (child) {
  const [code] = await once(child, 'close')
  process.exitCode = code ?? 1
}
