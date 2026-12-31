// Read-only, run from the OneOnSet checkout. No MCP, rendering or workspace writes.
import { createHash } from 'node:crypto'
import { createReadStream, openAsBlob } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { posix } from 'node:path'
import { check, checkedPath, json, keyPattern, label } from './director-files.mjs'
import { inspectFinalCut } from '../src/finalCutInfo.ts'
import { parseTimecode, timecode } from '../src/review.ts'

const digest = /^[a-f0-9]{64}$/
const integer = (value) => Number.isSafeInteger(value) && value >= 0
async function hash(path) {
  const h = createHash('sha256')
  for await (const b of createReadStream(path)) h.update(b)
  return h.digest('hex')
}
export async function verified(key, entry, ext) {
  check(
    entry &&
      label(entry.path) &&
      (entry.path.startsWith('.local/' + key + '/') || entry.path.startsWith('release/')) &&
      ext.includes(posix.extname(entry.path)) &&
      digest.test(entry.sha256),
    '文件路径、类型或摘要不符。',
  )
  const file = await checkedPath(entry.path)
  check((await hash(file.path)) === entry.sha256, '版本已变化，旧记录仅供参考。请先核对当前剪辑。')
  return file
}

export async function handoff(key) {
  check(keyPattern.test(key), '请提供项目目录名。')
  const data = await json(await checkedPath('.local/' + key + '/导演交接.json'))
  check(data?.v === 1 && [data.title, data.version, data.scope, data.next].every(label))
  for (const field of ['kept', 'notes', 'open']) {
    if (data[field] !== undefined) check(Array.isArray(data[field]) && data[field].every(label))
  }
  return data
}
async function list() {
  const root = await checkedPath('.local', true).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  const entries = root ? await readdir(root.path, { withFileTypes: true }) : []
  let found = 0
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !keyPattern.test(entry.name)) continue
    try {
      const { title, version } = await handoff(entry.name)
      console.log(entry.name + '  ' + title + ' · ' + version)
      found++
    } catch (e) {
      if (e.code !== 'ENOENT') console.error(entry.name + ' 的交接无法读取，请单独核对。')
    }
  }
  if (!found) console.log('暂无可用交接。请核对项目、剧本和当前定稿。')
}

// Standalone renders have used two different edit lists. In a shot list
// first is an output frame, in a source list it is an input frame.
function editRows(rows) {
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= 5000, '剪辑表无效。')
  const preview = rows[0]?.shot !== undefined
  return rows.map((row) => {
    check(row && !Array.isArray(row) && (row.shot !== undefined) === preview, '剪辑表混用了不同的帧定义。')
    if (preview) {
      check(label(row.shot) && integer(row.offset) && row.start === undefined, '镜号或底片入点无效。')
      return { name: row.shot, start: row.first, end: row.end, offset: row.offset, source: row }
    }
    check(
      label(row.key) && label(row.src) && integer(row.first) && integer(row.count),
      '素材或底片入点无效。',
    )
    return {
      name: row.key + (row.key === row.src ? '' : '（素材 ' + row.src + '）'),
      start: row.start,
      end: row.start + row.count,
      offset: row.first,
    }
  })
}

async function packageRows(file, fps) {
  const blob = await openAsBlob(file.path)
  check(blob.size > 12, '定稿头部不完整。')
  const bytes = new DataView(await blob.slice(0, 12).arrayBuffer()).getUint32(8, true)
  check(bytes > 0 && bytes <= 2 * 1024 ** 2 && bytes + 12 < blob.size, '定稿头部无效。')
  const { sourceId } = JSON.parse(await blob.slice(12, 12 + bytes).text())
  const info = await inspectFinalCut(blob, sourceId)
  check(info.frameRate === fps, '定稿帧率不一致。')
  let seconds = 0,
    end = 0
  return info.inventory.clips.map((clip) => {
    const start = end
    seconds += clip.seconds
    end = Math.round(seconds * fps)
    return { name: clip.name, start, end }
  })
}

export async function timeline(key, map) {
  const { fps, frames } = map
  check(
    integer(fps) && fps > 0 && fps <= 120 && integer(frames) && frames > 0 && frames <= fps * 86400,
    '时间线参数无效。',
  )
  const file = await verified(key, map, ['.json', '.muxucut'])
  const packed = map.path.endsWith('.muxucut')
  const cuts = packed ? await packageRows(file, fps) : editRows(await json(file, 2 * 1024 ** 2))
  check(
    cuts.every(
      ({ name, start, end, offset }, i) =>
        label(name) &&
        start === (i ? cuts[i - 1].end : 0) &&
        integer(end) &&
        end > start &&
        (offset === undefined || integer(offset + (end - start))),
    ) && cuts.at(-1).end === frames,
    '镜头断档、重叠或总帧数不符。',
  )
  return { cuts, packed }
}

async function sourceDetail(key, map, cut) {
  const row = cut.source
  if (!row?.sha256 || !keyPattern.test(row.shot) || !map.path.startsWith('.local/' + key + '/')) return ''
  const stem = posix.dirname(map.path) + '/' + row.shot
  try {
    const receipt = await json(await checkedPath(stem + '.receipt.json'), 2 * 1024 ** 2)
    const { frames, fps } = receipt.settings
    const used = cut.end - cut.start
    check(
      receipt.state === 'done' &&
        receipt.recipe?.outputHash === row.sha256 &&
        fps === map.fps &&
        integer(frames) &&
        cut.offset + used <= frames,
    )
    await verified(key, { path: stem + '.mp4', sha256: row.sha256 }, ['.mp4'])
    return '，剪入 ' + used + '/' + frames + ' 帧，尾部未用 ' + (frames - cut.offset - used) + ' 帧'
  } catch {
    return '，底片或回执待重核'
  }
}

async function show(key, at) {
  const data = await handoff(key)
  console.log(data.title + ' · ' + data.version)
  console.log('上次约定  ' + data.scope)
  console.log('交接只作线索。以当前用户要求为准，不代表授权或已验收。')
  for (const kept of data.kept ?? []) console.log('保留  ' + kept)
  const map = data.timeline
  if (data.media) await verified(key, data.media, ['.mp4', '.mov', '.webm'])
  const plan = map ? await timeline(key, map) : undefined
  if (data.media) console.log('画面文件  ' + data.media.path + ' （摘要相符）')
  if (plan) {
    const { cuts, packed } = plan
    const { frames, fps } = map
    console.log((packed ? '定稿工程按镜长推算  ' : '入选剪辑表  ') + map.path)
    console.log(
      cuts.length + ' 镜 · ' + fps + ' fps · ' + frames + ' 帧 · ' + timecode((frames * 1000) / fps),
    )
    if (at !== undefined) {
      const ms = parseTimecode(at)
      check(ms !== undefined, '时间格式示例 00:15.875。')
      const frame = Math.floor((ms * fps) / 1000)
      check(frame < frames, '时码已到片尾或超出范围。')
      const index = cuts.findIndex((c) => frame < c.end)
      // The first whole millisecond at or after the cut round-trips via --at.
      const stamp = (f) => timecode(Math.ceil((f * 1000) / fps))
      console.log(timecode(ms) + ' 落在输出帧 ' + frame + '，帧号从 0 起，区间含入点、不含出点。')
      for (let i = Math.max(0, index - 1); i <= Math.min(cuts.length - 1, index + 1); i++) {
        const c = cuts[i]
        const raw =
          c.offset === undefined ? '' : ' · 底片 [' + c.offset + ', ' + (c.offset + (c.end - c.start)) + ')'
        console.log(
          (i === index ? '当前' : i < index ? '前镜' : '后镜') +
            ' #' +
            (i + 1) +
            ' ' +
            c.name +
            '  ' +
            stamp(c.start) +
            '–' +
            stamp(c.end) +
            raw +
            (await sourceDetail(key, map, c)),
        )
      }
      if (!packed) console.log('未用帧只提示可回看范围，动作和声音要在实际成片中复核。')
    }
  } else check(at === undefined, '没有可用时间线，不能定位。')
  for (const x of data.notes ?? []) console.log('记录  ' + x)
  for (const x of data.open ?? []) console.log('待核  ' + x)
  if (data.audit)
    console.log('已关联验收任务。运行 node scripts/director-audit.mjs ' + key + '，重新验明版本和未解决项。')
  console.log('建议下一步  ' + data.next)
}
if (import.meta.main) {
  const [key, flag, at, ...extra] = process.argv.slice(2)
  try {
    if (key === '--list' && flag === undefined) await list()
    else {
      check(
        key &&
          keyPattern.test(key) &&
          (flag === undefined || (flag === '--at' && at !== undefined && !extra.length)),
        '用法  node scripts/director-brief.mjs --list 或 项目目录名 [--at 00:15.875]',
      )
      await show(key, at)
    }
  } catch (e) {
    console.error(
      e.code === 'ENOENT'
        ? '缺少交接或关联文件，请先核对项目与版本。'
        : e instanceof SyntaxError
          ? '工程头部格式无效。'
          : e.code
            ? '无法读取交接或关联文件。'
            : e.message,
    )
    process.exitCode = 1
  }
}
