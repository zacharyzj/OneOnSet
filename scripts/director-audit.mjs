// Validate the actual independent H3 timeline. Read only unless --player is
// requested. Even that writes only a new local HTML page, never the film.
import { createHash } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { writeFile, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, checkedPath, json, keyPattern, label } from './director-files.mjs'
import { handoff, timeline, verified } from './director-brief.mjs'
import { loadDraft, checkShot } from './planned-shot.mjs'
import { reviewStatus, validCutReview, targets } from '../src/cutChecks.ts'
import { inspectVoice, verifyFallback } from './voice-take.mjs'
import { mediaKey } from '../src/reviewMedia.ts'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const same = (a, b) =>
  a &&
  b &&
  a.draft === b.draft &&
  a.shot === b.shot &&
  a.stamp === b.stamp &&
  a.reference === b.reference &&
  a.route === b.route
const id = (v) => typeof v === 'string' && keyPattern.test(v)
async function load(key) {
  const data = await handoff(key)
  const { audit, media, timeline: map } = data
  check(
    id(audit?.id) &&
      id(audit.draft) &&
      (!('silent' in audit) || (label(audit.silent) && audit.silent.trim().length >= 4)),
    '交接需填写 audit 的 id 和 draft。无声片另写 silent 创作意图。',
  )
  check(media && map, '请先关联实际送审文件和剪辑表。')
  const master = await verified(key, media, ['.mp4', '.webm', '.mov'])
  const { cuts, packed } = await timeline(key, map)
  check(
    !packed && map.path.startsWith('.local/' + key + '/'),
    '独立验收需要项目内的逐帧剪辑表。旧工程可在工作室关联实片审查。',
  )
  const draft = await loadDraft(key, audit.draft)
  const root = '.local/' + key + '/'
  const read = async (file) => json(await checkedPath(root + file), 2 * 1024 ** 2)
  const ms = (frame) => Math.round((frame * 1000) / map.fps)
  check(cuts.length === draft.shots.length, '镜数与分镜不符。保留原稿，先核对送审范围和实际切点。')
  const clips = []
  const blockers = [...(data.open ?? [])]
  for (const [i, cut] of cuts.entries()) {
    const name = cut.name
    check(cut.source && id(name), '请使用含 shot、first、end、offset 和 sha256 的剪辑表。')
    const config = await read(name + '.json')
    const receipt = await read(name + '.receipt.json')
    const recipe = receipt.recipe
    check(
      receipt.name === name &&
        receipt.state === 'done' &&
        recipe?.outputHash === cut.source.sha256 &&
        receipt.fingerprint === recipe.fingerprint &&
        recipe.prompt === config.prompt &&
        recipe.seed === config.seed &&
        recipe.seconds === config.seconds &&
        recipe.ratio === (config.ratio ?? '9:16') &&
        recipe.resolution === (config.resolution ?? '480p') &&
        receipt.settings?.fps === map.fps &&
        Number.isInteger(receipt.settings.frames) &&
        cut.offset + cut.end - cut.start <= receipt.settings.frames,
      name + ' 的回执、提示词、时长或入剪范围不符。',
    )
    await verified(key, { path: root + name + '.mp4', sha256: recipe.outputHash }, ['.mp4'])
    for (const [field, ext] of [
      ['frame', '.png'],
      ['endFrame', '.png'],
      ['speech', '.wav'],
    ]) {
      if (
        field !== 'frame' &&
        config[field] === undefined &&
        !recipe.inputs?.[field] &&
        !receipt.inputs?.[field]
      )
        continue
      check(
        id(config[field]) && recipe.inputs?.[field] === receipt.inputs?.[field],
        name + ' 的首尾图或干声与回执不符。',
      )
      await verified(key, { path: root + config[field] + ext, sha256: recipe.inputs[field] }, [ext])
    }
    check(
      config.story?.draft === audit.draft &&
        config.story.shot === i + 1 &&
        same(receipt.story, checkShot(draft, config, recipe.inputs)),
      name + ' 未绑定本次草稿和实看首尾状态。',
    )
    // Dialogue edits can replace only the visible lips in a derived take.
    // Verify the source, its exact voice, the post-process record and the
    // frames actually used, without treating a derived take as a raw receipt.
    const post = cut.source.post
    if (post !== undefined) {
      check(
        id(post?.name) && post.name !== name && config.speech && recipe.inputs.speech,
        name + ' 缺少口型版本名或原始干声。',
      )
      const proof = await verified(key, { path: root + post.name + '.post.json', sha256: post.receiptHash }, [
        '.json',
      ])
      const record = await json(proof)
      check(
        record.v === 1 &&
          ['musetalk', 'latentsync'].includes(record.method) &&
          record.name === post.name &&
          record.shot === name &&
          record.inputHash === recipe.outputHash &&
          record.voiceHash === recipe.inputs.speech &&
          record.outputHash === post.sha256 &&
          record.fps === map.fps &&
          record.frames === receipt.settings.frames,
        name + ' 的口型版本与底片、干声或帧数不对应。',
      )
      await verified(key, { path: root + post.name + '.mp4', sha256: record.outputHash }, ['.mp4'])
    }
    const shot = draft.shots[i]
    const clip = {
      ...shot,
      id: name,
      start: ms(cut.start),
      end: ms(cut.end),
      offset: ms(cut.offset),
      prompt: recipe.prompt,
    }
    const plan = draft.voice?.shots[i]
    if (plan) {
      const route = receipt.story.route
      const offset = clip.offset / 1000
      clip.voice = { ...plan, route, windows: plan.windows.map(([a, b]) => [a - offset, b - offset]) }
      if (route !== 'offscreen') {
        const heard = await inspectVoice(key, draft, name, post?.name)
        if (config.story.fallback) await verifyFallback(key, draft, config, recipe.inputs)
        if (heard.reviewHash) clip.voiceHash = heard.reviewHash
        if (heard.state !== 'pass')
          blockers.push(
            name +
              ' · ' +
              heard.issues.join(' ') +
              (heard.state === 'reject' && route === 'native'
                ? ' 保留原生版，用 voice-review --fallback 改用配音引导。'
                : ''),
          )
      }
    }
    if (targets(clip).some((row) => row.trimmed)) blockers.push(name + ' 入剪范围裁掉关键动作。')
    clips.push(clip)
  }
  const context = {
    key: media.sha256,
    layout: hash(JSON.stringify([map, draft.stamp, clips, audit.silent])),
    clips,
    duration: ms(map.frames),
    silent: audit.silent,
    blockers,
  }
  const name = 'audit-' + audit.id + '.json'
  const existing = await checkedPath(root + name).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  const initial = existing ? await json(existing, 16 * 1024 ** 2) : undefined
  if (existing)
    check(
      validCutReview(initial) && initial.key === context.key && initial.layout === context.layout,
      '审片记录无效或指向其他版本，请保留旧版并另取验收编号。',
    )
  // Audit numbers identify reviews, not versions of the picture. A new
  // number or a reworded script must not clear a rejection of the same bytes.
  const folder = await checkedPath(root.slice(0, -1), true)
  for (const f of await readdir(folder.path, { withFileTypes: true })) {
    if (!f.isFile() || f.name === name || !/^audit-[\p{L}\p{N}_-]{1,96}\.json$/u.test(f.name)) continue
    let prior
    try {
      prior = await json(await checkedPath(root + f.name), 16 * 1024 ** 2)
    } catch {
      // An unrelated, incomplete export cannot validate this file.
      continue
    }
    if (
      validCutReview(prior) &&
      prior.key === context.key &&
      prior.decisions.some((d) => d.state === 'reject')
    ) {
      blockers.push(f.name + ' 已判定同一成片不通过，请先返修，不能只改验收编号。')
      break
    }
  }
  return { root, master, context, title: data.title + ' · ' + data.version, name, initial }
}

async function player(info) {
  const { build } = await import('esbuild')
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('audit-player.tsx', import.meta.url))],
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const resource = (ext) => bundle.outputFiles.find((f) => f.path.endsWith(ext)).text
  const { context, name, initial, title, master, root } = info
  const expected = await mediaKey(await openAsBlob(master.path), new AbortController().signal)
  const payload = JSON.stringify({ context, name, title, initial, expected }).replaceAll('<', '\\u003c')
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src blob:">
  <title>OneOnSet · 成片验收</title><style>
  body{background:#14151b;color:#eceff3;font:15px/1.6 system-ui;margin:0;color-scheme:dark}
  #root{max-width:1080px;margin:auto;padding:clamp(12px,3vw,36px)}
  #root>header,#root>footer{padding:14px 0;color:#b8bdc6}
  #root>header{border-bottom:1px solid #3e404c}
  #root>header>span{color:#b7e274;font-weight:600}
  h1{font-size:clamp(21px,3vw,32px);margin:4px 0;color:#f3f5f7}
  #root>header label,#root>header button{display:inline-block;background:#2b2e37;border:1px solid #444754;border-radius:8px;padding:7px 14px;margin:0 10px 4px 0;font:inherit;cursor:pointer}
  #root>header label:focus-within{outline:2px solid #b7e274}
  input[type=file]{position:absolute;width:1px;height:1px;opacity:0}
  ${resource('.css')}</style>
  <div id="root"></div><script type="application/json" id="data">${payload}</script>
  <script>${resource('.js').replaceAll('</script', '<\\/script')}</script></html>`
  const folder = await checkedPath(root.slice(0, -1), true)
  const dest = join(folder.path, 'review-' + hash(html).slice(0, 16) + '.html')
  try {
    await writeFile(dest, html, { flag: 'wx' })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    const old = await checkedPath(root + 'review-' + hash(html).slice(0, 16) + '.html')
    check(
      old.size === Buffer.byteLength(html) && (await readFile(old.path, 'utf8')) === html,
      '同名审片页不符，保留原件。',
    )
  }
  return dest
}

try {
  const [key, option, ...others] = process.argv.slice(2)
  check(
    id(key) && !others.length && [undefined, '--player', '--final'].includes(option),
    '用法 node scripts/director-audit.mjs 项目目录名 [--player 或 --final]',
  )
  const info = await load(key)
  const status = reviewStatus(info.context, info.initial)
  const result = {
    title: info.title,
    sha256: info.context.key,
    layout: info.context.layout,
    record: info.root + info.name,
    ...(option === '--player' ? { player: await player(info) } : {}),
    ...status,
    delivery: status.state === 'pass' ? '通过，可使用已核对的同一文件' : '仅供试剪，未通过定稿校验',
  }
  console.log(JSON.stringify(result, null, 2))
  if (option === '--final' && status.state !== 'pass') process.exitCode = 2
} catch (e) {
  console.error(e.code === 'ENOENT' ? '缺少交接、草稿、回执或媒体文件，请先核对项目。' : e.message)
  process.exitCode = 1
}
