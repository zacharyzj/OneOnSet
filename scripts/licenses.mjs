import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = (dir, file) => readFile(join(dir, file), 'utf8')

export async function licenses(...additional) {
  const { packages } = JSON.parse(await read(root, 'package-lock.json'))
  const notices = [
    'OneOnSet · 一人片场 · 第三方软件声明',
    `Node.js ${process.version}\n\n${await read(dirname(process.execPath), 'LICENSE')}`,
    ...additional,
  ]
  for (const [path, info] of Object.entries(packages)) {
    // Vite's browser build excludes type declarations and optional native Node bindings.
    if (!path || info.dev || info.devOptional || info.optional || path.includes('node_modules/@types/'))
      continue
    const dir = join(root, path)
    const { name, version, license, repository } = JSON.parse(await read(dir, 'package.json'))
    const files = (await readdir(dir)).filter((f) => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(f)).sort()
    const texts = await Promise.all(files.map((f) => read(dir, f)))
    // A few v3 packages omit the repository-wide Apache license from the npm tarball.
    if (
      !texts.length &&
      name.startsWith('@aws-sdk/') &&
      license === 'Apache-2.0' &&
      repository?.url === 'https://github.com/aws/aws-sdk-js-v3.git'
    )
      texts.push(await read(root, 'node_modules/@aws-sdk/client-s3/LICENSE'))
    // The 6.0.0 npm tarball omits the upstream notices. Keep the exact version's text.
    // https://github.com/lddubeau/saxes/blob/v6.0.0/LICENSE
    if (name === 'saxes' && version === '6.0.0' && !texts.length)
      texts.push(await read(root, 'docs/saxes-LICENSE.txt'))
    if (name === 'isarray' && !texts.length)
      texts.push((await read(dir, 'README.md')).split(/^## License\s*$/m)[1])
    if (name === 'pako') texts.push((await read(dir, 'lib/zlib/inflate.js')).match(/(?:^\/\/.*\r?\n)+/m)?.[0])
    if (name === 'pdfjs-dist') texts.push(await read(dir, 'cmaps/LICENSE'))
    if (!texts.length || texts.some((t) => !t?.trim())) throw new Error(`无法读取 ${name} 的许可声明`)
    notices.push(`${name} ${version}\n\n${texts.join('\n\n')}`)
  }
  return notices.join('\n\n------------------------------------------------------------\n\n')
}
