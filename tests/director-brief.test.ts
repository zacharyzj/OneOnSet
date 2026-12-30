import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
