import type { Dimensions } from './videoDimensions.ts'
export { sizes, type Dimensions } from './videoDimensions.ts'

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
