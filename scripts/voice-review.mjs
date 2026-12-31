// Read-only unless --fallback is supplied. Never submit a job or overwrite a take.
import { lstat, open, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { check, checkedPath, json, keyPattern } from './director-files.mjs'
import { loadDraft } from './planned-shot.mjs'
import { findFallback, inspectVoice } from './voice-take.mjs'
import { requireGuideContent } from '../src/voiceTrack.ts'
import { checkedSpeech } from '../server/wan-input.ts'

try {
  const [key, name, ...args] = process.argv.slice(2)
  const hasPost = args[0] === '--post'
  const post = hasPost ? args[1] : undefined
  const [action, dest, dry, ...extra] = hasPost ? args.slice(2) : args
  const valid = (x) => typeof x === 'string' && keyPattern.test(x)
  const fallback = action === '--fallback'
  check(
    valid(key) &&
      valid(name) &&
      (!hasPost || (valid(post) && !fallback)) &&
      !extra.length &&
      (fallback
        ? valid(dest) && valid(dry) && dest !== name
        : !dest && !dry && [undefined, '--template'].includes(action)),
    '用法 node scripts/voice-review.mjs 项目 底片 [--post 后期版本] [--template] 或 项目 底片 --fallback 新底片 干声',
  )
  const root = '.local/' + key + '/'
  const config = await json(await checkedPath(root + name + '.json'), 1024 ** 2)
  const draft = await loadDraft(key, config.story?.draft)
  const { state, issues, binding, plan, reviewHash, note } = await inspectVoice(key, draft, name, post)
  let result = {
    state,
    issues,
    route: binding.route,
    shot: binding.shot,
    note,
    next:
      state === 'pass'
        ? '检查切点和同版成片'
        : state === 'uncertain'
          ? '复看并补听审依据'
          : binding.route === 'native'
            ? '保留原生底片，用 --fallback 生成配音引导试拍配置'
            : '停止自动重试，检查干声、时码和表演',
  }
  if (binding.route === 'native' && action === undefined) {
    const prior = await findFallback(key, binding)
    if (prior.length) {
      result.fallback = prior
      result.next =
        prior.length !== 1
          ? '发现多份回退配置，请核对并只选择已有试拍。'
          : prior[0].state === 'done'
            ? '回退版已生成，复核 ' + prior[0].take + ' 的画面、干声和听审记录。'
            : prior[0].state === 'prepared'
              ? '已有配置 ' + prior[0].take + '，核对引导音和动作后再投递。'
              : '先按原配置找回 ' + prior[0].take + ' 的任务，禁止另开回退。'
    }
  }
  if (action === '--template') {
    result = { ...binding, listening: { heard: '' }, marks: [], lips: [], note: '' }
  } else if (fallback) {
    check(
      state === 'reject' && binding.route === 'native' && reviewHash,
      '只有有依据的原生问题版可回退，存疑先复核，引导版不能循环。',
    )
    const wav = await checkedPath(root + dry + '.wav')
    check(wav.size <= 1024 ** 2, '引导音过大。')
    const pcm = await readFile(wav.path)
    checkedSpeech(pcm.toString('base64'), config.seconds, 'H3')
    requireGuideContent(pcm, plan)
    const shot = draft.shots[binding.shot - 1]
    const prompt = [
      shot.description,
      '按所给干声开口说话，眼神与表情跟随气口，停顿闭唇，收声后保持反应。无字幕。',
      '发声段预计在 ' + plan.windows.map(([a, b]) => a + '–' + b + ' 秒').join('、') + '。',
    ].join(' ')
    const next = {
      ...config,
      prompt,
      speech: dry,
      story: { ...config.story, fallback: { take: name, raw: binding.raw, reviewHash } },
    }
    delete next.nativeVoice
    const dir = await checkedPath(root.slice(0, -1), true)
    const lock = join(dir.path, name + '.fallback.lock')
    const hold = await open(lock, 'wx', 0o600)
    try {
      const prior = await findFallback(key, binding)
      check(!prior.length, '已用过回退，请核对已有版本 ' + prior.map((x) => x.take).join('、') + '。')
      for (const suffix of ['.mp4', '.receipt.json', '.voice.json', '.post.json']) {
        const existing = await lstat(join(dir.path, dest + suffix)).catch((e) => {
          if (e.code !== 'ENOENT') throw e
        })
        check(!existing, '目标已有底片或记录，请保留原件。')
      }
      await writeFile(join(dir.path, dest + '.json'), JSON.stringify(next, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      })
    } finally {
      await hold.close()
      await unlink(lock)
    }
    result = {
      ...result,
      prepared: root + dest + '.json',
      next: '核对动作提示与干声后运行 h3-trial。尚未提交任务。',
    }
  } else if (state !== 'pass') process.exitCode = 2
  console.log(JSON.stringify(result, null, 2))
} catch (e) {
  console.error(e.code === 'EEXIST' ? '目标已存在，保留原件，请另取试拍名。' : e.message)
  process.exitCode = 1
}
