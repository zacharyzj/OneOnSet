import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { detectH3Profile } from '../scripts/h3-profile.ts'
import { componentRoot } from './component-root.ts'
import { comfyEnvironment } from './comfy-service.ts'
import { ComfyMemory } from './comfy-memory.ts'

export const h3Port = 8191
let managed: ChildProcess | undefined
let memory = new ComfyMemory()

export function markManagedH3(port: number) {
  if (isManagedH3(port)) memory.used()
}

export function isManagedH3(port: number) {
  return !!managed?.pid && managed.exitCode === null && !managed.killed && port === h3Port
}

// Only the existing default Comfy Desktop installation is eligible for
// launching. Never accept a path to Python, YAML, model or node from HTTP.
export function h3Profile() {
  return componentRoot ? detectH3Profile() : undefined
}

export function h3Args(config: string, root: string) {
  return [
    '-s',
    '-B',
    '-u',
    'main.py',
    '--listen',
    '127.0.0.1',
    '--port',
    String(h3Port),
    '--offline',
    '--disable-auto-launch',
    '--disable-assets',
    '--disable-all-custom-nodes',
    '--disable-metadata',
    '--extra-model-paths-config',
    config,
    '--user-directory',
    join(root, 'user'),
    '--input-directory',
    join(root, 'input'),
    '--output-directory',
    join(root, 'output'),
    '--temp-directory',
    join(root, 'scratch'),
    '--database-url',
    'sqlite:///:memory:',
  ]
}

export function launchH3() {
  if (managed) return managed
  const profile = h3Profile()
  if (!profile) throw Error('未找到完整的 Comfy Desktop、MiniMax H3 节点和 INT8 Turbo 权重。')
  const root = join(componentRoot!, '.local', 'comfy-instance-' + h3Port)
  for (const kind of ['', 'user', 'input', 'output', 'scratch']) {
    const path = join(root, kind)
    mkdirSync(path, { recursive: true })
    if (!lstatSync(path).isDirectory()) throw Error('H3 独立实例目录不能是链接。')
  }
  const log = openSync(join(root, 'comfy.log'), 'a')
  try {
    const child = spawn(profile.python, h3Args(profile.config, root), {
      cwd: profile.cwd,
      env: comfyEnvironment(),
      windowsHide: true,
      stdio: ['ignore', log, log],
    })
    managed = child
    memory = new ComfyMemory()
    function close() {
      if (managed === child) managed = undefined
    }
    child.once('error', close)
    child.once('close', close)
    return child
  } finally {
    closeSync(log)
  }
}

// This service has a separate allocator. Release idle H3 weights before
// starting the next Wan, image or audio task in another process.
export async function releaseManagedH3() {
  if (!managed?.pid || managed.exitCode !== null) return
  await memory.release(h3Port)
}

// Never stop a pre-existing Desktop service or a service on another port.
process.once('exit', () => {
  managed?.kill()
})
