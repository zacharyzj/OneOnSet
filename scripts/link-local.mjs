import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { detectH3Profile } from './h3-profile.ts'

if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) throw Error('请在 Windows 桌面用户下运行。')
const root = await realpath(new URL('../', import.meta.url))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
if (!['oneonset', 'jimeng-studio'].includes(pkg.name) || !/^[a-z]:[\\/]/i.test(root))
  throw Error('请选择本机磁盘上的 OneOnSet 组件目录。')
const local = join(root, '.local')
if (
  !existsSync(join(local, 'python311', 'Scripts', 'python.exe')) &&
  !existsSync(join(local, 'ComfyUI_windows_portable', 'python_embeded', 'python.exe')) &&
  !detectH3Profile()
) {
  throw Error(
    '请先运行 npm run comfy:setup 检查 MiniMax H3 或安装其他 OneOnSet 本机组件。' +
      '自行启动 H3 时无需登记，可在 ComfyUI Desktop 启动本机服务（8191、8188 或 8000），' +
      '再到 OneOnSet「模型接入」刷新状态。详见 docs/local-video-iterations.md。',
  )
}
// A Desktop-only H3 install needs a working directory for its isolated instance.
await mkdir(local, { recursive: true })
// The desktop app keeps pre-rename component registrations in this directory.
const target = join(process.env.LOCALAPPDATA, 'MuxuStudio')
await mkdir(target, { recursive: true })
const file = join(target, 'local-components.json')
const temp = file + '.' + randomUUID() + '.tmp'
await writeFile(temp, JSON.stringify({ format: 1, root }) + '\n', { flag: 'wx' })
await rename(temp, file)
console.log('已为当前 Windows 用户登记 OneOnSet 组件目录。重启桌面版即可使用。')
