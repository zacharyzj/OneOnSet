import type { castVoices } from './dubbingVoice.ts'
import type { Effects } from './sound.ts'
import type { Shot } from './types.ts'
import { lineVoice, parseDialogue } from './voiceTurns.ts'

type Cast = ReturnType<typeof castVoices>
export type LocalSlot = 'cpu' | 'gpu'

// Resolve saved character bindings the same way as speechRequest. A reference,
// an unknown assignment or a mixed batch may need CUDA later in the task.
export function voiceSlot(cast: Cast, voices: string[]): LocalSlot {
  const cpu =
    voices.length > 0 &&
    voices.every((key) => {
      const profile = cast.get(key)?.profile
      if (profile?.kind === 'reference') return false
      return (profile?.voice ?? key).startsWith('kokoro:')
    })
  return cpu ? 'cpu' : 'gpu'
}

export function batchVoiceSlot(cast: Cast, shots: Shot[]): LocalSlot {
  const voices = shots.flatMap((s) =>
    s.dubbing ? [] : parseDialogue(s.dialogue, s.characters, true).map((line) => lineVoice(line, cast, '')),
  )
  return voiceSlot(cast, voices)
}

export function postSlot(effects: Effects): LocalSlot {
  return effects.deflicker && !effects.restoreFaces && !effects.interpolate && !effects.upscale
    ? 'cpu'
    : 'gpu'
}
