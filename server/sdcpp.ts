import {mkdir,mkdtemp,lstat,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {componentRoot} from './component-root.ts'
import {releaseManagedModels} from './comfy-service.ts'
import {releaseManagedH3} from './h3-service.ts'
import {sdInstalled,sdMemory,invokeSd,trtStatus,type GPUInfo} from './sdcpp-runtime.ts'
import {hasSdWeights,sdPlan,sdBudget,sdCompatible,sdLabels,type SdInput,type SdModel} from './sdcpp-workflow.ts'
import {sdVersion} from './sdcpp-pins.ts'
import type {Observer} from './local-video.ts'
import type {ComfyPreferences,ComfyProfile} from '../src/comfyPerformance.ts'
import {wanModel,wan14Model} from '../src/media.ts'
import type {ComfyModelStatus,ComfyStatus} from '../src/types.ts'

type Plan=ReturnType<typeof sdPlan>
let last:string|undefined
const unavailable='本机 C++ 引擎不可用，请运行 npm run local:sdcpp 并检查本机模型。'
const limited='本机内存或显存余量不足，请先释放模型缓存。'
const canUse=(gpu:GPUInfo,id:SdModel,profile:ComfyProfile)=>{
  try {
    const {vram,ram}=sdBudget(gpu,profile)
    if(id===wan14Model.id)return vram>=7&&ram>=12
    if(id===wanModel.id)return vram>=6&&ram>=10
    return vram>=5&&ram>=6
  }catch{return false}
}

// Automatic policy is intentionally conservative. Prefer warmed, matching
// ComfyUI workflows and the original sampler when they are available.
export function useCpp(pref:ComfyPreferences,id:SdModel,comfy:boolean,gpu:GPUInfo|undefined){
  if(!gpu||!Object.hasOwn(sdLabels,id)||pref.localEngine==='comfy'||!canUse(gpu,id,pref.comfyProfile??'balanced'))return false
  return pref.localEngine==='sdcpp'||!comfy
}

export async function accelerationStatus(comfy:ComfyStatus,pref:ComfyPreferences){
  const ok=await sdInstalled()
  const gpu=ok?await sdMemory():undefined
  const ids=(Object.keys(sdLabels) as SdModel[]).filter(id=>gpu&&hasSdWeights(id))
  const names=ids.map(id=>sdLabels[id]).join('、')
  const detail=!ok?'在组件目录运行 npm run local:sdcpp 安装。':!gpu?'未检测到可用的 NVIDIA 显卡。':
    !ids.length?'未找到兼容的本机权重。':'可用 · '+names+'。S2V、H3 和尾帧引导保留 ComfyUI。'
  const state={sdcpp:{ready:!!ids.length,detail},tensorrt:trtStatus(),last}
  const result:ComfyStatus={...comfy,images:{...comfy.images},videos:{...comfy.videos}}
  const select=(id:SdModel,current:ComfyModelStatus|undefined)=>{
    if(!useCpp(pref,id,!!current?.ready,gpu))return current
    return {...current,ready:true,engine:'sdcpp' as const,detail:'stable-diffusion.cpp · CUDA · '+sdLabels[id]}
  }
  for(const id of ids){
    if(id===wan14Model.id||id===wanModel.id){
      result.videos![id]=select(id,comfy.videos?.[id])
      if(id===wan14Model.id&&hasSdWeights(id,true))result.lightx2v=select(id,comfy.lightx2v)
    }else result.images![id]=select(id,comfy.images?.[id])
  }
  return {state,comfy:result}
}

function checkedRef(frame:Plan['refs'][number]){
  if(!/^image\/(png|jpeg|webp)$/.test(frame.mime_type)||!frame.data||frame.data.length>16*1024*1024||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.data))throw Error('请使用有效的 PNG、JPEG 或 WebP 图片。')
  return Buffer.from(frame.data,'base64')
}

export async function runSd(plan:Plan,signal:AbortSignal,observer?:Observer){
  signal.throwIfAborted()
  const dir=join(componentRoot,'.local','jobs')
  await mkdir(dir,{recursive:true})
  if(await realpath(dir)!==dir)throw Error('本机任务目录无效。')
  const job=await mkdtemp(join(dir,'sdcpp-'))
  try {
    const {recipe,refs,image}=plan
    const {w,h,sw,sh,frames,fps}=recipe
    const mediaArgs=[fps,sw,sh,w,h].map(String)
    for(const [index,ref] of refs.entries())
      await writeFile(join(job,'source'+index),checkedRef(ref),{flag:'wx'})
    if(refs.length)await invokeSd('prepare',[String(refs.length),...mediaArgs],job,signal)
    await writeFile(join(job,'prompt.txt'),plan.prompt,{flag:'wx'})
    if(!image)await writeFile(join(job,'negative.txt'),plan.negative,{flag:'wx'})
    signal.throwIfAborted()
    observer?.local?.(recipe,{engine:'sdcpp',engineVersion:sdVersion,sampler:recipe.sampler,steps:recipe.steps})
    await invokeSd('generate',plan.args,job,signal)
    if(!image)await invokeSd('encode',[String(frames),...mediaArgs],job,signal)
    const output=join(job,image?'output.png':'output.mp4')
    const st=await lstat(output)
    if(!st.isFile()||st.size<64||st.size>128*1024**2||await realpath(output)!==output)
      throw Error('C++ 引擎没有生成有效的本机文件。')
    const data=await readFile(output,{signal})
    if(image?data.toString('hex',0,8)!=='89504e470d0a1a0a'||data.readUInt32BE(16)!==w||data.readUInt32BE(20)!==h:
      data.toString('ascii',4,8)!=='ftyp')throw Error('C++ 引擎返回的格式或尺寸错误。')
    return data
  } finally {
    await rm(job,{recursive:true,force:true,maxRetries:4})
  }
}

export async function alternative(input:SdInput,seed:number,pref:ComfyPreferences|undefined,comfy:boolean,signal:AbortSignal,observer?:Observer){
  if(!pref?.localEngine)return
  const id=(input.model||wanModel.id) as SdModel
  const label=Object.hasOwn(sdLabels,id)?sdLabels[id]:'专用工作流'
  const fallback=(reason:string)=>{
    last=label+' · ComfyUI'+(reason?' · '+reason:'')
    if(!comfy&&reason)throw Error(reason+' 请检查本机引擎或启动 ComfyUI。')
    return undefined
  }
  if(pref.localEngine==='comfy'||(pref.localEngine==='auto'&&comfy))return fallback('')
  if(!sdCompatible(input))return fallback(pref.localEngine==='sdcpp'?'当前条件需要 ComfyUI。':'')
  if(!hasSdWeights(id,'lightx2v' in input&&!!input.lightx2v)||!await sdInstalled())
    return fallback(pref.localEngine==='sdcpp'?unavailable:'')
  signal.throwIfAborted()
  await Promise.all([releaseManagedModels(),releaseManagedH3()])
  const gpu=await sdMemory()
  signal.throwIfAborted()
  if(!gpu||!useCpp(pref,id,comfy,gpu))return fallback(limited)
  const plan=sdPlan(input,seed,sdBudget(gpu,pref.comfyProfile??'balanced'))
  try{
    const result=await runSd(plan,signal,observer)
    last=label+' · stable-diffusion.cpp · '+plan.recipe.steps+' 步 · '+plan.recipe.sampler
    return result
  }catch(error){
    // Never retry a cancellation or a timed-out job, and never send local
    // material to a network provider as a fallback.
    signal.throwIfAborted()
    if(!comfy)throw error
    return fallback('C++ 路径未完成，已回退。')
  }
}
