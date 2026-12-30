import { takeSource } from './takeSource.ts'
import { exportTake } from './cutSelection.ts'
import { plannedCamera, sceneVisits } from './sceneContinuity.ts'
import { exportProfile } from './sound.ts'
import { clipDuration } from './subtitles.ts'
import type { Project } from './types.ts'

const ms = (seconds: number) => Math.round(seconds * 1000)

// Describe the whole-episode export snapshot, even for a single-time lookup.
// Quantize cumulative boundaries, not individual clip lengths: many short
// shots at 24 fps would otherwise introduce artificial drift.
export function inspectTimeline(
  p: Project,
  episode: number,
  shot?: number,
  atMs?: number,
  referenceMs?: number,
) {
  const ep = p.episodes[episode - 1]
  const shots = ep.shots.map(exportTake)
  const visits = sceneVisits(p, ep)
  const next = new Map<number, number>()
  visits.forEach(({ plan }, i) => {
    if (plan?.previous) next.set(plan.previous, i + 1)
  })
  const { fps } = exportProfile(shots)
  let end = 0
  const cuts = shots.map((s, i) => {
    const start = end
    end += clipDuration(s)
    return {
      shot: i + 1,
      startMs: ms(start),
      endMs: ms(end),
      startFrame: Math.round(start * fps),
      endFrame: Math.round(end * fps),
      durationSource: s.processed?.seconds ? 'processed' : s.quality?.duration ? 'measured' : 'planned',
    }
  })
  const durationMs = ms(end)
  function locate(time: number) {
    if (!Number.isSafeInteger(time) || time < 0 || time >= durationMs)
      throw Error('请在本集范围内指定整数毫秒。')
    return cuts.find((c) => c.endMs > time)!.shot
  }
  if (atMs !== undefined && shot !== undefined) throw Error('atMs 与 shot 不能同时指定。')
  const focus = atMs === undefined ? shot : locate(atMs)
  if (referenceMs !== undefined && !focus) throw Error('指定参考时刻时请先指定目标时刻或镜号。')
  const reference = referenceMs === undefined ? undefined : locate(referenceMs)
  const audio = p.audioPlan
  // Only timestamps and line numbers. No soundtrack, lyrics, or media refs.
  const lyrics = audio?.timedLyrics?.map((line, i) => ({ line: i + 1, atMs: ms(line.start) }))
  const hits = audio?.hits.map((h) => ({ kind: h.kind, atMs: ms(h.time) }))
  return {
    projectId: p.id,
    episode,
    updated: p.updated,
    focus,
    offsetMs: atMs === undefined || !focus ? undefined : atMs - cuts[focus - 1].startMs,
    reference:
      reference && referenceMs !== undefined
        ? {
            shot: reference,
            atMs: referenceMs,
            offsetMs: referenceMs - cuts[reference - 1].startMs,
          }
        : undefined,
    shotCount: shots.length,
    durationMs,
    plannedMs: ms(ep.shots.reduce((total, s) => total + s.seconds, 0)),
    plannedOnly: cuts.filter((c) => c.durationSource === 'planned').map((c) => c.shot),
    exportFps: fps,
    subtitles: !!ep.subtitles?.enabled,
    hasMusicTrack: !!ep.music?.audio,
    audioPlan: audio && {
      durationMs: ms(audio.duration),
      cutMinusAudioMs: durationMs - ms(audio.duration),
      lyrics: lyrics?.length ? 'timed' : audio.lyrics ? 'plain' : 'none',
    },
    basis:
      '整集导出选片的工程时间，毫秒和帧号从零起，区间不含末端。帧号按导出帧率估算。歌词起点与节拍来自计划，未听校。' +
      (ep.shots.some((s) => s.sourceShots)
        ? '操作请用工程镜号 shot。sourceShots 仅列出导入时的来源镜号，合并镜内的具体切点未知。'
        : ''),
    items: cuts
      .filter((c) => !focus || Math.abs(c.shot - focus) <= 1 || c.shot === reference)
      .map((c) => {
        const i = c.shot - 1
        const s = shots[i]
        const plan = visits[i].plan
        const inside = (a: { atMs: number }) => a.atMs >= c.startMs && a.atMs < c.endMs
        return {
          ...c,
          sourceShots: ep.shots[i].sourceShots?.slice(),
          plannedSeconds: ep.shots[i].seconds,
          lastApproved: s !== ep.shots[i],
          videoOutdated: !!s.videoOutdated,
          scene: s.scene,
          camera: plannedCamera(s),
          characters: s.characters,
          visualPlan: focus ? (s.videoPrompt?.trim() || s.description).slice(0, 600) : undefined,
          previousInScene: plan?.previous,
          nextInScene: next.get(c.shot),
          reference: plan?.reference,
          beatCue: s.beatCue,
          transition: s.transition,
          expectation: s.expectation,
          takeSource: focus ? takeSource(s) : undefined,
          measuredSize: s.quality && [s.quality.width, s.quality.height],
          processedSize: s.processed && [s.processed.width, s.processed.height],
          lyricStarts: lyrics?.filter(inside),
          hits: hits?.filter(inside),
        }
      }),
  }
}
