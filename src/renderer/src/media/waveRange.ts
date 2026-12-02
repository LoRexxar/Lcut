export type WaveRange = { startMs: number; endMs: number }

export const isRangeDrag = (originX: number, x: number) => Math.abs(x - originX) >= 6

export function waveformRange(from: number, to: number): WaveRange | null {
  if (from === to) return null
  return { startMs: Math.min(from, to), endMs: Math.max(from, to) }
}

export function cuesInWaveRange<T extends WaveRange>(cues: T[], range: WaveRange): T[] {
  return cues.filter((cue) => cue.endMs > range.startMs && cue.startMs < range.endMs)
}
