import test from 'node:test'
import assert from 'node:assert/strict'
import { focusTimeline, sliceWaveformForSegments, sourceToVirtual, splitFocusRange, virtualToSource } from '../src/renderer/src/media/focusTimeline'
import { cuesInWaveRange } from '../src/renderer/src/media/waveRange'

test('单段与跳剪聚焦时间双向映射，快退快进跨越跳剪点并在首尾钳位', () => {
  const first = { startMs: 8_000, endMs: 14_000 }
  const second = { startMs: 39_000, endMs: 47_000 }
  assert.equal(sourceToVirtual([first], 10_300), 2300)
  assert.deepEqual(virtualToSource([first], 2390), { index: 0, ms: 10_390 })
  const segments = [first, second]
  assert.deepEqual(focusTimeline(segments), { totalDurationMs: 14_000, parts: [
    { ...first, index: 0, virtualStartMs: 0, virtualEndMs: 6_000 },
    { ...second, index: 1, virtualStartMs: 6_000, virtualEndMs: 14_000 },
  ] })
  assert.equal(sourceToVirtual(segments, 21_000), 6_000)
  assert.equal(sourceToVirtual(segments, 50_000, 0), 6_000)
  assert.equal(sourceToVirtual(segments, 43_180), 10_180)
  assert.deepEqual(virtualToSource(segments, 6_000), { index: 1, ms: 39_000 })
  assert.deepEqual(virtualToSource(segments, 4_000 + 5_000), { index: 1, ms: 42_000 })
  assert.deepEqual(virtualToSource(segments, 9_000 - 5_000), { index: 0, ms: 12_000 })
  assert.deepEqual(virtualToSource(segments, 100 - 5_000), { index: 0, ms: 8_000 })
  assert.deepEqual(virtualToSource(segments, 13_900 + 5_000), { index: 1, ms: 47_000 })
  assert.deepEqual(virtualToSource([], 50), { index: -1, ms: 0 })
})

test('聚焦波形按顺序拼接原片数据，跨段框选排除间隙字幕', () => {
  const segments = [{ startMs: 2_000, endMs: 4_000 }, { startMs: 12_000, endMs: 15_000 }]
  const rms = Array.from({ length: 20 }, (_, i) => i - 40)
  const waveform = { durationMs: 20_000, rms, peak: rms.map((n) => n + 3) }
  assert.deepEqual(sliceWaveformForSegments(waveform, segments), { envelope: {
    durationMs: 5_000, rms: [-38, -37, -28, -27, -26], peak: [-35, -34, -25, -24, -23],
  }, breaks: [.4] })
  assert.deepEqual(sliceWaveformForSegments(waveform, segments.slice(1)), { envelope: {
    durationMs: 3_000, rms: [-28, -27, -26], peak: [-25, -24, -23],
  }, breaks: [] })
  const picked = splitFocusRange(segments, 1_500, 3_800)
  assert.deepEqual(picked, [{ startMs: 3_500, endMs: 4_000 }, { startMs: 12_000, endMs: 13_800 }])
  const middle = { startMs: 7_800, endMs: 8_000 }
  assert.deepEqual(cuesInWaveRange([picked[0], middle, picked[1]], { startMs: 3500, endMs: 13800, segments: picked }), picked)
})
