// Standalone, single-episode, text-only transport for the existing studio
// steps. The calling session authors each reply. This CLI never writes files.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { runSteps } from '../src/automationSteps.ts'
import { perform, steps } from '../src/generate.ts'
import {
  emptyEpisode,
  episodeTargetSeconds,
  makeProject,
  presets,
  ratios,
  validEpisodeMinutes,
} from '../src/project.ts'
import { check, checkedPath, json, keyPattern, label } from './director-files.mjs'

const hash = (text) => createHash('sha256').update(text).digest('hex')
function initialProject(b) {
  const fields = ['prompt', 'audience', 'memory', 'instruction', 'art']
  check(
    b &&
      label(b.title) &&
      label(b.style) &&
      ratios.includes(b.ratio) &&
      fields.every((k) => b[k] === undefined || typeof b[k] === 'string') &&
      b.prompt?.trim(),
    '请在 brief.json 填写 title、prompt、style、ratio。',
  )
  if (b.episodeMinutes !== undefined)
    check(validEpisodeMinutes(b.episodeMinutes), '单集时长应为 0.5 到 30 分钟，最多一位小数。')
  const style = presets.find((s) => s.name === b.style)
  check(style || b.art?.trim(), '自定义风格需要填写 art 美术要求。')
  const project = makeProject({
    title: b.title,
    prompt: b.prompt,
    audience: b.audience ?? '',
    ratio: b.ratio,
    style: { name: b.style, prompt: b.art?.trim() || style.prompt, image: style?.image ?? '' },
    agents: { writer: 'codex', analyst: 'codex', director: 'codex' },
    references: [],
    episodes: [emptyEpisode()],
    episodeMinutes: b.episodeMinutes,
  })
  project.memory = b.memory ?? ''
  project.shotLength = 5
  return project
}

async function story(key, take) {
  const folder = '.local/' + key + '/story/' + take + '/'
  const brief = await json(await checkedPath(folder + 'brief.json'))
  let p = initialProject(brief)
  const review = await readFile(new URL('../skills/director-review/SKILL.md', import.meta.url), 'utf8')
  const controller = new AbortController()
  const signal = controller.signal,
    instruction = brief.instruction ?? ''
  const completed = []
  let stage = 'outline',
    batch = 0,
    pending
  // The only allowed API path is satisfied by a local JSON response. No
  // forwarding, even when credentials or a running studio are available.
  globalThis.fetch = async (url, init) => {
    try {
      check(url === '/api/text' && init?.method === 'POST', '这里只处理文本工作流。')
      const req = JSON.parse(init.body)
      check(typeof req.prompt === 'string' && !req.refs?.length, '这里不送出图片、音频或附件。')
      const part = req.directorReview ? 'review' + ++batch : stage
      const prompt = ((req.directorReview ? review + '\n\n' : '') + req.prompt).replaceAll('\r\n', '\n')
      const promptHash = hash(prompt)
      const file = folder + part + '.json'
      const reply = await checkedPath(file).catch((e) => {
        if (e.code !== 'ENOENT') throw e
        pending = { status: 'awaiting', completed, stage: part, file, promptHash, prompt }
        throw Error('待本会话撰写 ' + part)
      })
      const result = await json(reply, 2 * 1024 ** 2)
      check(
        result?.promptHash === promptHash,
        file + ' 与本次提示不匹配。另开草稿保留旧稿，重新核对这一阶段。',
      )
      check(
        result.value && typeof result.value === 'object' && !Array.isArray(result.value),
        file + ' 需要 value 对象。',
      )
      const value = JSON.stringify(result.value)
      completed.push({ stage: part, promptHash, replyHash: hash(value) })
      return Response.json({ value })
    } catch (e) {
      // A missing or stale batch must not be accepted via local-only fallback.
      controller.abort(e)
      throw e
    }
  }
  const run = (action) =>
    runSteps(p, {
      request: { action, episode: 1, requestId: action, projectId: p.id, instruction },
      signal,
      checkpoint: async (_p, step) => {
        if (step === 'outline') stage = 'script'
      },
      progress() {},
      note() {},
      done: () => false,
    })
  try {
    p = await run('generate_script')
    stage = 'assets'
    p = await perform(p, steps(p, 'analyze', 0)[0], instruction, signal)
    check(p.assets.length, '还没有可用于分镜的资产。')
    stage = 'board'
    p = await run('generate_storyboard')
  } catch (e) {
    if (pending) return pending
    throw e
  }
  const shots = p.episodes[0].shots
  check(shots.length && batch, '尚无已审查的分镜。')
  const open = []
  for (const [i, s] of shots.entries()) {
    check(
      s.audit && !s.audit.limitation,
      '第 ' + (i + 1) + ' 镜的文字复审不完整。' + (s.audit?.limitation ?? ''),
    )
    const issues = [...s.audit.issues]
    if (!s.expectation) issues.push('需核对镜头起止与下镜承接。')
    if (s.dialogue && !s.voiceDirection) issues.push('需核对说话人和停顿。')
    if (issues.length) open.push({ shot: i + 1, issues })
  }
  return {
    status: 'text-reviewed',
    title: p.title,
    completed,
    assets: p.assets.length,
    shots: shots.length,
    targetSeconds: episodeTargetSeconds(p.episodeMinutes),
    plannedSeconds: shots.reduce((n, s) => n + s.seconds, 0),
    batches: batch,
    open,
    limit: '本会话的文字步骤已完成，未生成画面或音频。复审意见需要逐项处理，不能据此认定成片通过。',
  }
}

try {
  const [key, take, ...rest] = process.argv.slice(2)
  check(
    key && take && keyPattern.test(key) && keyPattern.test(take) && !rest.length,
    '用法  node scripts/story-session.mjs 项目目录名 草稿名',
  )
  console.log(JSON.stringify(await story(key, take), null, 2))
} catch (e) {
  console.error(e.code === 'ENOENT' ? '缺少创作资料，请检查草稿目录下的 brief.json。' : e.message)
  process.exitCode = 1
}
