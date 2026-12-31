// Used by the standalone installer and bundled into the desktop service.
// Keep this module independent of the app, the portable runtime and npm dependencies.
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'

export const h3Files = {
  unet: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors',
  clip: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
  vae: 'minimax_h3_video_vae_int8_convrot.safetensors',
  turbo: 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
} as const
export const h3AudioVae = 'minimax_h3_audio_vae_fp32.safetensors'

export function detectH3Profile() {
  const { LOCALAPPDATA, APPDATA } = process.env
  if (!LOCALAPPDATA || !APPDATA || !isAbsolute(LOCALAPPDATA) || !isAbsolute(APPDATA)) return
  const base = join(LOCALAPPDATA, 'Comfy-Desktop')
  const cwd = join(base, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI')
  const python = join(cwd, '.venv', 'Scripts', 'python.exe')
  const models = join(base, 'ComfyUI-Shared', 'models')
  const configs = join(APPDATA, 'Comfy Desktop', 'instance-model-paths')
  try {
    for (const path of [python, join(cwd, 'main.py'), join(cwd, 'comfy_extras', 'nodes_minimax_h3.py')]) {
      if (!lstatSync(path).isFile() || realpathSync(path).toLowerCase() !== path.toLowerCase()) return
    }
    // Reject partial downloads. The audio VAE is optional for silent I2V.
    for (const [folder, name, size] of [
      ['diffusion_models', h3Files.unet, 20_970_379_616],
      ['text_encoders', h3Files.clip, 15_687_142_551],
      ['vae', h3Files.vae, 2_811_065_184],
      ['loras', h3Files.turbo, 1_956_193_000],
    ] as const) {
      const stat = lstatSync(join(models, folder, name))
      if (!stat.isFile() || stat.size !== size) return
    }
    for (const filename of readdirSync(configs).sort()) {
      if (!/^inst-\d+\.yaml$/i.test(filename)) continue
      const config = join(configs, filename)
      const stat = lstatSync(config)
      if (!stat.isFile() || stat.size > 128 * 1024) continue
      const yaml = readFileSync(config, 'utf8')
      const root = /^\s*base_path:\s*['"]?([^'"\r\n]+)['"]?\s*$/m.exec(yaml)?.[1]
      if (root && normalize(root).toLowerCase() === models.toLowerCase()) return { cwd, python, config }
    }
  } catch {
    // Desktop or one of its model components has not yet been installed.
  }
}
