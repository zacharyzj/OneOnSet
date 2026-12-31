import test from 'node:test'
import assert from 'node:assert/strict'
import { makeProject, presets } from '../src/project.ts'
import type { ArchiveProject } from '../src/store.ts'
import {
  archiveProject,
  restoreVersion,
  receipt,
  attachments,
  downloadFile,
  versionKeys,
  sha256,
  type ArchiveTarget,
} from '../src/archiveFormat.ts'
import { attachmentPath } from '../src/archiveValidation.ts'
import { blockBytes, chunkName, objectHash } from '../src/archiveProtocol.ts'

const signal = new AbortController().signal
const pass = () => {}
function project(): ArchiveProject {
  const video = new Blob(['test-video'], { type: 'video/mp4' })
  const frame = new Blob(['still'], { type: 'image/jpeg' })
  const p: ArchiveProject = makeProject({
    title: '暮色海岸',
    prompt: '日落',
    audience: '',
    style: presets[0],
    ratio: '9:16',
    references: [],
    agents: { writer: 'demo', analyst: 'demo', director: 'demo' },
    episodes: [{ title: '开场', outline: '', body: '海边', shots: [] }],
  })
  p.episodes[0].shots = [
    {
      id: 'shot-1',
      scene: '海边',
      description: '潮汐',
      characters: [],
      camera: '俯拍',
      dialogue: '',
      seconds: 3,
      video,
      firstFrame: frame,
      lastApproved: { video },
      nativeTrial: { video },
      alternative: { video: new Blob(['test-video'], { type: 'video/mp4' }) },
    },
  ]
  p.assets = [
    { id: 'a', kind: 'scene', episodes: [1], name: '海', variant: '', description: '', image: frame },
  ]
  p.characterVoices = {
    云: {
      kind: 'reference',
      authorized: true,
      text: '海',
      id: 'voice',
      audio: new File(['waves'], 'voice.wav', { type: 'audio/wav', lastModified: 10 }),
    },
  }
  p.references = [{ type: 'image', name: '参考图', data: 'data:image/png;base64,AA==' }]
  return p
}
function target() {
  const content = new Map<string, Blob>()
  const writes: string[] = []
  const reads: string[] = []
  const dest: ArchiveTarget = {
    cloud: true,
    label: 'TEST',
    list: async () => [...content.keys()],
    read: async (k) => {
      reads.push(k)
      const b = content.get(k)
      if (!b) throw Error('missing')
      return b
    },
    write: async (k, b) => {
      assert.equal(await sha256(b), objectHash(k))
      writes.push(k)
      content.set(k, b)
    },
  }
  return { content, writes, reads, dest }
}
test('archive preserves nested media, durations, stills, voices, scripts and versions; extras are lazy', async () => {
  const { content, writes, reads, dest } = target()
  const source = project()
  const extras = [{ path: '原片/海.wav', data: new Blob(['external']) }]
  const a = await archiveProject(dest, source, extras, '初剪', signal, pass)
  assert.equal(writes.at(-1), a.key)
  assert.ok(a.reused >= 10)
  assert.equal((await receipt(dest, a.key, signal)).info.note, '初剪')
  source.episodes[0].body = '改稿'
  const oldCount = writes.length
  const b = await archiveProject(dest, source, extras, '二剪', signal, pass)
  assert.equal(b.info.bytes, a.info.bytes)
  assert.equal(writes.length - oldCount, 2)
  assert.equal((await versionKeys(dest, signal)).length, 2)
  const [file] = await attachments(dest, b.key, signal)
  const external = 'b-' + file.hashes[0] + '.bin'
  reads.length = 0
  const p = await restoreVersion(dest, a.key, signal, pass)
  assert.equal(reads.includes(external), false)
  assert.equal(p.episodes[0].body, '海边')
  assert.equal(p.episodes[0].shots[0].alternative?.video?.type, 'video/mp4')
  assert.equal(await p.episodes[0].shots[0].lastApproved?.video?.text(), 'test-video')
  assert.equal(await p.episodes[0].shots[0].nativeTrial?.video?.text(), 'test-video')
  assert.equal(p.episodes[0].shots[0].firstFrame, p.assets[0].image)
  assert.equal(p.versions.length, 1)
  assert.equal(p.references[0].data, source.references[0].data)
  const v = p.characterVoices!.云
  assert.ok(
    v.kind === 'reference' &&
      v.audio instanceof File &&
      v.audio.name === 'voice.wav' &&
      v.audio.lastModified === 10,
  )
  assert.equal(await (await downloadFile(dest, file, signal)).text(), 'external')
  content.delete(external)
  await assert.rejects(restoreVersion(dest, b.key, signal, pass, true), /missing/)
})
test('a cancelled multipart transfer is invisible, resumes at checked blocks, and rejects corruption', async () => {
  const { content, dest } = target()
  const src = project()
  const part = new Uint8Array(blockBytes + 123)
  part[part.length - 1] = 48
  const files = [{ path: 'shot.mp4', data: new Blob([part]) }]
  const controller = new AbortController()
  await assert.rejects(
    archiveProject(dest, src, files, '', controller.signal, (p) => {
      if (p.done > blockBytes) controller.abort()
    }),
  )
  assert.deepEqual(await versionKeys(dest, signal), [])
  const retry = await archiveProject(dest, src, files, '', signal, pass)
  assert.ok(retry.reused >= blockBytes)
  const [file] = await attachments(dest, retry.key, signal)
  assert.equal(file.hashes.length, 2)
  assert.equal(await sha256(await downloadFile(dest, file, signal)), await sha256(files[0].data))
  const first = [...content.keys()].find((k) => chunkName.test(k))!
  content.set(first, new Blob(['bad']))
  await assert.rejects(restoreVersion(dest, retry.key, signal, pass), /校验失败/)
  await assert.rejects(archiveProject(dest, src, files, '', signal, pass), /校验失败/)
  assert.deepEqual(await versionKeys(dest, signal), [retry.key])
  content.set(retry.key, new Blob(['{}']))
  await assert.rejects(receipt(dest, retry.key, signal), /校验失败/)
})
test('untrusted paths, forged keys, invalid records and stale credentials are never imported', async () => {
  for (const x of [
    '../x.mp4',
    'foo\\a.jpg',
    'C:/file.png',
    'x//z.jpg',
    'venv/a.md',
    'file.exe',
    'lpt1.txt',
    '.env',
    'a/.git/file.mp4',
  ])
    assert.throws(() => attachmentPath(x))
  assert.throws(() => objectHash('../x'))
  const { dest, content } = target()
  const src = project()
  const hidden = Object.assign(src, {
    apiKey: 'private-key',
    clientSecret: 'private-secret',
    workflowLedger: { jobs: [] },
  })
  await archiveProject(dest, hidden, [], '', signal, pass)
  for (const blob of content.values())
    assert.doesNotMatch(await blob.text(), /private-key|private-secret|workflowLedger/)
  Object.assign(src, { episodes: [{ title: 'damaged' }] })
  await assert.rejects(archiveProject(dest, src, [], '', signal, pass))
})
