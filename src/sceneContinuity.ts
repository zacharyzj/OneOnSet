import { assetsForShot } from './shotAssets.ts'
import type { Asset, Episode, Project, Shot } from './types.ts'

type Visit = { asset?: Asset; shared: boolean; first: number; previous?: number; previousEnd?: string }

// Optical focus can move through a surface while the physical camera stays put.
// Keep explicit reverse angles, changes of side and custom reshoots authoritative.
export function viewGuidance(shot: Shot, instruction = '') {
  const visual = shot.videoPrompt?.trim() || [shot.camera, shot.description].join(' ')
  const alternate = /取消主观|不要主观|改为客观|反打|过肩|穿过玻璃|穿窗而入|穿过窗户|进入室内|跨过门槛|(?:改为|切到|换到|转为)室内/
  const positive = (s: string) =>
    s.replace(/(?:不要|禁止|不得|避免|不|勿)(?:让镜头|再)?(?:反打|过肩|穿过玻璃|穿窗而入|穿过窗户|进入室内|切到室内|跨过门槛)/g, '')
  const request = positive(instruction)
  if (alternate.test(request)) return
  const source = positive(visual)
  const s = alternate.test(source) ? request : request + ' ' + source
  const pov = /主观(?:镜头|机位|视角|视点)|第一人称(?:视角|镜头|机位)|第一视角|视线匹配|眼中所见|\bPOV\b/i.test(s)
  const glass = /隔(?:着)?(?:玻璃|窗)|透过(?:玻璃|窗)|窗[内外].{0,10}(?:看|望|移焦)|窗边.{0,8}移焦/.test(s)
  if (!pov && !glass) return
  return [
    pov && '仅在主观段从观察者所在一侧、实际眼高沿视线取景，观察者本人不入镜。若先拍观察者再切主观，保留切换前的出镜和视线动作',
    glass && '隔窗时保持镜头在起始侧，移焦只改变清晰平面，近处窗沿或反光与远处目标保持正确遮挡关系',
  ].filter(Boolean).join('。')
}

export const lightGuidance =
  '延续当前时段的环境基调和主体本色，局部灯火只染亮近处。按剧情改变光线，避免随景别或运镜自行变色。'

// An imported cut can repeat its camera direction verbatim in the video
// prompt. Only carry that stage direction, never another shot's prompt.
export function plannedCamera(s: Shot) {
  const prompt = s.videoPrompt?.trim()
  if (!prompt) return s.camera
  const camera = s.camera.trim()
  if (camera && prompt.split(/[。\n]/).some((line) => line.trim() === camera)) return camera
}

export function plannedView(s: Shot | undefined) {
  if (!s) return
  return { scene: s.scene, camera: plannedCamera(s), expectation: s.expectation }
}

// The location is shared across episodes. Carry blocking forward only within
// the episode, since another episode may begin at a different point in time.
function indexVisits(p: Project, draft?: Episode) {
  const visits = new Map<string, Visit>()
  const locations = new Map<string, Visit>()
  for (const [i, episode] of (draft ? [draft] : p.episodes).entries()) {
    const previous = new Map<string, { first: number; pos: number }>()
    for (const [pos, shot] of episode.shots.entries()) {
      const asset = assetsForShot(p, shot, draft ? -1 : i).find((a) => a.kind === 'scene')
      const name = asset?.name.trim() || shot.scene.trim()
      if (!name) continue
      const prior = previous.get(name)
      const first = locations.get(name)
      const before = prior && episode.shots[prior.pos]
      const visit = {
        asset,
        shared: !!first,
        first: prior?.first ?? pos,
        previous: prior?.pos,
        previousEnd: before?.expectation?.trim().slice(0, 400),
      }
      if (first) first.shared = true
      else locations.set(name, visit)
      visits.set(shot.id, visit)
      previous.set(name, { first: visit.first, pos })
    }
  }
  return visits
}

// Preview and batching ask about every shot. Keep the index local to each
// immutable project snapshot, rebuilding it when the asset selection changes.
const cache = new WeakMap<Project['episodes'], { assets: Project['assets']; visits: Map<string, Visit> }>()
function projectVisits(p: Project) {
  let entry = cache.get(p.episodes)
  if (!entry || entry.assets !== p.assets) {
    entry = { assets: p.assets, visits: indexVisits(p) }
    cache.set(p.episodes, entry)
  }
  return entry.visits
}

export function sharedScene(p: Project, shot: Shot) {
  return !!p.episodes?.length && !!projectVisits(p).get(shot.id)?.shared
}

// Serialize only the selected layout and shot numbers. Never include the
// reference itself, a different episode's script or another shot's media.
function describe(visit?: Visit) {
  if (!visit?.shared) return
  const { asset, first, previous, previousEnd } = visit
  return {
    first: first + 1,
    layout: asset?.description.trim().slice(0, 480),
    reference: !asset?.image ? 'missing' : asset.imageOutdated ? 'outdated' : 'available',
    previous: previous === undefined ? undefined : previous + 1,
    previousEnd,
  }
}

export function scenePlan(p: Project, shot: Shot) {
  return p.episodes?.length ? describe(projectVisits(p).get(shot.id)) : undefined
}

export function sceneVisits(p: Project, episode: Episode) {
  const visits = p.episodes.includes(episode) ? projectVisits(p) : indexVisits(p, episode)
  return episode.shots.map((s) => {
    const visit = visits.get(s.id)
    return { asset: visit?.asset, plan: describe(visit) }
  })
}
