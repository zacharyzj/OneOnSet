// Only keep state for processes launched by this app. ComfyUI's /free also
// clears the node cache, so avoid sending it on every task in an audio batch.
export async function idleComfyQueue(port: number, signal: AbortSignal) {
  const response = await fetch('http://127.0.0.1:' + port + '/queue', { redirect: 'error', signal })
  if (!response.ok) {
    await response.body?.cancel()
    return false
  }
  const q = await response.json()
  return (
    Array.isArray(q?.queue_running) &&
    !q.queue_running.length &&
    Array.isArray(q?.queue_pending) &&
    !q.queue_pending.length
  )
}

export class ComfyMemory {
  private generation = 0
  private unloaded = 0

  used() {
    this.generation++
  }

  async release(port: number, parent?: AbortSignal): Promise<'empty' | 'busy' | 'requested' | 'failed'> {
    if (this.unloaded === this.generation) return 'empty'
    const generation = this.generation
    const timeout = AbortSignal.timeout(8000)
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
    try {
      if (!(await idleComfyQueue(port, signal)) || this.generation !== generation) return 'busy'
      const res = await fetch('http://127.0.0.1:' + port + '/free', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      })
      await res.body?.cancel()
      if (!res.ok) return 'failed'
      this.unloaded = generation
      return 'requested'
    } catch {
      // If a service is busy or unreachable, try again at the next transition.
      return 'failed'
    }
  }
}
