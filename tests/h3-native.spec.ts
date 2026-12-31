import { expect, test } from '@playwright/test'
import { buildSync } from 'esbuild'
import { testVideo } from './videoFixture.ts'
import { wav } from '../src/voiceTurns.ts'

// Exercise the real browser implementation including Blob, Web Audio and
// the local-run callbacks. No remote model, credentials or GPU is required.
const bundle = buildSync({
  stdin: {
    contents: `
    import {perform} from './src/generate.ts'
    import {makeProject} from './src/project.ts'
    import {h3Dialogue} from './src/h3Dialogue.ts'
    export async function run(frame,allow,prior){
      const s={id:'shot1',scene:'门口',characters:['许明'],description:'许明开口，随后双唇闭合。',camera:'近景',
        voiceMode:'auto',dialogue:'许明：慢走。',expectation:'轻声开口，目光留在门口。',voiceDirection:'自然，轻声',
        firstFrame:frame,seconds:3,videoPrompt:'He speaks briefly and closes his lips.',
        blocking:{source:'慢走。',entry:'低头',exit:'目送',tempo:'natural',beats:[{kind:'speak',at:.55,until:1.5}]}}
      const approved=new Blob(['approved'],{type:'video/mp4'})
      if(prior) Object.assign(s,{video:approved,videoSource:'comfyui',takeState:'approved'})
      const project=makeProject({title:'门外',prompt:'练习',audience:'',agents:{director:'demo'},style:{name:'真人写实',prompt:''},
        ratio:'16:9',references:[],episodes:[{title:'门外',outline:'',body:'许明：慢走。',shots:[s]}]})
      project.assets=[{id:'cast',kind:'character',name:'许明',variant:'常服',description:'成年男性',episodes:[1]}]
      project.mediaAgents.video={provider:'comfyui',model:'minimax-h3-i2v-int8',resolution:'480p'}
      const voice=h3Dialogue(project,s,{ready:true,h3Native:true,h3Audio:true})
      const runs=[]
      const updated=await perform(project,{action:'video',index:0,id:s.id,label:'第一镜',durable:true,
        localSeed:24,...voice,autoRework:allow,vision:false,autoTiming:false,frameCheck:false},'',new AbortController().signal,{
        onLocalRun:t=>runs.push({id:t.pendingRun.id,attempt:t.pendingRun.attempt,parent:t.pendingRun.parent,hasGuide:!!t.pendingRun.pendingGuide?.audio})
      })
      const shot=updated.episodes[0].shots[0]
      return {runs,kept:shot.video===approved,trial:shot.nativeTrial?.renderRun?.id,history:shot.takeHistory,route:shot.voiceTake?.plan.route,previous:shot.alternative?.voiceTake?.plan.route,
        fault:shot.voiceTake?.fault,warning:shot.voiceTake?.warning,guideBytes:shot.dubbing?.audio?.size,
        priorVideo:shot.alternative?.video?.size,cast:updated.characterVoices}
    }`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'browser',
  write: false,
  format: 'iife',
  globalName: 'BrowserTake',
  logLevel: 'silent',
}).outputFiles[0].text

for (const [auto, prior] of [
  [true, false],
  [false, false],
  [true, true],
] as const)
  test(
    'H3 原生缺轨' +
      (prior
        ? '保留旧通过版、原生版和引导候选'
        : auto
          ? '只用同一种子退回一次，保留原生试拍'
          : '关闭返工后只保留待处理原片'),
    async ({ page }) => {
      const { frame, video } = testVideo()
      const pcm = new Int16Array(24000)
      pcm.fill(2300, 2400, 20400)
      const voice = 'data:audio/wav;base64,' + Buffer.from(await wav(pcm).arrayBuffer()).toString('base64')
      const requests: {
        h3Native?: boolean
        h3Speech?: string
        prompt: string
        localRun: { id: string; seed: number }
      }[] = []
      const spoken: string[] = []
      const unexpected: string[] = []
      await page.route('**/*', async (route) => {
        const req = route.request()
        const path = new URL(req.url()).pathname
        const send = (value: unknown) => route.fulfill({ json: { value } })
        if (path === '/voice-test')
          return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>H3</title>' })
        if (path === '/api/video') {
          requests.push(req.postDataJSON())
          return send(video) // Intentionally silent WebM forces the technical fallback.
        }
        if (path === '/api/local-video-status')
          return send({ recipe: { h3Native: !!requests.at(-1)?.h3Native, inputs: {} } })
        if (path === '/api/sound') {
          spoken.push(req.postDataJSON().text)
          return send(voice)
        }
        unexpected.push(path)
        return route.abort()
      })
      await page.goto('/voice-test')
      await page.addScriptTag({ content: bundle })
      const result = await page.evaluate(
        ([image, retry, protectedTake]) =>
          (
            window as unknown as {
              BrowserTake: {
                run: (
                  frame: string,
                  retry: boolean,
                  prior: boolean,
                ) => Promise<{
                  runs: { id: string; attempt: number; parent?: string; hasGuide: boolean }[]
                  kept: boolean
                  trial?: string
                  history: unknown[]
                  route: string
                  previous?: string
                  fault?: string
                  warning?: string
                  guideBytes?: number
                  priorVideo?: number
                  cast?: unknown
                }>
              }
            }
          ).BrowserTake.run(image, retry, protectedTake),
        [frame, auto, prior] as const,
      )
      expect(unexpected).toEqual([])
      expect(requests, JSON.stringify(result)).toHaveLength(auto ? 2 : 1)
      expect(requests[0].h3Native).toBe(true)
      expect(requests[0].h3Speech).toBeUndefined()
      expect(requests[0].prompt).toContain('慢走。')
      expect(result.history).toHaveLength(requests.length)
      expect(result.cast).toBeUndefined()
      if (auto) {
        expect(spoken).toEqual(['慢走。'])
        expect(requests[1].h3Native).toBeUndefined()
        expect(requests[1].h3Speech).toBeTruthy()
        expect(requests[1].localRun.seed).toBe(requests[0].localRun.seed)
        expect(result.runs[1]).toMatchObject({ parent: result.runs[0].id, attempt: 1, hasGuide: true })
        expect(result.priorVideo).toBeGreaterThan(0)
        if (prior) {
          expect(result.kept).toBe(true)
          expect(result.trial).toBe(result.runs[0].id)
          expect(result.previous).toBe('guided')
        } else {
          expect(result.previous).toBe('native')
          expect(result.route).toBe('guided')
          expect(result.guideBytes).toBeGreaterThan(0)
        }
      } else {
        expect(spoken).toEqual([])
        expect(result.fault).toContain('缺少音轨')
        expect(result.route).toBe('native')
      }
    },
  )

test('盲听先写下实听对白，主动对照后才能看到原句，改写后再次隐藏', async ({ page }) => {
  const code = buildSync({
    stdin: {
      contents: `
      import {useState} from 'react'
      import {createRoot} from 'react-dom/client'
      import {VoiceCheck} from './src/VoiceCheck.tsx'
      function Check(){
        const [v,change]=useState({heard:''})
        const [done,finish]=useState(false)
        return <><button onClick={()=>finish(true)}>完成回放</button>
          <VoiceCheck value={v} change={change} reveal={done} disabled={false}
            plan={{route:'native',speakers:['许明'],words:'明天见。'}} /></>
      }
      createRoot(document.getElementById('root')).render(<Check/>)
    `,
      loader: 'tsx',
      resolveDir: process.cwd(),
    },
    jsx: 'automatic',
    bundle: true,
    platform: 'browser',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: code })
  const check = page.getByRole('button', { name: '核对原句' })
  const heard = page.getByRole('textbox')
  const answer = page.getByText('H3 原生对白 · 许明', { exact: false })
  await heard.fill('明')
  await expect(check).toBeDisabled()
  await page.getByRole('button', { name: '完成回放' }).click()
  await expect(answer).toHaveCount(0)
  await heard.fill('明天见')
  await expect(answer).toHaveCount(0)
  await check.click()
  await expect(answer).toContainText('明天见。')
  await heard.fill('明天')
  await expect(answer).toHaveCount(0)
})
