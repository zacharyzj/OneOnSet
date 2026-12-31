import type { Movement } from './cutChecks.ts'

// Track two user-selected texture patches on a small luma image. Never
// assume the frame centre is a person or that background flow is a step.
export type Point = { x: number; y: number }
export type Gray = { width: number; height: number; data: Uint8Array }
const r = 5
export function displacement(a: Gray, b: Gray, p: Point) {
  const w = a.width,
    h = a.height
  const px = Math.round(p.x),
    py = Math.round(p.y)
  const valid = (x: number, y: number) => x >= r && x < w - r && y >= r && y < h - r
  if (!valid(px, py) || b.width !== w || b.height !== h) return
  let min = 255,
    max = 0
  const samples: number[] = []
  for (let y = -r; y <= r; y += 2)
    for (let x = -r; x <= r; x += 2) {
      const index = (py + y) * w + px + x
      min = Math.min(min, a.data[index])
      max = Math.max(max, a.data[index])
      samples.push(index)
    }
  if (max - min < 22) return
  let cost = Infinity,
    delta = { x: 0, y: 0 }
  const range = 12
  for (let y = -range; y <= range; y++)
    for (let x = -range; x <= range; x++) {
      if (!valid(px + x, py + y)) continue
      const offset = y * w + x
      let error = (x * x + y * y) * 0.1
      for (const i of samples) {
        error += Math.abs(a.data[i] - b.data[i + offset])
        if (error >= cost) break
      }
      if (error < cost) {
        cost = error
        delta = { x, y }
      }
    }
  if (cost / samples.length > 24 || Math.abs(delta.x) === range || Math.abs(delta.y) === range) return
  return delta
}
export function motionTrack(a: Point, b: Point) {
  const pts = [{ ...a }, { ...b }]
  let previous: Gray | undefined,
    last = 0,
    elapsed = 0,
    lost = false
  const totals = { samples: 0, subject: 0, background: 0, relative: 0 }
  return {
    sample(frame: Gray, ms: number) {
      if (lost || (previous && ms - last < 45)) return
      if (previous) {
        const steps = pts.map((p) => displacement(previous!, frame, p))
        const [s, g] = steps
        if (!s || !g || ms - last > 250) {
          lost = true
          return
        }
        for (const [i, d] of [s, g].entries()) {
          pts[i].x += d.x
          pts[i].y += d.y
        }
        totals.samples++
        totals.subject += Math.hypot(s.x, s.y)
        totals.background += Math.hypot(g.x, g.y)
        totals.relative += Math.hypot(s.x - g.x, s.y - g.y)
        elapsed += ms - last
      }
      previous = frame
      last = ms
    },
    result(): Movement | undefined {
      if (!previous || !elapsed) return
      const speed = (d: number) => Math.round(((d * 100000) / previous!.width / elapsed) * 100) / 100
      return {
        samples: totals.samples,
        subject: speed(totals.subject),
        background: speed(totals.background),
        relative: speed(totals.relative),
      }
    },
  }
}
export function sampleVideo(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
  const { width, height } = canvas
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return
  context.drawImage(video, 0, 0, width, height)
  const rgba = context.getImageData(0, 0, width, height).data
  const data = new Uint8Array(width * height)
  for (let j = 0; j < data.length; j++)
    data[j] = (rgba[j * 4] * 77 + rgba[j * 4 + 1] * 150 + rgba[j * 4 + 2] * 29) >> 8
  return { width, height, data }
}
