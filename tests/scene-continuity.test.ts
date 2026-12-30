import assert from 'node:assert/strict'
import test from 'node:test'
import { stageView } from '../src/automationPlan.ts'
import { planFrame } from '../src/autoFrame.ts'
import { auditStoryboard } from '../src/directorReview.ts'
import { frameRecomposition } from '../src/firstFrameReview.ts'
import { emptyEpisode, makeProject, presets } from '../src/project.ts'
import { plannedView, scenePlan, sceneVisits, sharedScene, viewGuidance } from '../src/sceneContinuity.ts'
import { directVideo } from '../src/videoDirector.ts'
import { assetsForShot, buildPrompt, imagePrompt } from '../src/skills.ts'
import { drawStoryFrame } from '../src/storyFrames.ts'
import type { Asset, Shot } from '../src/types.ts'

const image = (s: string) => 'data:image/png;base64,' + btoa(s)
const signal = new AbortController().signal

test('侧拍转主观只约束主观段，邻镜仅继承提示中明确保留的机位', () => {
  const { first } = fixture()
  const camera = '窗外侧面中景转芽衣隔着玻璃往里看的主观镜头'
  const shot = { ...first, camera, videoPrompt: '竖屏。' + camera + '。不要外传的其它细节' }
  assert.match(viewGuidance(shot)!, /仅在主观段.*保留切换前的出镜/)
  assert.equal(plannedView(shot)?.camera, camera)
  assert.doesNotMatch(JSON.stringify(plannedView(shot)), /不要外传/)
  assert.equal(plannedView({ ...shot, videoPrompt: '取消' + camera + '。改为屋内广角' })?.camera, undefined)
})

function fixture() {
  const shot = (id: string, scene: string): Shot => ({
    id,
    scene,
    characters: ['芽衣', '白兔'],
    camera: '中景',
    seconds: 4,
    description: '白兔从侧幕走向主桌',
    dialogue: '',
  })
  const first = { ...shot('a', '餐厅'), expectation: '白兔停在窗边，银盖已撤下。' }
  const back = shot('b', '餐厅 · 窗边')
  const episode = {
    ...emptyEpisode(),
    shots: [first, ...Array.from({ length: 7 }, (_, i) => shot(String(i), '林间小路')), back],
  }
  const p = makeProject({
    title: '练习',
    prompt: '',
    audience: '',
    references: [],
    ratio: '9:16',
    style: presets[0],
    agents: { writer: 'demo', analyst: 'demo', director: 'demo' },
    episodes: [episode],
  })
  const room: Asset = {
    id: 'room',
    kind: 'scene',
    name: '餐厅',
    variant: '',
    episodes: [],
    description: '窗下主桌，壁炉紧靠舞台左侧，出菜窗在右。',
    image: image('room'),
  }
  p.assets = [
    room,
    ...first.characters.map((name, i) => ({
      ...room,
      id: 'c' + i,
      name,
      kind: 'character' as const,
      description: name,
      image: image('face' + i),
    })),
  ]
  p.mediaAgents = { image: { provider: 'custom' }, video: { provider: 'comfyui' } }
  return { p, episode, first, back, room }
}

test('同一地点先定全景。跨八镜审查批次回场仍能定位上次同场镜尾，文字计划没有图片', async (t) => {
  const { p, episode, first, back, room } = fixture()
  assert.match(buildPrompt(p, 'analyze', 0, ''), /统一名称/)
  assert.match(imagePrompt(p, room), /完整场景全景图/)
  assert.match(buildPrompt(p, 'shots', 0, ''), /回场承接/)
  const plan = stageView(p, back, 9).scenePlan
  assert.deepEqual(plan, {
    first: 1,
    previous: 1,
    layout: room.description,
    reference: 'available',
    previousEnd: first.expectation,
  })
  assert.equal(sceneVisits(p, episode)[0].plan?.previous, undefined)
  p.agents.director = 'codex'
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { prompt, refs } = JSON.parse(String(init.body))
    assert.deepEqual(refs, [])
    assert.doesNotMatch(prompt, /data:image/)
    const shots = JSON.parse(prompt.split('\n').at(-1)).shots
    if (++calls === 2) {
      assert.deepEqual(shots[0].scenePlan, plan)
      assert.equal(shots[0].previousView.scene, '林间小路')
      assert.equal(shots[0].previousView.camera, episode.shots[7].camera)
    }
    return Response.json({ value: JSON.stringify({ reviews: [] }) })
  })
  await auditStoryboard(p, episode, signal)
  assert.equal(calls, 2)
})

test('跨批次连续动作双向传递镜头计划，首尾不越界，邻镜的对白、返工指令和图片不随计划传递', async (t) => {
  const { p, episode } = fixture()
  const a = episode.shots[7],
    b = episode.shots[8]
  Object.assign(a, {
    scene: '候诊区',
    camera: '平视向右',
    expectation: '医生越过前景，奔向窗边',
    dialogue: '只在第一组出现',
  })
  Object.assign(b, {
    scene: '候诊区',
    camera: '靠窗反打',
    expectation: '医生第一次接住下滑的人',
    dialogue: '只在第二组出现',
    videoPrompt: '仅本镜的自定返工要求',
    firstFrame: image('private'),
  })
  p.agents.director = 'codex'
  const batches: { number: number; previousView?: unknown; nextView?: unknown }[][] = []
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    const { prompt, refs } = JSON.parse(String(init.body))
    assert.deepEqual(refs, [])
    assert.doesNotMatch(prompt, /仅本镜的自定返工要求|data:image/)
    assert.doesNotMatch(prompt, batches.length ? /只在第一组出现/ : /只在第二组出现/)
    batches.push(JSON.parse(prompt.split('\n').at(-1)).shots)
    return Response.json({ value: JSON.stringify({ reviews: [] }) })
  })
  await auditStoryboard(p, episode, signal)
  assert.deepEqual(
    batches.map((x) => x.map((s) => s.number)),
    [[1, 2, 3, 4, 5, 6, 7, 8], [9]],
  )
  assert.deepEqual(batches[0][7].nextView, { scene: '候诊区', expectation: b.expectation })
  assert.deepEqual(batches[1][0].previousView, {
    scene: '候诊区',
    camera: a.camera,
    expectation: a.expectation,
  })
  assert.equal(batches[1][0].nextView, undefined)
  assert.ok(batches[0].slice(0, -1).every((s) => !s.nextView))
  assert.equal(batches[0][0].previousView, undefined)
})

test('隔窗视线匹配区分移焦和移机，保留逆向调度与自定义返修', async (t) => {
  const { p, episode, first, back } = fixture()
  first.camera = '室外侧拍'
  first.expectation = '她在窗外弯腰看向桌椅'
  first.dialogue = '禁止发送前镜对白'
  back.camera = '主观视角，隔窗移焦'
  back.description = '玻璃反光渐虚，焦点落到空桌上'
  back.characters = []
  episode.shots = [first, back]
  assert.match(buildPrompt(p, 'shots', 0, ''), /主体本色/)
  const plan = planFrame(p, back, '', [])
  assert.match(plan.prompt, /实际眼高/)
  assert.match(plan.prompt, /环境基调和主体本色/)
  assert.match((await directVideo(p, back, [], '', signal)).motion, /保持镜头在起始侧/)
  assert.ok(!viewGuidance(back, '改为过肩反打'))
  assert.ok(!viewGuidance(back, '换到室内固定机位'))
  assert.match(viewGuidance(back, '不要反打，镜头不穿过玻璃')!, /实际眼高.*保持镜头在起始侧/)
  assert.match(viewGuidance({ ...back, camera: '隔窗移焦' }, '改为主观镜头')!, /实际眼高.*移焦/)
  assert.ok(!viewGuidance({ ...back, videoPrompt: '室内广角拍空桌' }))
  p.agents.director = 'codex'
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { prompt, refs } = JSON.parse(String(init.body))
    assert.deepEqual(refs, [])
    assert.doesNotMatch(prompt, /禁止发送前镜对白|data:image/)
    const data = JSON.parse(prompt.split('\n').at(-1))
    assert.equal(data.adjacent.previousView.camera, first.camera)
    assert.match(data.sightline, /移焦只改变清晰平面/)
    return Response.json({ value: '{"frame":"Window.","motion":"Focus on the table."}' })
  })
  await directVideo(p, back, [], '', signal)
})

test('双人首帧、关键帧和受力返工保留全景，禁用参考图时只传文字', async (t) => {
  const { p, back, room } = fixture()
  const plan = planFrame(p, back, '', assetsForShot(p, back))
  assert.deepEqual(
    plan.picked.map((a) => a.id),
    ['c0', 'room'],
  )
  const retry = frameRecomposition(
    plan,
    {
      verdict: 'reject',
      provider: 'codex',
      issues: ['接触点悬空'],
      attempts: 1,
      summary: '检查手部',
      suggestion: 'Restage the hand.',
      faces: 1,
      frameId: 'f',
    },
    back,
  )
  assert.deepEqual(retry.picked, plan.picked)
  const inputs: string[][] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/image')
    const { prompt, refs } = JSON.parse(String(init.body))
    assert.ok(prompt.includes(room.description))
    inputs.push(refs.map((r: { data: string }) => r.data))
    return Response.json({ value: image('result') })
  })
  const shot = { ...back, firstFrame: image('first') }
  await drawStoryFrame(p, 0, shot, 'first', signal, true)
  await drawStoryFrame(p, 0, shot, 'key', signal, true)
  await drawStoryFrame(p, 0, shot, 'key', signal, false)
  assert.deepEqual(inputs, [[image('face0'), room.image], [shot.firstFrame, room.image], []])
})

test('切回新一集共享布局但不继承上一集走位，过期或缺失全景不用作图像证据', () => {
  const { p, first, back, room } = fixture()
  p.episodes = [
    { ...emptyEpisode(), shots: [first] },
    { ...emptyEpisode(), shots: [back] },
  ]
  assert.equal(sharedScene(p, first), true)
  assert.equal(scenePlan(p, back)?.previousEnd, undefined)
  p.assets = [{ ...room, imageOutdated: true }, ...p.assets.slice(1)]
  assert.equal(scenePlan(p, back)?.reference, 'outdated')
  assert.ok(!planFrame(p, back, '', assetsForShot(p, back)).picked.some((a) => a.kind === 'scene'))
  p.assets = [{ ...room, image: undefined }, ...p.assets.slice(1)]
  assert.equal(scenePlan(p, back)?.reference, 'missing')
  p.episodes = [p.episodes[0]]
  assert.equal(sharedScene(p, first), false)
})
