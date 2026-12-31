import type { ArchiveProject } from './store.ts'
import type { Project, Shot } from './types.ts'
import { readCutForArchive } from './cutImport.ts'
import { check } from './archiveValidation.ts'
import { inspectFinalCut, type FinalCutInfo } from './finalCutInfo.ts'
import { legacyCutFields, takeFrames, takeSource } from './takeSource.ts'
import { h3Model, wan14Model } from './media.ts'
import { exportTake } from './cutSelection.ts'
import { playable } from './sound.ts'
import { assetsForShot } from './shotAssets.ts'
import { voiceKey } from './characterVoice.ts'
import { activeAmbience } from './shotAmbience.ts'

const invalid = '定稿归档校验失败，请检查成片工程。'
export async function archiveCutSnapshot(
  file: Blob,
  info: FinalCutInfo,
  agents: Project['agents'],
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const actual = await inspectFinalCut(file, info.sourceId)
  check(
    actual.digest === info.digest && actual.fileBytes === info.fileBytes,
    '成片工程已变化，请重新选择后再归档。',
  )
  const p = await readCutForArchive(file, { agents }, signal)
  check(
    p.sourceProjectId === info.sourceId &&
      p.episodes.length === 1 &&
      p.episodes[0].shots.length === actual.shots &&
      p.assets.length === actual.assets,
    invalid,
  )
  check(
    p.episodes[0].shots.every(
      (s) => s.firstFrame instanceof Blob && s.video?.size && s.processed?.video.size,
    ),
    invalid,
  )
  return p
}

// Follow the editor's export selection (including the last approved take). Retain
// the selected edit's source and processed video, never its alternative takes.
export function currentCutSnapshot(p: ArchiveProject): ArchiveProject {
  const { workflowLedger: _, ...project } = p as ArchiveProject & { workflowLedger?: unknown }
  const used = new Set<string>()
  const cast = new Set<string>()
  const episodes = project.episodes.map((e, index) => ({
    ...e,
    // Review notes may refer to rejected versions or unrelated local masters.
    // They belong to a complete project backup, not to the selected cut.
    reviewBook: undefined,
    shots: e.shots.map((s, i) => {
      // Stored images can be Blobs. Take selection reads video fields and leaves images untouched.
      const picked = exportTake(s as Shot)
      check(
        s.takeState !== 'rejected' || s.lastApproved?.video?.size,
        '《' + e.title + '》第 ' + (i + 1) + ' 镜没有通过审核的版本。',
      )
      for (const asset of assetsForShot(project, picked, index)) used.add(asset.id)
      for (const name of picked.characters) cast.add(voiceKey(name))
      for (const line of picked.dubbing?.performance?.lines ?? []) cast.add(voiceKey(line.name))
      check(playable(picked)?.size, '《' + e.title + '》第 ' + (i + 1) + ' 镜没有可用视频，请先完成剪辑。')
      const {
        lastApproved,
        alternative,
        nativeTrial,
        takeHistory,
        takeState,
        renderRun,
        pendingRun,
        videoReceipt,
        sourceTake,
        quality,
        audit,
        draftDirection,
        frameReview,
        ...shot
      } = picked
      const capture = takeSource(picked)
      const frames = takeFrames(picked)
      const end = capture?.end ? frames?.end : undefined
      const selectedEarlier = picked.video !== s.video
      return {
        ...shot,
        ...(project.cutId ? legacyCutFields(picked) : {}),
        capture,
        ...(selectedEarlier
          ? { h3EndFrame: s.lastApproved?.h3EndFrame, wanEndFrame: s.lastApproved?.wanEndFrame }
          : {}),
        // New records keep the transmitted images even after the editor's
        // next-render controls change. Older cuts keep their existing fields.
        ...(frames
          ? {
              takeFrames: { first: frames.first, end },
              firstFrame: frames.first ?? shot.firstFrame,
              h3EndFrame: capture?.model === h3Model.id ? end : undefined,
              wanEndFrame: capture?.model === wan14Model.id ? end : undefined,
            }
          : {}),
      }
    }),
  }))
  check(
    episodes.some((e) => e.shots.length),
    '请先选择带有视频分镜的定稿工程。',
  )
  for (const episode of episodes) {
    for (const [i, shot] of episode.shots.entries()) {
      if (shot.ambience && !activeAmbience(episode as Project['episodes'][number], i)) delete shot.ambience
    }
  }
  // An imported cut comes with its own curated inventory. In a working project,
  // match the same scene, costume and prop variants used for the final shots.
  const assets = project.cutId ? project.assets : project.assets.filter((a) => used.has(a.id))
  const { scriptReview, references, versions, messages, memory, characterVoices, ...keep } = project
  const voices = Object.fromEntries(
    Object.entries(characterVoices ?? {}).filter(([name]) => cast.has(voiceKey(name))),
  )
  return {
    ...keep,
    episodes,
    assets,
    characterVoices: voices,
    versions: [],
    messages: [],
    memory: '',
    memoryEnabled: false,
    references: [],
  }
}
