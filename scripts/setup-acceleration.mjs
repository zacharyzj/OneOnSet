// Only fixed release assets. Extract verified archives into a new installation, never into the embedded Python.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, realpath, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = fileURLToPath(new URL('../', import.meta.url))
const home = join(root, '.local', 'acceleration')
const downloads = join(home, 'downloads')
const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const releases = { sdcpp: 'sd-400a530', tensorrt: 'trt-10.16.1.11' }
const files = {
  sdcpp: [
    {
      url: 'https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1352-400a530/sd-master-400a530-bin-win-cuda12-x64.zip',
      sha: '5418d1f04722f90dcbe6355371769899b677ada42e02af088ad62c6f86093b54',
      size: 469140199,
    },
    {
      url: 'https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1352-400a530/cudart-sd-bin-win-cu12-x64.zip',
      sha: 'fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d',
      size: 563452046,
    },
  ],
  tensorrt: [
    {
      url: 'https://pypi.nvidia.com/tensorrt-cu13-bindings/tensorrt_cu13_bindings-10.16.1.11-cp313-none-win_amd64.whl',
      sha: '44b44154027e5e9e39d74e14b453704af50ba774b3775704f6d40408c8457526',
      size: 964906,
    },
    {
      url: 'https://pypi.nvidia.com/tensorrt-cu13-libs/tensorrt_cu13_libs-10.16.1.11-py3-none-win_amd64.whl',
      sha: '96262c3e8c64a45abd29aa3482d99480fac6845bd420b6de125699bb1ae365ff',
      size: 1911173812,
    },
    {
      size: 212224,
      url: 'https://files.pythonhosted.org/packages/e1/8b/200088c6859d8221454825959df35b5244fa9bdf263fd0249ac5fb75e281/ml_dtypes-0.5.4-cp313-cp313-win_amd64.whl',
      sha: 'f21c9219ef48ca5ee78402d5cc831bd58ea27ce89beda894428bc67a52da5328',
    },
    {
      size: 16465567,
      url: 'https://files.pythonhosted.org/packages/69/67/c6d239afbcdbeb6805432969b908b5c9f700c96d332b34e3f99518d76caf/onnx-1.19.1-cp313-cp313-win_amd64.whl',
      sha: 'c3bc87e38b53554b1fc9ef7b275c81c6f5c93c90a91935bb0aa8d4d498a6d48e',
    },
    {
      size: 437118,
      url: 'https://files.pythonhosted.org/packages/55/75/bb9bc917d10e9ee13dee8607eb9ab963b7cf8be607c46e7862c748aa2af7/protobuf-6.33.5-cp310-abi3-win_amd64.whl',
      sha: '3093804752167bcab3998bec9f1048baae6e29505adaf1afd14a37bddede533c',
    },
  ],
}

function call(bin, args) {
  const child = spawnSync(bin, args, { windowsHide: true, cwd: root, stdio: 'inherit' })
  if (child.error) throw child.error
  if (child.status !== 0) throw Error('本机加速组件安装失败，请检查上方提示。')
}
async function verified(path, file) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size !== file.size) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex') === file.sha
}

async function prepare(file) {
  const name = file.url.split('/').at(-1)
  const path = join(downloads, name)
  if (!existsSync(path)) {
    const tmp = await mkdtemp(join(downloads, 'part-'))
    const part = join(tmp, name)
    call(join(system, 'curl.exe'), [
      '-q',
      '-fSL',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--retry',
      '3',
      '--connect-timeout',
      '30',
      '--max-time',
      '3600',
      '--max-filesize',
      String(file.size),
      '--output',
      part,
      file.url,
    ])
    if (!(await verified(part, file))) throw Error(name + ' 下载校验失败。')
    await rename(part, path)
  } else if (!(await verified(path, file))) throw Error(name + ' 本地校验失败，请先移走损坏的缓存。')
  return path
}

async function install(target) {
  const version = releases[target]
  const destination = join(home, version)
  const portable = join(root, '.local', 'ComfyUI_windows_portable')
  const python = join(portable, 'python_embeded', 'python.exe')
  if (target === 'tensorrt') {
    if (!existsSync(python)) throw Error('请先运行 npm run local:postprocess。')
    call(python, [
      '-I',
      '-B',
      '-c',
      'import sys; assert sys.version_info[:2] == (3,13) and sys.platform == "win32", "TensorRT needs Python 3.13 x64"',
    ])
  }
  if (!existsSync(destination)) {
    const dir = await mkdtemp(join(home, version + '-'))
    for (const file of files[target]) {
      const archive = await prepare(file)
      call(join(system, 'tar.exe'), ['-xf', archive, '-C', dir])
    }
    await writeFile(join(dir, 'oneonset.version'), version + '\n', { flag: 'wx' })
    // Large DLLs can remain open briefly after extraction on Windows.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(dir, destination)
        break
      } catch (error) {
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt >= 20 || existsSync(destination))
          throw error
        await delay(500)
      }
    }
  }
  if ((await realpath(destination)) !== destination) throw Error('请使用本机加速安装目录。')
  if (target === 'tensorrt') {
    call(python, ['-s', '-B', '-u', '-X', 'utf8', join(root, 'scripts', 'trt_post.py'), 'check'])
    if (!process.argv.includes('--runtime-only'))
      call(python, ['-s', '-B', '-u', '-X', 'utf8', join(root, 'scripts', 'trt_post.py'), 'build'])
  } else {
    if (process.argv.includes('--encoder')) {
      call(process.execPath, [join(root, 'scripts', 'setup-comfy.mjs'), 'sdcpp-encoder'])
    } else if (!existsSync(join(portable, 'ComfyUI', 'models', 'text_encoders', 'qwen_3_4b.safetensors'))) {
      console.log('使用 C++ 生图还需要约 8.04 GB 的 Qwen 编码器，按需运行 npm run local:sdcpp -- --encoder。')
    }
    // Launch is verified independently against bundled file hashes in the studio.
    console.log('已安装 stable-diffusion.cpp（CUDA 12），工作室将在首次使用时校验引擎。')
  }
}

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('本安装器仅支持 Windows x64。')
const target = process.argv[2] || 'all'
if (!['sdcpp', 'tensorrt', 'all'].includes(target)) throw Error('请选择 sdcpp、tensorrt 或 all。')
await mkdir(downloads, { recursive: true })
if ((await realpath(downloads)) !== resolve(downloads)) throw Error('请勿将加速目录链接到其他位置。')
for (const name of target === 'all' ? Object.keys(files) : [target]) await install(name)
