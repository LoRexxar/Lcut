import { activeDuration, segmentsOf, type Interval } from '../../../shared/ipc/clips'
import { Pill } from '../ui'
import { time } from './common'

export function RangeSummary({ range }: { range: Interval }) {
  const parts = segmentsOf(range)
  return <div className="tags range-summary">
    <Pill>有效时长 {Number((activeDuration(range) / 1000).toFixed(1))} 秒</Pill>
    {parts.length > 1 && <Pill tone="info">多段连贯 · {parts.length} 段</Pill>}
    <small>{parts.map((s) => time(s.startMs) + '–' + time(s.endMs)).join(' + ')}</small>
  </div>
}
