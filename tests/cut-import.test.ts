import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { enrichCut } from '../src/enrichCut.ts'
import { h3Model } from '../src/media.ts'
import { clipLabel } from '../src/videoPlan.ts'
import { legacyCutFields, takeSource } from '../src/takeSource.ts'
import { postSummary } from '../src/sound.ts'
import { archiveProject, restoreVersion, type ArchiveTarget } from '../src/archiveFormat.ts'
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
  a.nativeTrial = { video: new Blob(['unused native']) }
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
  assert.ok(!shot.lastApproved && !shot.alternative && !shot.takeHistory && !shot.nativeTrial)
  assert.ok(a.nativeTrial?.video)
  assert.ok(a.lastApproved && a.alternative && a.takeHistory && p.messages.length && p.assets.length === 2)
  delete a.lastApproved
  assert.throws(() => currentCutSnapshot(p), /审核/)
  delete a.takeState
  delete a.video
  assert.throws(() => currentCutSnapshot(p), /没有可用视频/)
})

test('缺记录的旧定稿不冒认模型、种子或后期，旧导入标记只影响显示', async () => {
  const p = await readCut(cut(), defaults),
    s = p.episodes[0].shots[0]
  assert.match(clipLabel(s), /未记录/)
  assert.equal(s.videoLightx2v, undefined)
  assert.doesNotMatch(postSummary(s.processed!), /减闪|插帧|超分/)
  const old = {
    ...s,
    videoLightx2v: true,
    processed: {
      ...s.processed!,
      operationsKnown: undefined,
      upscale: true,
      deflicker: true,
      interpolate: true,
    },
  }
  assert.equal(legacyCutFields(old)?.processed.operationsKnown, false)
  assert.equal(old.processed.upscale, true)
  assert.equal(legacyCutFields({ ...old, processed: { ...old.processed, backend: 'native' } }), undefined)
  await assert.rejects(readCut(cut({ frameHash: '1'.repeat(64) }), defaults), /原始清单/)
})
async function fixture() {
  const sourceId = crypto.randomUUID(),
    cutId = crypto.randomUUID()
  const file = cut({}, { sourceId, cutId, fps: 24, subtitles: { enabled: false } })
  const rawHash = await sha256(new Blob([mp4])),
    frameHash = await sha256(new Blob([png]))
  const end = new Blob([png, 'tail']),
    endHash = await sha256(end)
  const node = (class_type: string, inputs: Record<string, unknown>) => ({ class_type, inputs })
  const receipt = {
    name: 'door',
    state: 'done',
    outputHash: rawHash,
    inputs: { frame: frameHash },
    promptId: 'private-id',
    workflow: {
      '6': node('UNETLoader', { unet_name: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors' }),
      '9': node('BasicScheduler', { steps: 8 }),
      '15': node('RandomNoise', { noise_seed: 0 }),
      '91': node('CreateVideo', { fps: 24 }),
      '104': node('MiniMaxH3ImageToVideo', { first_frame: ['119', 0], last_frame: ['129', 0] }),
      '114': node('LoadImage', { image: 'frame_' + frameHash + '.png' }),
      '119': node('ImageScale', { image: ['114', 0] }),
      '121': node('LoraLoaderModelOnly', {
        lora_name: 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
      }),
      '123': node('ImageFromBatch', { batch_index: 0, length: 72 }),
      '124': node('ImageScale', { width: 720, height: 1280 }),
      '129': node('LoadImage', { image: 'last_' + endHash + '.png' }),
    },
  }
  const edl = [1, 2].map((board, i) => ({
    key: 'cut' + i,
    src: 'door',
    start: i * 39,
    first: 1,
    count: 39,
    board,
  }))
  const json = (v: unknown) => new Blob([JSON.stringify(v)])
  const files = [
    { path: 'clips/door.receipt.json', data: json(receipt) },
    { path: 'frames/renamed.png', data: end },
    { path: 'editlist.json', data: json(edl) },
    ...edl.map((info) => ({
      path: 'shots/' + info.key + '.json',
      data: json({ info, width: 960, source: rawHash, superres: 0.43, srmodel: rawHash }),
    })),
  ]
  return { file, files, sourceId, cutId, receipt, end, edl }
}
test('补录另存定稿，保留种子 0、裁切和去重尾帧，普通导入及归档回读结果一致', async () => {
  const { file, files, sourceId, cutId, end } = await fixture()
  const signal = AbortSignal.timeout(60000)
  const res = await enrichCut(file, files, signal)
  assert.deepEqual([res.shots, res.matched, res.tails, res.edits], [2, 2, 1, 2])
  const info = await inspectFinalCut(res.file, sourceId)
  assert.equal(info.tailBytes, end.size)
  const length = new DataView(await res.file.slice(8, 12).arrayBuffer()).getUint32(0, true)
  const header = await res.file.slice(12, 12 + length).text()
  assert.deepEqual(JSON.parse(header).subtitles, { enabled: false })
  assert.doesNotMatch(header, /"agents"|"mediaAgents"|"firstFrame"|example\.com|private-id|UNETLoader/)
  assert.deepEqual(JSON.parse(header).shots[0].cues, [{ start: 0.25, end: 1.25, text: 'Run!\n跑！' }])
  const p = await readCut(res.file, defaults)
  assert.notEqual(p.cutId, cutId)
  assert.equal(p.mediaAgents?.video.model, h3Model.id)
  assert.equal(p.mediaAgents?.video.resolution, '720p')
  assert.equal(p.episodes[0].shots[0].h3EndFrame?.startsWith('data:image/png'), true)
  assert.equal(p.episodes[0].shots[0].wanEndFrame, undefined)
  const a = await archiveCutSnapshot(res.file, info, defaults.agents, signal)
  assert.equal(archiveMediaSize(a), info.bytes)
  const data = new Map<string, Blob>()
  const target: ArchiveTarget = {
    cloud: false,
    label: 'test',
    list: async () => [...data.keys()],
    read: async (k) => data.get(k)!,
    write: async (k, b) => {
      data.set(k, b)
    },
  }
  const version = await archiveProject(target, currentCutSnapshot(a), [], '', signal, () => {})
  const restored = await restoreVersion(target, version.key, signal, () => {})
  for (const [i, s] of restored.episodes[0].shots.entries()) {
    const c = s.capture!
    assert.equal(c.seed, 0)
    assert.equal(c.model, h3Model.id)
    assert.equal(c.edit?.count, 39)
    assert.equal(c.edit?.first, 1)
    assert.equal(c.edit?.superres, true)
    assert.equal(c.endFrameHash, await sha256(s.h3EndFrame as Blob))
    assert.equal(s.h3EndFrame, s.takeFrames?.end)
    assert.equal(s.firstFrame, s.takeFrames?.first)
    assert.equal(takeSource(p.episodes[0].shots[i])?.seed, 0)
    assert.equal(takeSource({ ...p.episodes[0].shots[i], processed: undefined })?.edit, undefined)
  }
  assert.doesNotMatch(JSON.stringify(restored), /private-id|UNETLoader|last_[0-9a-f]{64}/)
  const corrupt = new Blob([res.file.slice(0, -1), 'x'])
  await assert.rejects(readCut(corrupt, defaults), /原始清单/)
  await assert.rejects(archiveCutSnapshot(corrupt, info, defaults.agents, signal), /原始清单/)
  await assert.rejects(inspectFinalCut(res.file.slice(0, -1), sourceId), /完整/)
})
test('命令行仅有 clips 文件夹也能补录首帧拍摄，拒绝覆盖旧包和已有输出', async () => {
  const { receipt, file } = await fixture()
  delete receipt.workflow['104'].inputs.last_frame
  const root = await mkdtemp(join(tmpdir(), 'oneonset-cut-'))
  const clips = join(root, 'clips')
  const input = join(root, '原定稿.muxucut')
  const output = join(root, '补录版.muxucut')
  const note = join(clips, 'door.receipt.json')
  const script = fileURLToPath(new URL('../scripts/enrich-cut.mjs', import.meta.url))
  const run = (dest: string) =>
    execFileSync(process.execPath, [script, input, root, dest], {
      stdio: 'pipe',
      windowsHide: true,
      encoding: 'utf8',
      timeout: 20000,
    })
  try {
    await mkdir(clips)
    await writeFile(input, new Uint8Array(await file.arrayBuffer()))
    await writeFile(note, JSON.stringify(receipt))
    assert.match(run(output), /2\/2/)
    const saved = await readFile(output)
    const p = await readCut(new Blob([saved]), defaults)
    for (const shot of p.episodes[0].shots) {
      assert.equal(shot.capture?.seed, 0)
      assert.equal(shot.capture?.end, false)
      assert.equal(shot.capture?.edit, undefined)
    }
    assert.throws(() => run(input))
    assert.throws(() => run(output))
    assert.deepEqual(await readFile(output), saved)
    assert.equal(await sha256(new Blob([await readFile(input)])), await sha256(file))
  } finally {
    await Promise.allSettled([note, input, output].map((path) => unlink(path)))
    await rmdir(clips)
    await rmdir(root)
  }
})

test('回执只按文件内容匹配，忽略伪造、冲突、缺图和裁切越界记录', async () => {
  const { file, files, receipt, edl } = await fixture()
  const signal = AbortSignal.timeout(60000)
  const bad = (patch: unknown) => ({ path: files[0].path, data: new Blob([JSON.stringify(patch)]) })
  for (const f of [
    files.slice(1),
    [files[0]],
    [...files, { ...files[0], path: 'clips/conflict.receipt.json' }],
    [bad({ ...receipt, outputHash: '3'.repeat(64) }), ...files.slice(1)],
    [bad({ ...receipt, inputs: { frame: '1'.repeat(64) } }), ...files.slice(1)],
  ])
    await assert.rejects(enrichCut(file, f, signal), /匹配/)
  edl[0].first = 99
  const r = await enrichCut(
    file,
    files.map((f) => (f.path === 'editlist.json' ? { ...f, data: new Blob([JSON.stringify(edl)]) } : f)),
    signal,
  )
  assert.equal(r.edits, 1)
  await assert.rejects(enrichCut(file, files, AbortSignal.abort()), { name: 'AbortError' })
})

test('定稿只带走通过版的真实参数及发送图，不携带后改的尾帧、任务、口型缓存或复审意见', async () => {
  const sourceId = crypto.randomUUID(),
    file = cut({}, { sourceId })
  const p = await archiveCutSnapshot(
    file,
    await inspectFinalCut(file, sourceId),
    defaults.agents,
    AbortSignal.timeout(60000),
  )
  const ep = p.episodes[0],
    s = ep.shots[0]
  const first = new Blob([png, 'first'], { type: 'image/png' }),
    end = new Blob([png, 'last'], { type: 'image/png' })
  const sha = await sha256(s.video!)
  const approved = {
    id: 'session-id',
    model: h3Model.id,
    seed: 401,
    resolution: '720p',
    end: true,
    frames: { first, end },
    recipe: {
      inputs: { frame: await sha256(first), endFrame: await sha256(end) },
      outputHash: sha,
      workflowHash: 'a'.repeat(64),
      fingerprint: 'private',
      workflow: { custom: { filename: 'C:/private/workflow' } },
    },
  } as unknown as import('../src/localTake.ts').RenderRun
  s.lastApproved = {
    video: s.video,
    takeState: 'approved',
    renderRun: approved,
    videoH3End: true,
    processed: s.processed,
  }
  s.video = new Blob(['rejected'])
  s.videoHash = '1'.repeat(64)
  s.takeState = 'rejected'
  s.h3EndFrame = new Blob([png, 'reject'], { type: 'image/png' })
  s.wanEndFrame = 'next render'
  s.renderRun = { ...approved, id: 'new-run', seed: 999 }
  s.timing = { state: 'corrected', detail: 'changed', video: new Blob(['rejected lip']) }
  ep.reviewBook = {
    v: 1,
    films: [],
    issues: [
      {
        id: 'flag',
        version: 'A',
        scope: 'film',
        kind: 'sound',
        at: 9,
        key: 'c'.repeat(64),
        text: 'private note',
      },
    ],
  }
  const snap = currentCutSnapshot(p)
  const item = snap.episodes[0].shots[0]
  assert.equal(item.capture?.seed, 401)
  assert.equal(item.capture?.frameHash, await sha256(first))
  assert.equal(item.capture?.endFrameHash, await sha256(end))
  assert.equal(item.capture?.outputHash, sha)
  assert.equal(item.firstFrame, first)
  assert.equal(item.h3EndFrame, end)
  assert.equal(item.wanEndFrame, undefined)
  assert.equal(item.timing, undefined)
  assert.equal(item.videoHash, undefined)
  assert.equal(item.video, s.lastApproved.video)
  assert.doesNotMatch(JSON.stringify(snap), /private|session-id|new-run|workflow"|next render/)
  assert.notEqual(s.h3EndFrame, end)
  assert.ok(s.renderRun && s.lastApproved && ep.reviewBook)
})

test('本机 H3 试拍回执可凭首尾图与底片指纹补录，拒绝用修改后的种子冒充原任务', async () => {
  const { receipt, file, files, end } = await fixture()
  const inputs = { ...receipt.inputs, endFrame: await sha256(end) }
  const request = { seed: 0, model: h3Model.id, resolution: '720p', inputs }
  const workflow = {
    ...receipt.workflow,
    '114': { class_type: 'LoadImage', inputs: { image: 'muxu_start.png' } },
    '128': { class_type: 'LoadImage', inputs: { image: 'muxu_last.png' } },
    '129': { class_type: 'ImageScale', inputs: { image: ['128', 0] } },
  }
  const recipe = {
    ...request,
    outputHash: receipt.outputHash,
    workflowHash: await sha256(new Blob([JSON.stringify(workflow)])),
    fingerprint: await sha256(new Blob([JSON.stringify(request)])),
    workflow,
  }
  const data = (seed: number) => ({
    path: 'clips/试拍.receipt.json',
    data: new Blob([
      JSON.stringify({ state: 'done', name: 'door', seed, inputs, fingerprint: recipe.fingerprint, recipe }),
    ]),
  })
  const signal = AbortSignal.timeout(60000)
  assert.equal((await enrichCut(file, [data(0), ...files.slice(1)], signal)).matched, 2)
  await assert.rejects(enrichCut(file, [data(1), ...files.slice(1)], signal), /匹配/)
  recipe.resolution = '480p'
  await assert.rejects(enrichCut(file, [data(0), ...files.slice(1)], signal), /匹配/)
  recipe.resolution = '720p'
  recipe.workflow['124'].inputs.width = 960
  await assert.rejects(enrichCut(file, [data(0), ...files.slice(1)], signal), /匹配/)
})
