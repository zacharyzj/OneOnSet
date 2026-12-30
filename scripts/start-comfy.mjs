import { once } from 'node:events'
import { parseArgs } from 'node:util'
import { launchComfy } from '../server/comfy-service.ts'
import { defaultComfyProfile, isComfyProfile } from '../src/comfyPerformance.ts'
const { values } = parseArgs({
  options: {
    s2v: { type: 'boolean' },
    port: { type: 'string', default: '8188' },
    profile: { type: 'string', default: defaultComfyProfile },
  },
})
if (!isComfyProfile(values.profile)) throw Error('请选择 --profile balanced、performance 或 low。')
const child = launchComfy(false, Number(values.port), values.s2v, values.profile)
const [code] = await once(child, 'close')
process.exitCode = code ?? 1
