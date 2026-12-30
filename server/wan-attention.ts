import { solMinTokens, type WanBackend, type WanCapabilities } from '../src/comfyPerformance.ts'
import type { Graph } from './comfy-workflow.ts'

function option(input: any, name: string) {
  const options = Array.isArray(input?.[0]) ? input[0] : input?.[1]?.options
  return Array.isArray(options) && options.includes(name)
}

// Probe the selected port only. A node may exist without its CUDA kernels,
// and older ComfyUI builds expose different sparse attention methods.
export function wanCapabilities(info: any, device?: string): WanCapabilities {
  const cuda = typeof device === 'string' && /nvidia|geforce|quadro/i.test(device)
  const dense = info?.ModelAttentionBackend?.input?.required
  const sparse = info?.BlockSparseAttention?.input?.required
  const methods = sparse?.selection?.[1]?.options
  return {
    int8: cuda && dense?.model?.[0] === 'MODEL' && option(dense.attention, 'comfy kitchen attention'),
    sol:
      cuda &&
      sparse?.model?.[0] === 'MODEL' &&
      sparse?.selection?.[0] === 'COMFY_DYNAMICCOMBO_V3' &&
      Array.isArray(methods) &&
      methods.some((m) => m?.key === 'sol-attn' && m.inputs?.required?.tau?.[0] === 'FLOAT') &&
      sparse.start_percent?.[0] === 'FLOAT' &&
      sparse.end_percent?.[0] === 'FLOAT' &&
      sparse.dense_blocks?.[0] === 'STRING' &&
      sparse.min_tokens?.[0] === 'INT' &&
      sparse.extra_tokens?.[0] === 'INT' &&
      option(sparse.sink_conditioning, 'exact_kv_and_rows') &&
      sparse.verbose?.[0] === 'BOOLEAN',
  }
}

// Apply only to the denoiser. Preserve encoder/VAE precision, sampler settings,
// LoRAs and the high-to-low noise handoff. Never patch H3 or S2V globally.
export function withWanAttention(graph: Graph, backend: WanBackend): Graph {
  if (backend === 'native') return graph
  if (
    !['Wan22ImageToVideoLatent', 'WanImageToVideo', 'WanFirstLastFrameToVideo'].includes(
      graph['8']?.class_type,
    )
  )
    throw Error('该注意力设置仅适用于 Wan 5B 和 A14B。')
  const result = { ...graph }
  for (const [id, patch] of [
    ['9', '31'],
    ['17', '32'],
  ]) {
    const sampler = graph[id]
    if (!sampler) continue
    const model = sampler.inputs.model
    result[patch] =
      backend === 'int8'
        ? { class_type: 'ModelAttentionBackend', inputs: { model, attention: 'comfy kitchen attention' } }
        : {
            class_type: 'BlockSparseAttention',
            inputs: {
              model,
              selection: 'sol-attn',
              'selection.tau': 1.3,
              start_percent: 0.2,
              end_percent: 0.9,
              dense_blocks: '',
              min_tokens: solMinTokens,
              extra_tokens: 256,
              sink_conditioning: 'exact_kv_and_rows',
              verbose: true,
            },
          }
    result[id] = { ...sampler, inputs: { ...sampler.inputs, model: [patch, 0] } }
  }
  return result
}
