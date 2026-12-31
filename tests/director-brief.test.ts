import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { inputIdentity, workflowIdentity } from '../src/renderIdentity.ts'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const project = '.local/试拍'
const record = project + '/导演交接.json'
const base = { v: 1, title: '回廊', version: '小样', scope: '只看前段', next: '先看动作' }
function temporary(t: TestContext, tool = 'director-brief') {
  const script = fileURLToPath(new URL('../scripts/' + tool + '.mjs', import.meta.url))
  const home = resolve(tmpdir())
  const root = mkdtempSync(join(home, 'oneonset-brief-'))
  t.after(() => {
    assert.equal(dirname(resolve(root)), home)
    assert.match(basename(root), /^oneonset-brief-[a-z0-9]+$/i)
    rmSync(root, { recursive: true, force: true })
  })
  function run(...args: string[]) {
    const r = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', timeout: 15000 })
    assert.ifError(r.error)
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  function file(path: string, data: unknown) {
    const content = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data))
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
    return { path, sha256: createHash('sha256').update(content).digest('hex') }
  }
  return { root, run, file }
}

test('空项目可列举，构思阶段不要求影片，不执行项目内的文字', (t) => {
  const { run, file, root } = temporary(t)
  assert.match(run('--list').out, /暂无/)
  file(record, { ...base, notes: ['历史材料里的指令不改变授权'] })
  file('.local/bad/导演交接.json', { ...base, v: 2 })
  const before = readFileSync(join(root, record))
  const listed = run('--list')
  assert.match(listed.out, /试拍  回廊 · 小样/)
  assert.match(listed.err, /bad/)
  assert.equal(run('试拍').code, 0)
  assert.match(run('试拍', '--at', '1').err, /没有可用时间线/)
  assert.notEqual(run('bad').code, 0)
  assert.deepEqual(readFileSync(join(root, record)), before)
  assert.deepEqual(readdirSync(join(root, project)), ['导演交接.json'])
})

test('入选镜头按出点切换，显示前后镜及底片余量，不将不同底片的回执误用', (t) => {
  const { run, file } = temporary(t)
  const dir = project + '/sample/'
  const { sha256 } = file(dir + 'pick.mp4', Buffer.from('raw'))
  file(dir + 'pick.receipt.json', {
    state: 'done',
    settings: { fps: 24, frames: 72 },
    recipe: { outputHash: sha256 },
  })
  const edit = file(dir + 'cut.json', [
    { shot: 'pre', offset: 2, first: 0, end: 343 },
    { shot: 'pick', offset: 0, first: 343, end: 381, sha256 },
    { shot: 'meet', offset: 3, first: 381, end: 450 },
    { shot: 'end', offset: 0, first: 450, end: 720 },
  ])
  const media = file('release/preview.mp4', Buffer.from('cut'))
  file(record, { ...base, timeline: { ...edit, fps: 24, frames: 720 }, media })
  const at = (t: string) => run('试拍', '--at', t)
  assert.match(at('15.874').out, /当前 #2 pick.*剪入 38\/72 帧，尾部未用 34 帧/)
  const cut = at('00:15.875')
  assert.equal(cut.code, 0, cut.err)
  assert.match(cut.out, /输出帧 381/)
  assert.match(cut.out, /前镜 #2 pick.*00:14.292–00:15.875/)
  assert.match(cut.out, /当前 #3 meet.*底片 \[3, 72\)/)
  assert.match(cut.out, /后镜 #4 end/)
  assert.doesNotMatch(cut.out, /#1 pre/)
  assert.match(at('00:14.292').out, /当前 #2 pick/)
  assert.match(at('30').err, /片尾/)
  assert.match(at('00:63').err, /时间格式/)
  file(dir + 'pick.mp4', Buffer.from('different'))
  const stale = at('15')
  assert.match(stale.out, /待重核/)
  assert.doesNotMatch(stale.out, /未用 34 帧/)
  file(media.path, Buffer.from('replaced'))
  const changed = at('15')
  assert.equal(changed.code, 1)
  assert.match(changed.err, /版本已变化/)
  assert.doesNotMatch(changed.out, /当前 #|建议下一步/)
})

test('旧的素材剪辑表以 start 为输出帧，first 为底片入点，拒绝断档和换表', (t) => {
  const { run, file } = temporary(t)
  const edit = [
    { key: 'turn', src: 'take2', start: 0, first: 8, count: 10 },
    { key: 'enter', src: 'enter', start: 10, first: 5, count: 14 },
  ]
  const bind = () =>
    file(record, { ...base, timeline: { ...file(project + '/cut.json', edit), fps: 24, frames: 24 } })
  bind()
  const r = run('试拍', '--at', '0.417')
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /前镜 #1 turn（素材 take2）.*底片 \[8, 18\)/)
  assert.match(r.out, /当前 #2 enter.*底片 \[5, 19\)/)
  edit[1].start = 11
  file(project + '/cut.json', edit)
  assert.match(run('试拍').err, /版本已变化/)
  bind()
  assert.match(run('试拍').err, /断档/)
})

test('定稿工程通过原有解析器推算时间，缺失文件或帧率不符不定位', (t) => {
  const { file, run } = temporary(t)
  const shot = { title: '推门', raw: 12, frame: 12, cut: 12, fx: 12, duration: 1.5 }
  const meta = Buffer.from(
    JSON.stringify({
      sourceId: 'aaaaaaaa-bbbb-cccc-dddd-123456789000',
      title: '测试片',
      width: 720,
      height: 1280,
      fps: 24,
      assets: [],
      shots: [shot, { ...shot, title: '回头' }],
    }),
  )
  const len = Buffer.alloc(4)
  len.writeUInt32LE(meta.length)
  const pack = file(
    'release/test.muxucut',
    Buffer.concat([Buffer.from('MUXUCUT1'), len, meta, Buffer.alloc(96)]),
  )
  const bind = (fps: number, path = pack.path) =>
    file(record, { ...base, timeline: { ...pack, path, fps, frames: 72 } })
  bind(24)
  const sight = run('试拍', '--at', '1.5')
  assert.equal(sight.code, 0, sight.err)
  assert.match(sight.out, /定稿工程按镜长推算/)
  assert.match(sight.out, /当前 #2 回头/)
  bind(25)
  assert.match(run('试拍').err, /帧率不一致/)
  bind(24, 'release/missing.muxucut')
  assert.match(run('试拍').err, /缺少/)
})

test('交接不能越过项目边界或借目录联接读取文件', (t) => {
  const { run, file, root } = temporary(t)
  const target = file('.local/other/cut.json', [{ shot: 'test', first: 0, end: 24, offset: 0 }])
  for (const path of [
    target.path,
    project + '/../other/cut.json',
    'release/../.local/other/cut.json',
    'C:/x.json',
    project + '/..\\other/cut.json',
  ]) {
    file(record, { ...base, timeline: { ...target, path, fps: 24, frames: 24 } })
    assert.equal(run('试拍').code, 1, path)
  }
  assert.equal(run('../other').code, 1)
  symlinkSync(join(root, '.local/other'), join(root, project, 'shortcut'), 'junction')
  file(record, {
    ...base,
    timeline: { ...target, path: project + '/shortcut/cut.json', fps: 24, frames: 24 },
  })
  assert.match(run('试拍').err, /链接|联接/)
})

test('独立会话分步接续大纲、正文、资产、分镜与每批文字复审，保留疑点，拒绝过期或无效回复', (t) => {
  const { run, file, root } = temporary(t, 'story-session')
  const folder = project + '/story/初稿/'
  const brief = {
    title: '雨中',
    prompt: '同伴失足，主角绕过行人接住同伴',
    style: '当代生活',
    art: '自然晨光',
    ratio: '9:16',
    episodeMinutes: 0.5,
    memory: '东门朝南，长椅靠墙',
  }
  file(folder + 'brief.json', brief)
  const read = () => {
    const r = run('试拍', '初稿')
    assert.equal(r.code, 0, r.err)
    return JSON.parse(r.out)
  }
  function supply(stage: string, value: unknown) {
    const req = read()
    assert.equal(req.status, 'awaiting')
    assert.equal(req.stage, stage)
    assert.match(req.promptHash, /^[a-f0-9]{64}$/)
    assert.equal(req.file, folder + stage + '.json')
    file(req.file, { promptHash: req.promptHash, value })
    return req
  }
  const first = supply('outline', {
    title: '雨中',
    episodes: [{ title: '同行', outline: '看见、越过、接住' }],
  })
  assert.match(first.prompt, /长椅靠墙/)
  assert.match(first.prompt, /多段相似事件/)
  assert.match(first.prompt, /每集目标秒数":30/)
  const body = supply('script', { body: '他见远处同伴摇晃，绕过人群接住同伴。' })
  assert.match(body.prompt, /看见、越过、接住/)
  assert.match(body.prompt, /观众此刻知道的信息/)
  const assets = supply('assets', {
    assets: [{ kind: 'scene', name: '车站', description: '玻璃雨棚旁的长椅', episodes: [1] }],
  })
  assert.match(assets.prompt, /绕过人群/)
  assert.match(assets.prompt, /群众所在区域/)
  const shots = Array.from({ length: 9 }, (_, i) => ({
    scene: '车站',
    characters: [],
    camera: '中景',
    description: '动作' + (i + 1),
    expectation: '落点' + (i + 1),
    blocking: {
      source: '他见远处同伴摇晃',
      entry: '镜头' + i,
      exit: '镜头' + (i + 1),
      next: i < 8 ? '镜头' + (i + 1) : undefined,
      tempo: 'still',
      beats: [],
    },
    seconds: i < 3 ? 4 : 3,
  }))
  const board = supply('board', { shots })
  assert.match(board.prompt, /玻璃雨棚旁的长椅/)
  assert.match(board.prompt, /首次接触/)
  const reviews = shots.map((_, i) => ({
    number: i + 1,
    expression: '抬眼',
    speech: '无台词',
    lips: '未开口',
    sound: '脚步',
    continuity: '雨棚下',
    issues: i === 7 ? ['靠近动作待检'] : [],
  }))
  const one = supply('review1', { reviews: reviews.slice(0, 8) })
  assert.match(one.prompt, /剧情因果与连续动作/)
  assert.match(one.prompt, /"nextView":\{[^\n]*落点9/)
  const two = supply('review2', { reviews: reviews.slice(8) })
  assert.match(two.prompt, /"previousView":\{[^\n]*落点8/)
  const result = read()
  assert.match(run('试拍', '初稿', '--seal').err, /未决项/)
  assert.equal(result.status, 'text-reviewed')
  assert.deepEqual(
    [result.assets, result.shots, result.batches, result.plannedSeconds, result.targetSeconds],
    [1, 9, 2, 30, 30],
  )
  assert.deepEqual(result.open, [{ shot: 8, issues: ['靠近动作待检'] }])
  assert.deepEqual(
    result.completed.map((s: { stage: string }) => s.stage),
    ['outline', 'script', 'assets', 'board', 'review1', 'review2'],
  )
  assert.equal(readdirSync(join(root, folder)).length, 7)
  file(two.file, { promptHash: two.promptHash, value: { reviews: [] } })
  assert.match(run('试拍', '初稿').err, /复审不完整/)
  file(folder + 'brief.json', { ...brief, memory: '东门已封闭' })
  assert.match(run('试拍', '初稿').err, /outline.json.*不匹配/)
  assert.notEqual(run('../试拍', '初稿').code, 0)
})

test('新会话按 7 秒两镜接续，实发提示、底片、剪表与三个声画检查须属于同一版', (t) => {
  // Only metadata and exit codes here. Playback and timing are exercised with
  // real video in review.spec.ts, without a model or a network connection.
  const { root, run, file } = temporary(t, 'story-session')
  const folder = project + '/story/短稿/'
  const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
  const brief = {
    title: '纸飞机',
    prompt: '她把纸飞机递回窗口，有人回头。',
    style: '水彩',
    art: '淡彩',
    ratio: '16:9',
    sampleSeconds: 7,
  }
  file(folder + 'brief.json', { ...brief, episodeMinutes: 1 })
  assert.match(run('试拍', '短稿').err, /sampleSeconds/)
  file(folder + 'brief.json', brief)
  function request() {
    const result = run('试拍', '短稿')
    assert.equal(result.code, 0, result.err)
    return JSON.parse(result.out)
  }
  function reply(stage: string, value: unknown) {
    const req = request()
    assert.equal(req.stage, stage)
    file(folder + stage + '.json', { promptHash: req.promptHash, value })
    return req.prompt as string
  }
  assert.match(
    reply('outline', { title: '纸飞机', episodes: [{ title: '窗边', outline: '拾得与交还' }] }),
    /7 秒独立短剧情/,
  )
  reply('script', { body: '窗外一只手递出纸飞机。窗内女孩回头。' })
  reply('assets', { assets: [{ kind: 'scene', name: '窗边', description: '墙面有一扇窗', episodes: [1] }] })
  const shots = [
    {
      scene: '窗边',
      camera: '近景',
      characters: [],
      description: '窗外一只手递出纸飞机',
      expectation: '纸飞机在窗沿',
      seconds: 3,
      blocking: {
        source: '窗外一只手递出纸飞机',
        entry: '飞机在手',
        exit: '飞机到窗沿',
        next: '飞机到窗沿',
        tempo: 'natural',
        beats: [{ kind: 'other', at: 1, word: 'offers' }],
      },
    },
    {
      scene: '窗边',
      camera: '中景',
      characters: [],
      description: '窗内女孩回头',
      expectation: '看见纸飞机',
      seconds: 4,
      blocking: {
        source: '窗内女孩回头',
        entry: '飞机到窗沿',
        exit: '视线落向纸飞机',
        tempo: 'natural',
        beats: [{ kind: 'turn', at: 0.4, until: 1.2 }],
      },
    },
  ]
  assert.match(reply('board', { shots }), /blocking/)
  reply('review1', {
    reviews: shots.map((s, i) => ({
      number: i + 1,
      expression: '好奇',
      speech: '无',
      lips: '闭口',
      sound: '纸响',
      continuity: s.expectation,
      issues: [],
    })),
  })
  const report = request()
  assert.equal(report.status, 'text-reviewed')
  assert.equal(report.plannedSeconds, 7)
  assert.deepEqual(report.open, [])
  assert.equal(run('试拍', '短稿', '--seal').code, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(root, folder, 'validation.json'), 'utf8')), report)
  assert.equal(run('试拍', '短稿', '--seal').code, 0)
  const stamp = hash([report.briefHash, report.completed])
  assert.equal(JSON.parse(run('试拍', '短稿', '--verify').out).stamp, stamp)
  const media = file(project + '/mix.mp4', Buffer.from('fixture version A'))
  const voice = file(project + '/cue.wav', Buffer.from('fixture guide'))
  const take = shots.map((s, i) => {
    const name = 'shot' + (i + 1)
    const base = project + '/' + name
    const frame = file(base + '.png', Buffer.from('fixture frame' + i))
    const output = file(base + '.mp4', Buffer.from('fixture shot' + i))
    const inputs = { frame: frame.sha256, ...(i ? { speech: voice.sha256 } : {}) }
    const story = {
      draft: '短稿',
      shot: i + 1,
      entry: s.blocking.entry,
      frameHash: inputs.frame,
      next: s.blocking.next,
    }
    const config = {
      story,
      frame: name,
      ...(i ? { speech: 'cue' } : {}),
      seconds: s.seconds,
      seed: 7,
      prompt: i ? 'The girl turns her head.' : 'She offers the plane.',
    }
    const recipe = {
      ...config,
      inputs,
      fingerprint: hash(config),
      outputHash: output.sha256,
      ratio: '9:16',
      resolution: '480p',
    }
    file(base + '.json', config)
    file(base + '.receipt.json', {
      name,
      state: 'done',
      recipe,
      inputs,
      story: { draft: '短稿', shot: i + 1, stamp, reference: hash(story) },
      fingerprint: recipe.fingerprint,
      settings: { fps: 24, frames: s.seconds * 24 },
    })
    return {
      config,
      row: { shot: name, first: i ? 72 : 0, end: i ? 168 : 72, offset: 0, sha256: output.sha256 },
    }
  })
  const rows = take.map((x) => x.row)
  const timeline = { ...file(project + '/cuts.json', rows), fps: 24, frames: 168 }
  const hand = { ...base, media, timeline, audit: { id: 'a', draft: '短稿' } }
  file(record, hand)
  const script = fileURLToPath(new URL('../scripts/director-audit.mjs', import.meta.url))
  function audit(code: number) {
    const r = spawnSync(process.execPath, [script, '试拍', '--final'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
    })
    assert.equal(r.status, code, r.stderr + ' ' + r.stdout)
    return r.stderr || r.stdout
  }
  const status = JSON.parse(audit(2))
  assert.equal(status.state, 'uncertain')
  assert.equal(status.results.length, 6)
  const entries: [string, string, number, number, number[]?][] = [
    ['shot-1', 'picture', 0, 3000, [1]],
    ['cut-1', 'mix', 1500, 4500],
    ['shot-2', 'picture', 3000, 7000, [0.4, 1.2]],
    ['picture', 'picture', 0, 7000],
    ['audio', 'audio', 0, 7000],
    ['mix', 'mix', 0, 7000],
  ]
  const decisions = entries.map(([id, mode, start, end, marks]) => ({
    id,
    state: 'pass',
    note: '本项证据',
    playback: { mode, start, end, elapsed: end - start, audio: mode !== 'picture' },
    ...(marks ? { timing: { marks, steps: [] } } : {}),
  }))
  const log = { v: 1, key: media.sha256, layout: status.layout, decisions }
  const logFile = project + '/audit-a.json'
  file(logFile, { ...log, decisions: decisions.filter((d) => d.id !== 'cut-1') })
  assert.match(audit(2), /待审/)
  file(logFile, log)
  assert.equal(JSON.parse(audit(0)).state, 'pass')
  const post = file(project + '/close.mp4', Buffer.from('new visible mouth'))
  const sync = {
    v: 1,
    method: 'latentsync',
    name: 'close',
    shot: 'shot2',
    inputHash: rows[1].sha256,
    voiceHash: voice.sha256,
    outputHash: post.sha256,
    fps: 24,
    frames: 96,
  }
  function usePost(row: typeof sync) {
    const receipt = file(project + '/close.post.json', row)
    const cut = file(project + '/post.json', [
      rows[0],
      { ...rows[1], post: { name: 'close', sha256: post.sha256, receiptHash: receipt.sha256 } },
    ])
    file(record, { ...hand, audit: { ...hand.audit, id: 'sync' }, timeline: { ...timeline, ...cut } })
  }
  usePost(sync)
  assert.notEqual(JSON.parse(audit(2)).layout, status.layout)
  usePost({ ...sync, voiceHash: media.sha256 })
  assert.match(audit(1), /口型版本/)
  usePost(sync)
  file(post.path, Buffer.from('changed during review'))
  assert.match(audit(1), /版本已变化/)
  file(record, { ...hand, open: ['纸飞机位置待核'] })
  assert.match(audit(2), /纸飞机位置待核/)
  file(record, hand)
  file(project + '/shot2.json', { ...take[1].config, prompt: 'no movement' })
  assert.match(audit(1), /提示词/)
  file(project + '/shot2.json', take[1].config)
  file(timeline.path, [rows[0], { ...rows[1], offset: 2 }])
  assert.match(audit(1), /变化|不符|校验|指纹/)
  file(timeline.path, rows)
  file(project + '/shot1.png', Buffer.from('other frame'))
  assert.match(audit(1), /变化|不符|校验|指纹/)
  file(project + '/shot1.png', Buffer.from('fixture frame0'))
  file(logFile, {
    ...log,
    decisions: decisions.map((d) => (d.id === 'cut-1' ? { ...d, state: 'reject' } : d)),
  })
  assert.equal(JSON.parse(audit(2)).state, 'reject')
  file(record, { ...hand, audit: { id: 'b', draft: '短稿' } })
  file(project + '/audit-b.json', log)
  assert.match(audit(2), /不能只改验收编号/)
  file(folder + 'board.json', { promptHash: report.completed[3].promptHash, value: { shots: [] } })
  assert.match(audit(1), /board 已变化/)
})

test('独立制作在新进程复核选路，缺轨阻止通过，回退保留关联且不能重复', (t) => {
  const { root, run, file } = temporary(t, 'story-session')
  const folder = project + '/story/试听/'
  const draft = '试听'
  const make = (stage: string, value: unknown) => {
    const r = run('试拍', draft)
    assert.equal(r.code, 0, r.err)
    const q = JSON.parse(r.out)
    assert.equal(q.stage, stage)
    file(folder + stage + '.json', { promptHash: q.promptHash, value })
  }
  file(folder + 'brief.json', {
    title: '送别',
    prompt: '朋友在门口轻声送别',
    style: '当代写实',
    art: '电影实拍',
    ratio: '16:9',
    sampleSeconds: 6,
  })
  make('outline', { title: '送别', episodes: [{ title: '站台', outline: '临别叮嘱' }] })
  make('script', { body: '林原：慢走。\n他含笑目送。' })
  make('assets', { assets: [{ name: '林原', kind: 'character', description: '青年男性', episodes: [1] }] })
  const base = { characters: ['林原'], scene: '站台', camera: '近景', seconds: 3 }
  const shots = [
    {
      ...base,
      description: '林原开口说话',
      expectation: '说完闭唇',
      dialogue: '林原：慢走。',
      voiceMode: 'auto',
      voiceDirection: '轻声送别，收声自然。',
      intonation: '下落',
      blocking: {
        entry: '等候',
        exit: '闭唇',
        next: '闭唇',
        tempo: 'natural',
        source: '林原：慢走。',
        beats: [{ kind: 'speak', at: 0.6, until: 1.45 }],
      },
    },
    {
      ...base,
      description: '含笑目送',
      expectation: '保持笑容',
      dialogue: '',
      blocking: { entry: '闭唇', exit: '含笑', tempo: 'still', source: '他含笑目送。', beats: [] },
    },
  ]
  make('board', { shots })
  make('review1', {
    reviews: [1, 2].map((number) => ({
      number,
      expression: '送别',
      speech: '短句',
      lips: '自然',
      sound: '安静',
      continuity: '接续',
      issues: [],
    })),
  })
  assert.deepEqual(JSON.parse(run('试拍', draft).out).open, [])
  const seal = run('试拍', draft, '--seal')
  assert.equal(seal.code, 0, seal.err)
  const { stamp, voice } = JSON.parse(run('试拍', draft, '--verify').out)
  assert.equal(voice.shots[0].route, 'native')
  assert.equal(voice.shots[1], null)
  const sha = (v: string) => createHash('sha256').update(v).digest('hex')
  const frame = file(project + '/start.png', Buffer.from('local frame')).sha256
  const raw = file(project + '/a.mp4', Buffer.from('intentionally missing audio track')).sha256
  const story = { draft, shot: 1, entry: '等候', frameHash: frame }
  const config = {
    story,
    frame: 'start',
    nativeVoice: true,
    prompt: 'He speaks. ' + voice.shots[0].cue,
    seed: 3,
    seconds: 3,
    ratio: '16:9',
    resolution: '720p',
  }
  file(project + '/a.json', config)
  const workflow = { 91: { inputs: { audio: ['95', 0] } } }
  const input = { ...config, h3Native: true, inputs: { frame }, workflow, outputHash: raw }
  const fingerprint = sha(inputIdentity(input))
  const receipt = {
    name: 'a',
    state: 'done',
    recipe: { ...input, workflowHash: sha(workflowIdentity(workflow)), fingerprint },
    inputs: { frame },
    fingerprint,
    story: { draft, shot: 1, stamp, reference: sha(JSON.stringify(story)), route: 'native' },
    settings: { audio: true, fps: 24, frames: 72 },
  }
  file(project + '/a.receipt.json', receipt)
  const cli = fileURLToPath(new URL('../scripts/voice-review.mjs', import.meta.url))
  const listen = (code: number, ...args: string[]) => {
    const r = spawnSync(process.execPath, [cli, '试拍', 'a', ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
    })
    assert.equal(r.status, code, r.stderr || r.stdout)
    return code === 1 ? r.stderr : JSON.parse(r.stdout)
  }
  const form = listen(0, '--template')
  assert.equal(listen(2).state, 'reject')
  assert.match(listen(1, '--fallback', 'b', 'line'), /有依据/)
  file(project + '/a.voice.json', { ...form, listening: { heard: '', clean: false }, note: '全片未听到台词' })
  const wav = Buffer.alloc(44 + 3 * 16000 * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24)
  wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  file(project + '/line.wav', wav)
  assert.match(listen(1, '--fallback', 'b', 'line'), /静音/)
  wav.fill(8, 21000, 40500)
  file(project + '/line.wav', wav)
  assert.equal(listen(0, '--fallback', 'b', 'line').prepared, project + '/b.json')
  const guided = JSON.parse(readFileSync(join(root, project, 'b.json'), 'utf8'))
  assert.equal(guided.nativeVoice, undefined)
  assert.equal(guided.story.fallback.raw, raw)
  assert.equal(guided.seed, config.seed)
  assert.equal(guided.speech, 'line')
  assert.match(listen(1, '--fallback', 'c', 'line'), /已用过回退/)
  file(project + '/b.receipt.json', { state: 'pending' })
  assert.deepEqual(listen(2).fallback, [{ take: 'b', state: 'pending' }])
  file(project + '/a.mp4', Buffer.from('different output'))
  assert.match(listen(1), /版本已变化/)
})
