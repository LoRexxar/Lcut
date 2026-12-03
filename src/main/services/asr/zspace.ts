import type { Store } from '../../db'
import type { Params, ZspaceSubtitleState } from '../../../shared/ipc/media'

const locations = `
  SELECT l.recording_id id,d.id directoryId,d.priority
  FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
  WHERE l.state='present' AND d.kind='zspace' AND d.enabled AND (@group IS NULL OR d.group_id=@group)
`
const transcript = "EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id=r.id AND t.is_active=1)"
const active = "type='asr' AND status IN ('pending','running')"
const batchPending = "type='asr' AND status='pending' AND json_type(payload_json,'$.zspaceInit')='integer'"
const counts = `
  count(s.id) total,
  coalesce(sum(s.ready),0) ready,
  coalesce(sum(NOT s.ready AND NOT s.queued),0) pending,
  coalesce(sum(s.queued),0) queued,
  coalesce(sum(s.failed AND NOT s.ready AND NOT s.queued),0) failed
`
const orders = {
  newest: 'candidate.priority DESC,r.recorded_at DESC,r.id DESC',
  oldest: 'r.recorded_at ASC,r.id ASC',
  shortest: 'coalesce(r.duration_ms,9e15) ASC,r.recorded_at DESC,r.id DESC',
}

export class ZspaceSubtitles {
  constructor(private db: Store['sqlite']) {}

  state(groupId?: number): ZspaceSubtitleState {
    const rows = this.db.prepare(`
      WITH copies AS (${locations}),
      queued AS (
        SELECT DISTINCT json_extract(payload_json,'$.id') id FROM jobs WHERE ${active}
      ), state AS (
        SELECT r.id,${transcript} ready,q.id IS NOT NULL queued,r.asr_status='failed' failed
        FROM (SELECT DISTINCT id FROM copies) c JOIN recordings r ON r.id=c.id LEFT JOIN queued q ON q.id=r.id
      ), pausable AS (
        SELECT json_extract(payload_json,'$.zspaceInit') directoryId,count(*) count
        FROM jobs JOIN storage_directories d ON d.id=json_extract(payload_json,'$.zspaceInit')
        WHERE ${batchPending} AND (@group IS NULL OR d.group_id=@group) GROUP BY directoryId
      )
      SELECT NULL id,'' name,1 enabled,${counts},(SELECT coalesce(sum(count),0) FROM pausable) pausable FROM state s
      UNION ALL
      SELECT d.id,d.name,d.enabled,${counts},coalesce(p.count,0) pausable
      FROM storage_directories d
      LEFT JOIN (SELECT DISTINCT id,directoryId FROM copies) c ON c.directoryId=d.id
      LEFT JOIN state s ON s.id=c.id LEFT JOIN pausable p ON p.directoryId=d.id
      WHERE d.kind='zspace' AND (@group IS NULL OR d.group_id=@group) GROUP BY d.id ORDER BY id
    `).all({ group: groupId ?? null }) as (ZspaceSubtitleState['directories'][number] & { failed: number })[]
    const [total, ...dirs] = rows
    return {
      total: total.total, ready: total.ready, pending: total.pending,
      failed: total.failed, queued: total.queued, pausable: total.pausable,
      directories: dirs.map(({ failed: _failed, enabled, ...dir }) => ({ ...dir, enabled: Boolean(enabled) })),
    }
  }

  initialize({ directoryId, groupId, count, order = 'newest' }: Params<'initZspaceSubtitles'>,
    enqueue: (recordingId: number, directoryId: number) => number) {
    return this.db.transaction(() => {
      const selected = this.db.prepare(`
        WITH copies AS (${locations}),
        candidate AS (
          SELECT id,directoryId,priority,row_number() OVER (PARTITION BY id ORDER BY priority DESC,directoryId) preference
          FROM copies WHERE (@dir IS NULL OR directoryId=@dir)
        ), queued AS (
          SELECT DISTINCT json_extract(payload_json,'$.id') id FROM jobs WHERE ${active}
        )
        SELECT r.id,r.title,candidate.directoryId,count(*) OVER () eligible
        FROM candidate JOIN recordings r ON r.id=candidate.id LEFT JOIN queued q ON q.id=r.id
        WHERE preference=1 AND q.id IS NULL AND NOT ${transcript}
        ORDER BY ${orders[order]} LIMIT @count
      `).all({ group: groupId ?? null, dir: directoryId ?? null, count }) as
        { id: number; title: string; directoryId: number; eligible: number }[]
      return {
        queued: selected.map(({ id, title }) => ({ id, title })),
        remaining: (selected[0]?.eligible ?? 0) - selected.length,
        jobs: selected.map(({ id, directoryId }) => enqueue(id, directoryId)),
      }
    })()
  }

  pause(directoryId: number | undefined, cancel: (ids: number[]) => number[], groupId?: number) {
    return this.db.transaction(() => {
      const pending = this.db.prepare(`
        SELECT jobs.id,json_extract(payload_json,'$.id') recordingId FROM jobs
        LEFT JOIN storage_directories d ON d.id=json_extract(payload_json,'$.zspaceInit')
        WHERE ${batchPending} AND (@dir IS NULL OR d.id=@dir) AND (@group IS NULL OR d.group_id=@group)
      `).all({ dir: directoryId ?? null, group: groupId ?? null }) as { id: number; recordingId: number }[]
      const cancelled = new Set(cancel(pending.map((job) => job.id)))
      const restore = this.db.prepare(`
        UPDATE recordings AS r SET asr_status=CASE WHEN ${transcript} THEN 'ready' ELSE 'pending' END
        WHERE r.id=? AND NOT EXISTS (SELECT 1 FROM jobs WHERE ${active} AND json_extract(payload_json,'$.id')=r.id)
      `)
      for (const job of pending) if (cancelled.has(job.id)) restore.run(job.recordingId)
      return cancelled.size
    })()
  }
}
