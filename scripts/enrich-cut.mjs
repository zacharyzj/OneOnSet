import { openAsBlob } from 'node:fs'
import { lstat, readdir, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { enrichCut } from '../src/enrichCut.ts'
import { acceptsReceipt } from '../src/matchReceipts.ts'

async function run(input, root, output) {
  if (
    !input ||
    !root ||
    !output ||
    ![input, output].every((f) => /\.muxucut$/i.test(f)) ||
    resolve(input) === resolve(output)
  )
    throw Error('用法　node scripts/enrich-cut.mjs 旧定稿.muxucut 单集回执目录 新定稿.muxucut')
  if (!(await lstat(root)).isDirectory() || !(await lstat(input)).isFile())
    throw Error('请选择普通目录及定稿文件，跳过符号链接。')
  const files = []
  for (const folder of ['', 'clips', 'shots', 'frames']) {
    const dir = join(root, folder)
    // fs/promises.lstat rejects on ENOENT, including on supported Node 22.
    try {
      if (!(await lstat(dir)).isDirectory()) continue
    } catch (error) {
      if (folder && error.code === 'ENOENT') continue
      throw error
    }
    for (const f of await readdir(dir, { withFileTypes: true })) {
      const path = folder ? folder + '/' + f.name : f.name
      if (!f.isFile() || !acceptsReceipt(path)) continue
      if (files.length >= 1600) throw Error('请只选择一集的回执。')
      files.push({ path, data: await openAsBlob(join(dir, f.name)) })
    }
  }
  const { file, shots, matched, tails, edits } = await enrichCut(
    await openAsBlob(input),
    files,
    new AbortController().signal,
  )
  const handle = await open(output, 'wx')
  try {
    await pipeline(file.stream(), handle.createWriteStream())
  } finally {
    await handle.close()
  }
  console.log(
    '生成参数 ' + matched + '/' + shots + ' 镜，裁切记录 ' + edits + ' 镜，独立尾帧 ' + tails + ' 张。',
  )
  console.log('已另存到 ' + output)
}
run(...process.argv.slice(2)).catch((e) => {
  console.error(e.code === 'EEXIST' ? '输出文件已存在，请指定新文件名。' : e.message)
  process.exitCode = 1
})
