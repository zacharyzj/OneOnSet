// The order and normalization are part of the existing on-disk receipt format.
// Include only the original inputs, excluding result metadata and the graph.
export function inputIdentity(input: Record<string, unknown>) {
  const keys = [
    'seed',
    'model',
    'prompt',
    'seconds',
    'ratio',
    'resolution',
    'lightx2v',
    'lowNoiseStrength',
    'speechStrength',
    'poseStrength',
    'frameType',
    'endFrameType',
    'inputs',
    // Omitted on all pre-native receipts to preserve their exact digest.
    'h3Native',
  ]
  return JSON.stringify(Object.fromEntries(keys.map((key) => [key, input[key]])))
}

export function workflowIdentity(workflow: object) {
  return JSON.stringify(workflow, (key, value) => {
    // Ignore volatile upload/output names, but preserve prompt text verbatim.
    if (typeof value === 'string' && ['image', 'audio', 'filename_prefix'].includes(key))
      return value.replace(/^(muxu[_/])(?:[0-9a-f]{64}|[0-9a-f-]{36})/i, '$1<input>')
    return value
  })
}
