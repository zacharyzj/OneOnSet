import test from 'node:test'
import assert from 'node:assert/strict'
import { readCut } from '../src/cutImport.ts'
import { inspectFinalCut } from '../src/finalCutInfo.ts'
import { archiveCutSnapshot, currentCutSnapshot } from '../src/finalCutArchive.ts'
import { archiveMediaSize, sha256 } from '../src/archiveFormat.ts'
import { inspectTimeline } from '../src/automationTimeline.ts'
import { activeAmbience } from '../src/shotAmbience.ts'
import { startAt, playable } from '../src/sound.ts'
import { episodeSrt, subtitleCues } from '../src/subtitles.ts'
import { characterVoice } from '../src/characterVoice.ts'

const defaults = { agents: { writer: 'codex', analyst: 'demo', director: 'demo' } } as const
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0)
const mp4 = '0000ftypisom'
const wav = 'RIFF1234WAVE'
function cut(
  patch: Record<string, unknown> = {},
  meta: Record<string, unknown> = {},
  second: Record<string, unknown> = {},
) {
  const shot = {
    id: 'existing',
    scene: '雪道',
    characters: ['小鹿'],
    camera: '侧拍',
    seconds: 5,
    description: '小鹿在雪地上疾驰',
    dialogue: '小鹿：Run!',
    frame: 12,
    raw: 12,
    cut: 12,
    fx: 12,
    duration: 1.625,
    prompt: 'A reindeer gallops.',
    voice: 'Ryan',
    speaker: '小鹿',
    line: 'Run!',
    speech: 12,
    cues: [{ start: 0.25, end: 1.25, text: 'Run!\n跑！' }],
    firstFrame: 'https://example.com/file',
    ...patch,
  }
  const data = new TextEncoder().encode(
    JSON.stringify({
      id: 'existing',
      title: '奔跑',
      ratio: '9:16',
      style: '卡通雪地',
      episode: '冬天',
      body: '故事',
      outline: '测试',
      audience: '',
      assets: [],
      shots: [shot, { ...shot, ...second }],
      width: 960,
      height: 1708,
      fps: 32,
      music: 12,
      musicPrompt: 'Bells',
      agents: { writer: 'gemini' },
      ...meta,
      mediaAgents: { video: { provider: 'customVideo' } },
    }),
  )
  const size = new ArrayBuffer(4)
  new DataView(size).setUint32(0, data.length, true)
  return new Blob(['MUXUCUT1', size, data, png, mp4, mp4, wav, wav, png, mp4, mp4, wav, wav, wav])
}
test('导入独立剪辑，另建项目与镜头并保留原片、首帧、可编辑轨道和剪辑时间', async () => {
  const result = await readCut(cut(), defaults)
  assert.notEqual(result.id, 'existing')
  assert.notEqual(result.id, (await readCut(cut(), defaults)).id)
  assert.equal(result.agents.writer, 'codex')
  assert.equal(result.mediaAgents?.video.provider, 'comfyui')
  const ep = result.episodes[0]
  const [a, b] = ep.shots
  assert.notEqual(a.id, b.id)
  assert.notEqual(a.id, 'existing')
  assert.match(a.firstFrame!, /^data:image\/png;base64,/)
  assert.equal(a.video?.type, 'video/mp4')
  assert.equal(playable(a), a.processed?.video)
  assert.equal(a.seconds, 5)
  assert.equal(startAt(ep.shots, 1), 1.625)
  assert.equal(a.dubbing?.audio.type, 'audio/wav')
  assert.deepEqual(characterVoice(result, '小鹿'), { kind: 'preset', voice: 'Ryan' })
  assert.equal(ep.music?.audio.type, 'audio/wav')
  assert.equal(activeAmbience(ep, 1)?.audio.type, 'audio/wav')
  assert.equal(subtitleCues(a, ep.subtitles)[0].text, 'Run!\n跑！')
  assert.match(episodeSrt(ep), /00:00:01,875 --> 00:00:02,875/)
  a.processed = undefined
  assert.equal(startAt(ep.shots, 1), 5)
  assert.equal(activeAmbience(ep, 1), undefined)
})
test('无字幕剪辑导入后保持关闭，保留可编辑字幕，旧工程沿用开启默认值', async () => {
  const settings = { enabled: false, shots: { injected: { text: '外部镜号' } } }
  const [ep] = (await readCut(cut({}, { subtitles: settings }), defaults)).episodes
  assert.equal(ep.subtitles?.enabled, false)
  assert.equal(ep.subtitles?.shots.injected, undefined)
  assert.equal(ep.subtitles?.shots[ep.shots[0].id].text, 'Run!\n跑！')
  assert.equal((await readCut(cut(), defaults)).episodes[0].subtitles?.enabled, true)
})
test('时间查询保留合并镜的全部来源，切点和操作仍按工程镜号', async () => {
  const group = [35, 36, 37, 38, 39]
  const p = await readCut(cut({ sourceShots: group }, {}, { sourceShots: [40] }), defaults)
  const first = inspectTimeline(p, 1, undefined, 1624)
  assert.equal(first.focus, 1)
  assert.equal(first.shotCount, 2)
  assert.deepEqual(first.items[0].sourceShots, group)
  assert.match(first.basis, /工程镜号 shot.*具体切点未知/)
  first.items[0].sourceShots!.pop()
  const second = inspectTimeline(p, 1, undefined, 1625, 0)
  assert.equal(second.focus, 2)
  assert.equal(second.reference?.shot, 1)
  assert.deepEqual(
    second.items.map((item) => item.sourceShots),
    [group, [40]],
  )
})
test('缺省或畸形的来源镜号不影响导入，也不推测或拼接残缺的来源列表', async () => {
  for (const sourceShots of [
    undefined,
    null,
    [],
    '1',
    [0],
    [-1],
    [1.5],
    [2 ** 53],
    [1, '2'],
    Array(241).fill(1),
  ]) {
    const p = await readCut(cut({ sourceShots }), defaults)
    assert.equal(p.episodes[0].shots[0].sourceShots, undefined)
    const timeline = inspectTimeline(p, 1)
    assert.doesNotMatch(JSON.stringify(timeline), /sourceShots/)
  }
})
test('拒绝截断、非法索引、非媒体、伪造时长与越界字幕', async () => {
  const good = cut()
  const header = new Uint8Array(12)
  header.set(new TextEncoder().encode('MUXUCUT1'))
  header[11] = 1
  for (const broken of [
    new Blob([header]),
    good.slice(0, -1),
    new Blob([good, 'junk']),
    cut({ frame: -5 }),
    cut({ raw: 20 }),
    cut({ duration: 24 }),
    cut({ cues: [{ start: 0, end: 2, text: '字幕' }] }),
    cut({ voice: '__proto__' }),
  ]) {
    await assert.rejects(() => readCut(broken, defaults))
  }
})

test('独立工程只把来源标识用于关联，并拒绝声明完整却漏图的工程', async () => {
  const sourceId = crypto.randomUUID(),
    cutId = crypto.randomUUID()
  const p = await readCut(cut({}, { sourceId, cutId }), defaults)
  assert.equal(p.sourceProjectId, sourceId)
  assert.equal(p.cutId, cutId)
  assert.notEqual(p.id, sourceId)
  assert.notEqual(p.id, cutId)
  await assert.rejects(
    () => readCut(cut({}, { completeAssets: true, assets: [{ name: '小鹿' }] }), defaults),
    /资产图片不完整/,
  )
})

test('定稿只从匹配的工程取媒体，素材预览与写入体积一致，不带入原项目内容', async () => {
  const sourceId = crypto.randomUUID()
  const file = cut(
    { rawHash: await sha256(new Blob([mp4])), sourceShots: [2, 3] },
    { sourceId, title: '奔跑 V7.5', subtitles: { enabled: false } },
  )
  const info = await inspectFinalCut(file, sourceId)
  assert.equal(info.shots, 2)
  assert.equal(info.assets, 0)
  assert.equal(info.seconds, 3.25)
  assert.equal(info.inventory.music, 12)
  assert.deepEqual(info.inventory.clips[0], {
    name: '雪道',
    sources: '2、3',
    seconds: 1.625,
    raw: 12,
    cut: 12,
    frame: 12,
    sound: 24,
  })
  assert.deepEqual([info.images, info.videos, info.audio, info.bytes], [24, 48, 60, 132])
  const s = new AbortController().signal
  const snap = await archiveCutSnapshot(file, info, defaults.agents, s)
  assert.equal(archiveMediaSize(snap), info.bytes)
  assert.equal(snap.sourceProjectId, sourceId)
  assert.equal(snap.title, '奔跑 V7.5 · 成片')
  assert.deepEqual(snap.messages, [])
  assert.deepEqual(snap.versions, [])
  const ep = snap.episodes[0]
  assert.equal(ep.subtitles?.enabled, false)
  assert.equal(ep.music?.audio.size, 12)
  assert.equal(ep.shots.length, 2)
  assert.deepEqual(ep.shots[0].sourceShots, [2, 3])
  assert.ok(ep.shots[0].firstFrame instanceof Blob)
  assert.equal(await ep.shots[0].processed?.video.text(), mp4)
  assert.equal(await ep.shots[0].video?.text(), mp4)
  assert.equal(await ep.shots[0].ambience?.audio.text(), wav)
})

test('定稿中止或来源、长度、内容哈希变化均在写入前拦截', async () => {
  const sourceId = crypto.randomUUID()
  const file = cut({}, { sourceId })
  const s = AbortSignal.timeout(60000)
  const info = await inspectFinalCut(file, sourceId)
  await assert.rejects(inspectFinalCut(file, crypto.randomUUID()), /不属于/)
  await assert.rejects(inspectFinalCut(file.slice(0, -1), sourceId), /完整/)
  await assert.rejects(inspectFinalCut(new Blob([file, 'x']), sourceId), /完整/)
  await assert.rejects(archiveCutSnapshot(file, info, defaults.agents, AbortSignal.abort()), {
    name: 'AbortError',
  })
  await assert.rejects(
    archiveCutSnapshot(cut({}, { sourceId, title: '不同' }), info, defaults.agents, s),
    /变化/,
  )
  for (const broken of [
    cut({ rawHash: '0'.repeat(64) }, { sourceId }),
    cut({}, { sourceId, musicHash: 'abc' }),
  ]) {
    const preview = await inspectFinalCut(broken, sourceId)
    await assert.rejects(archiveCutSnapshot(broken, preview, defaults.agents, s), /原始清单/)
  }
})

test('工作区剪辑遵循导出选片，只保留在用资产和配音，不改原记录', async () => {
  const sourceId = crypto.randomUUID()
  const file = cut({}, { sourceId })
  const p = await archiveCutSnapshot(
    file,
    await inspectFinalCut(file, sourceId),
    defaults.agents,
    AbortSignal.timeout(60000),
  )
  delete p.cutId
  p.memory = '稿件讨论'
  p.messages = [{ role: 'user', text: '调整镜头' }]
  p.references = [{ type: 'text', name: '原始需求', data: 'test' }]
  p.versions = [
    { title: '初稿', episodes: p.episodes.map((e) => ({ ...e, shots: [] })), time: 123, label: '旧镜' },
  ]
  const asset = {
    kind: 'character',
    variant: '',
    description: '',
    episodes: [1],
    image: new Blob([png], { type: 'image/png' }),
  } as const
  p.assets = ['小鹿', '小猫'].map((name) => ({ ...asset, episodes: [1], id: name, name }))
  p.characterVoices = {
    小鹿: { kind: 'preset', voice: 'Ryan' },
    小猫: { kind: 'reference', text: '旧稿', authorized: true, id: 'unused', audio: new Blob(['unused']) },
  }
  const a = p.episodes[0].shots[0]
  const oldVideo = a.video
  a.lastApproved = { takeState: 'approved', video: a.video, processed: a.processed }
  a.takeState = 'rejected'
  a.video = new Blob(['reject'])
  a.processed = undefined
  a.alternative = { video: new Blob(['other']) }
  a.takeHistory = [{ id: 'test', created: 42, seed: 1, state: 'rejected', model: 'demo' }]
  const out = currentCutSnapshot(p)
  const shot = out.episodes[0].shots[0]
  assert.equal(shot.video, oldVideo)
  assert.equal(shot.processed, a.lastApproved.processed)
  assert.deepEqual(
    out.assets.map((x) => x.name),
    ['小鹿'],
  )
  assert.deepEqual(Object.keys(out.characterVoices ?? {}), ['小鹿'])
  assert.deepEqual([out.versions, out.messages, out.references, out.memory], [[], [], [], ''])
  assert.ok(!shot.lastApproved && !shot.alternative && !shot.takeHistory)
  assert.ok(a.lastApproved && a.alternative && a.takeHistory && p.messages.length && p.assets.length === 2)
  delete a.lastApproved
  assert.throws(() => currentCutSnapshot(p), /审核/)
  delete a.takeState
  delete a.video
  assert.throws(() => currentCutSnapshot(p), /没有可用视频/)
})
