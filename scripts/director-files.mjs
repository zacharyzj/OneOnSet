import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const keyPattern = /^[\p{L}\p{N}_-]{1,96}$/u
export const label = (value) => typeof value === 'string' && value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value)
export function check(ok, reason = '交接记录格式无效，请核对 docs/director-handoff.md。') {
  if (!ok) throw Error(reason)
}

// A handoff is local project data. Resolve only named files and never follow
// a symlink/junction into another project or a mounted model directory.
export async function checkedPath(relative, dir = false) {
  check(label(relative), '路径无效。')
  let path = process.cwd()
  let stat
  for (const part of relative.split('/')) {
    check(part && !/[\\:*?"<>|]/.test(part) && !/[. ]$/.test(part), '路径无效。')
    path = join(path, part)
    stat = await lstat(path)
    check(!stat.isSymbolicLink(), '跳过软链接或目录联接。')
  }
  check(dir ? stat.isDirectory() : stat.isFile(), '文件类型不符。')
  return { path, size: stat.size }
}
export async function json(file, limit = 64 * 1024) {
  check(file.size <= limit, '文件过大，跳过读取。')
  try {
    return JSON.parse((await readFile(file.path, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    throw Error('无法读取 JSON，请核对格式与编码。')
  }
}
