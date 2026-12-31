import { preset } from './autoCast.ts'
import { monoPcmWav, voiceKey } from './characterVoice.ts'
import { castVoices } from './dubbingVoice.ts'
import { measureVoice, stampVoice } from './shotTimeline.ts'
import { performShot } from './voiceFirst.ts'
import { parseDialogue, lineVoice } from './voiceTurns.ts'
import { projectVoicePlan, type VoicePlan, type VoiceMode } from './voiceRoute.ts'
import { hasAudioTrack } from './voiceTrack.ts'
import type { Shot, Project, ComfyModelStatus } from './types.ts'
import { hasVisibleSpeech } from './wanSound.ts'

// Use one decision for the queue, batch modal, and automation. Only the
// original user/shot setting opts a previously imported take into this flow.
export function h3Dialogue(
  p: Project,
  shot: Shot,
  status?: ComfyModelStatus,
  mode?: VoiceMode,
  guide = p.h3Audio !== false,
) {
  const voicePlan = projectVoicePlan(p, shot, status, mode)
  const native = voicePlan?.route === 'native'
  const synth = voicePlan?.route === 'guided' && (!shot.dubbing || !!shot.dubbing.native)
  const wantsGuide =
    guide &&
    !native &&
    voicePlan?.route !== 'offscreen' &&
    (synth || (!!shot.dubbing?.audio?.size && hasVisibleSpeech(shot)))
  const support = !!(shot.h3EndFrame ? status?.h3LastAudio : status?.h3Audio)
  const issue =
    voicePlan?.route === 'offscreen' && (!shot.dubbing?.audio?.size || shot.dubbing.native)
      ? '请先生成独立画外音。'
      : voicePlan?.route === 'guided' && !guide
        ? '配音引导已关闭，请启用后再拍这一镜。'
        : voicePlan?.route === 'guided' && !wantsGuide
          ? '画内配音不可用，请重新核对角色、台词和干声。'
          : synth && parseDialogue(shot.dialogue, shot.characters).some((l) => l.offscreen || !l.name)
            ? '请先在配音面板安排混合画外音或确认说话人。'
            : synth && voicePlan.speakers.length !== 1
              ? '请先按角色生成多人的独立配音。'
              : wantsGuide && !support
                ? '当前 H3 服务不支持本镜配音引导，请检查音频 VAE 和首尾帧能力。'
                : ''
  return { voicePlan, h3Native: native, h3Audio: wantsGuide, h3Fallback: native && support && guide, issue }
}

// Preserve existing bindings. Only use a local Qwen preset for a single,
// clearly named speaker. Do not change the cast or call an external director.
export async function localGuide(p: Project, shot: Shot, signal: AbortSignal) {
  if (shot.dubbing && !shot.dubbing.native) return shot
  const lines = parseDialogue(shot.dialogue, shot.characters, true)
  const name = lines[0]?.name
  if (!name || lines.some((l) => l.name !== name || l.offscreen)) throw Error('请先按角色制作独立配音。')
  const role = p.assets.find((a) => a.kind === 'character' && voiceKey(a.name) === voiceKey(name))
  const fallback = preset(
    name + ' ' + (role?.description ?? shot.description),
    lines[0].text,
    new Set(),
  ).profile
  const voice = lineVoice(lines[0], castVoices(p), fallback.voice)
  if (!voice.startsWith('cast:') && Object.hasOwn(p.characterVoices ?? {}, voiceKey(name)))
    throw Error('已指定的角色音色未就绪，请先核对绑定。')
  const local = { ...p, agents: { ...p.agents, director: 'demo' as const } }
  return performShot(
    local,
    { ...shot, voiceMode: 'guided', dubbing: undefined },
    {
      source: shot.dialogue,
      lines: lines.map((line) => ({ ...line, voice })),
      follow: false,
      align: false,
      delivery: 'auto',
      signal,
      progress: () => {},
    },
  )
}

export async function nativeTake(shot: Shot, plan: VoicePlan, signal: AbortSignal): Promise<Shot> {
  const failed = (fault: string): Shot => ({ ...shot, dubbing: undefined, voiceTake: { plan, fault } })
  signal.throwIfAborted()
  const bytes = await shot.video?.arrayBuffer()
  if (!bytes || !hasAudioTrack(new Uint8Array(bytes))) return failed('原生底片缺少音轨')
  try {
    const ctx = new OfflineAudioContext(1, 1, 32000)
    const sound = await ctx.decodeAudioData(bytes)
    signal.throwIfAborted()
    if (sound.duration + 0.085 < shot.seconds) return failed('原生声轨短于画面')
    const length = Math.min(sound.length, Math.round(sound.sampleRate * shot.seconds))
    const mono = new Float32Array(length)
    for (let ch = 0; ch < sound.numberOfChannels; ch++) {
      const samples = sound.getChannelData(ch)
      for (let i = 0; i < length; i++) mono[i] += samples[i] / sound.numberOfChannels
    }
    if (!mono.some((v) => Math.abs(v) > 0.0001)) return failed('原生对白轨静音')
    const audio = monoPcmWav({
      sampleRate: sound.sampleRate,
      length,
      numberOfChannels: 1,
      getChannelData: () => mono,
    })
    const dubbing = await measureVoice(
      shot,
      stampVoice(shot, {
        native: true,
        voice: 'H3 原生',
        text: plan.words,
        narration: false,
        audio,
      }),
      signal,
    )
    // Levels include breaths and room tone. Do not identify speakers, approve
    // a transcript or start a reshoot from a loudness threshold.
    const phrases = dubbing.timeline?.[0]?.phrases
    const warning = !phrases?.length
      ? '未测到明确发声段，需实听'
      : phrases[phrases.length - 1].end > shot.seconds - 0.125
        ? '尾部仍有声音，复听是否截字'
        : '请复听台词、额外人声、音色和收口'
    return { ...shot, dubbing, voiceTake: { plan, warning } }
  } catch {
    signal.throwIfAborted()
    return failed('原生音轨无法解码，请检测本机音频支持')
  }
}

export function fallbackReason(s: Shot) {
  if (!s.renderRun?.h3Native || s.renderRun.attempt !== 0) return
  return (
    s.voiceTake?.fault ||
    (s.timing?.state === 'rejected'
      ? s.timing.detail || '口型时序不符'
      : s.quality?.review?.verdict === 'reject' && s.quality.review.issueKind === 'lip'
        ? '说话人口型不符'
        : undefined)
  )
}
