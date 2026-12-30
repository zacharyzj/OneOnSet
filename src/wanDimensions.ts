export type Dimensions = readonly [number, number]
export const sizes: Record<string, Record<'480p' | '720p', Dimensions>> = {
  '21:9': { '480p': [1120, 480], '720p': [1680, 720] },
  '16:9': { '480p': [854, 480], '720p': [1280, 720] },
  '4:3': { '480p': [640, 480], '720p': [960, 720] },
  '1:1': { '480p': [480, 480], '720p': [720, 720] },
  '3:4': { '480p': [480, 640], '720p': [720, 960] },
  '9:16': { '480p': [480, 854], '720p': [720, 1280] },
}

// Keep even ultrawide shots within one landscape frame's pixel budget.
// WanImageToVideo needs multiples of 16, Wan22ImageToVideoLatent of 32.
export function samplingSize(width: number, height: number, large: boolean): Dimensions {
  const step = large ? 16 : 32
  const budget = large ? (Math.min(width, height) === 480 ? 832 * 480 : 1280 * 720) : 1280 * 704
  const scale = Math.min(1, Math.sqrt(budget / (width * height)))
  const align = (n: number) => Math.round((n * scale) / step) * step
  let w = align(width)
  let h = align(height)
  if (w * h > budget) {
    if (w >= h) w -= step
    else h -= step
  }
  return [w, h]
}
