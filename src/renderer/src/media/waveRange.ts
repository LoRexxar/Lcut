import { segmentsOf, type Segment } from '../../../shared/ipc/clips'

export type WaveRange = { startMs: number; endMs: number; segments?: Segment[] }

export const isRangeDrag = (originX: number, x: number) => Math.abs(x - originX) >= 6

export function waveformRange(from: number, to: number): WaveRange | null {
  if (from === to) return null
  return { startMs: Math.min(from, to), endMs: Math.max(from, to) }
}

export function cuesInWaveRange<T extends WaveRange>(cues: T[], range: WaveRange): T[] {
  const parts = segmentsOf(range)
  return cues.filter((cue) => parts.some((part) => cue.endMs > part.startMs && cue.startMs < part.endMs))
}
