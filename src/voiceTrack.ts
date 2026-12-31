import { dialogueTolerance, type VoicePlan } from './dialogueReview.ts'

// Read only moov/trak/mdia/hdlr in an unfragmented local H3 MP4.
// A track is necessary, not proof of speech. Ignore labels inside mdat.
export function hasAudioTrack(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const text = (i: number) => String.fromCharCode(...data.subarray(i, i + 4))
  const tree = ['moov', 'trak', 'mdia', 'hdlr']
  function walk(from: number, until: number, depth: number): boolean {
    for (let pos = from; pos + 8 <= until;) {
      const size = view.getUint32(pos)
      const n = size === 1 && pos + 16 <= until ? Number(view.getBigUint64(pos + 8)) : size || until - pos
      const start = pos + (size === 1 ? 16 : 8)
      if (!Number.isSafeInteger(n) || pos + n < start || pos + n > until) return false
      if (text(pos + 4) === tree[depth]) {
        if (
          depth === 3 ? start + 12 <= pos + n && text(start + 8) === 'soun' : walk(start, pos + n, depth + 1)
        )
          return true
      }
      pos += n
    }
    return false
  }
  return walk(0, data.length, 0)
}

// Input is the same validated 16 kHz mono PCM16 WAV submitted to H3.
// Fail only on digital silence, never infer correct speech from a waveform.
export function requireGuideContent(wav: Uint8Array, plan: Pick<VoicePlan, 'windows' | 'strict'>) {
  const samples = wav.subarray(44)
  if (!samples.some((v) => v !== 0)) throw Error('引导音全静音。')
  const margin = dialogueTolerance(plan)
  for (const [i, [at, until]] of plan.windows.entries()) {
    const from = Math.max(0, Math.floor((at - margin) * 16000))
    const to = Math.ceil((until + margin) * 16000)
    if (!samples.subarray(from * 2, to * 2).some((v) => v !== 0))
      throw Error('第 ' + (i + 1) + ' 段计划对白附近的画内引导音全静音，请先核对时码、旁白与干声。')
  }
}
