import type { Store } from '../../db'
import type { AsrQueuePage, AsrQueueItem, Params, WaitingFile } from '../../../shared/ipc/media'
import { asrOrder, asrRecording } from './asr-order'
import { enabledSource, visibleLocation } from '../library/visibility'

const from = "FROM jobs j JOIN recordings r ON r.id=" + asrRecording('j')
const historyFrom = "FROM jobs j LEFT JOIN recordings r ON r.id=" + asrRecording('j')
const historyScope = "((@group IS NULL AND @dir IS NULL AND NOT @nas) OR EXISTS (" +
  "SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id " +
  "WHERE l.recording_id=r.id AND NOT d.is_cache AND (@group IS NULL OR d.group_id=@group) " +
  "AND (@dir IS NULL OR d.id=@dir) AND (NOT @nas OR (d.kind='zspace' AND l.state='present' AND d.enabled))))"
const scope = `EXISTS(SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
  WHERE l.recording_id=r.id AND ${visibleLocation('l', 'd')} AND (@group IS NULL OR d.group_id=@group)
    AND (@dir IS NULL OR d.id=@dir) AND (NOT @nas OR d.kind='zspace'))`
const terminal = "j.status IN ('ignored','failed','succeeded','cancelled')"
const actionable = "j.status='failed' AND r.asr_status='failed' AND j.id=(" +
  "SELECT max(old.id) FROM jobs old WHERE old.type='asr' AND " + asrRecording('old') + "=r.id)"
const latestTime = "(j.id<=@through AND (j.updated_at<=@asOf OR j.updated_at IS NULL AND j.created_at<=@asOf))"
type Scope = { groupId?: number; directoryId?: number; zspaceOnly?: boolean }
const bind = (filter: Scope) => ({ group: filter.groupId ?? null, dir: filter.directoryId ?? null, nas: Number(!!filter.zspaceOnly) })
const fields = "j.id jobId,r.id recordingId,coalesce(r.title,'录像已移除或旧任务无效') title,j.status,j.progress,j.updated_at asOf,substr(j.last_error,1,420) error," +
  " (SELECT group_concat(name,' · ') FROM (SELECT DISTINCT d.name FROM recording_locations l" +
  " JOIN storage_directories d ON d.id=l.directory_id WHERE l.recording_id=r.id AND NOT d.is_cache" +
  " AND (@group IS NULL OR d.group_id=@group) AND (@dir IS NULL OR d.id=@dir) ORDER BY d.priority DESC,d.name LIMIT 3)) location"

export class AsrQueueView {
  constructor(private db: Store['sqlite']) {}

  failures(filter: Scope & { recordingId?: number; jobId?: number; asOf?: number; throughJobId?: number }) {
    const explicit = filter.jobId !== undefined || filter.recordingId !== undefined
    const eligible = explicit && !filter.zspaceOnly ? `(${scope} OR EXISTS (
      SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
      WHERE l.recording_id=r.id AND ${enabledSource('l', 'd')} AND (@group IS NULL OR d.group_id=@group)
        AND (@dir IS NULL OR d.id=@dir)))` : scope
    return this.db.prepare("SELECT r.id,r.recorded_at revision,j.id jobId,j.payload_json payload " + from +
      " WHERE j.type='asr' AND " + actionable + " AND " + eligible + " AND " + latestTime +
      " AND (@recording IS NULL OR r.id=@recording) AND (@jobId IS NULL OR j.id=@jobId)" +
      " AND (NOT @nas OR NOT EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id=r.id AND t.is_active))" +
      " ORDER BY r.recorded_at DESC,r.id DESC").all({ ...bind(filter), recording: filter.recordingId ?? null,
        jobId: filter.jobId ?? null, asOf: filter.asOf ?? Date.now(), through: filter.throughJobId ?? Number.MAX_SAFE_INTEGER }) as
      { id: number; revision: number | null; jobId: number; payload: string }[]
  }

  ignore(filter: Params<'ignoreAsrFailure'>) {
    // 以查询时刻为界，新失败与最新尝试已变化的录像都不受影响。
    return this.db.prepare("UPDATE jobs SET status='ignored',updated_at=@now WHERE id IN (" +
      "SELECT j.id " + from + " WHERE j.type='asr' AND " + actionable + " AND " + scope + " AND " + latestTime +
      " AND (@jobId IS NULL OR j.id=@jobId))").run({
        ...bind(filter), asOf: filter.asOf, through: filter.throughJobId, jobId: filter.jobId ?? null, now: Date.now(),
      }).changes
  }

  page(filter: Params<'asrQueue'>, residents: WaitingFile[]): AsrQueuePage {
    const parameters = bind(filter), tab = filter.tab, limit = 30, asOf = Date.now()
    const throughJobId = Number(this.db.prepare('SELECT coalesce(max(id),0) FROM jobs').pluck().get())
    const conditions = {
      pending: "j.status='pending'",
      running: "j.status='running'",
      waiting: "j.status='waiting'",
      failed: actionable,
      history: terminal + " AND NOT coalesce((" + actionable + ' AND ' + scope + '),0)',
    }
    const count = (category: keyof typeof conditions) => Number(this.db.prepare(
      "SELECT count(*) " + (category === 'history' ? historyFrom : from) + " WHERE j.type='asr' AND " +
      conditions[category] + " AND " + (category === 'history' ? historyScope : scope)
    ).pluck().get(parameters))
    const scopedDirs = new Set(this.db.prepare("SELECT id FROM storage_directories WHERE enabled" +
      " AND (@group IS NULL OR group_id=@group) AND (@dir IS NULL OR id=@dir) AND (NOT @nas OR kind='zspace')")
      .pluck().all(parameters) as number[])
    const active = new Set(residents.some((file) => file.recordingId) ? this.db.prepare("SELECT " + asrRecording('j') + " " + from +
      " WHERE j.type='asr' AND j.status IN ('pending','waiting','running') AND " + scope).pluck().all(parameters) as number[] : [])
    const beforeIndex = residents.filter((file) => scopedDirs.has(file.dir) && (!file.recordingId || !active.has(file.recordingId)))
      .sort((a, b) => b.changed - a.changed || a.file.localeCompare(b.file))
    const failed = count('failed')
    const counts = { pending: count('pending'), running: count('running'), waiting: count('waiting') + beforeIndex.length,
      failed, history: count('history') }
    const offset = Math.min(filter.offset, Math.max(0, Math.floor((counts[tab] - 1) / limit)) * limit)
    const base = " WHERE j.type='asr' AND " + conditions[tab]
    const query = tab === 'pending'
      ? "WITH ordered AS (SELECT j.id,row_number() OVER (ORDER BY " + asrOrder('j', 'r') + ") position " + from + base +
        " AND " + scope + ") SELECT " + fields + ", ordered.position " + from + " JOIN ordered ON ordered.id=j.id ORDER BY ordered.position"
      : "SELECT " + fields + ",NULL position " + (tab === 'history' ? historyFrom : from) + base + " AND " +
        (tab === 'history' ? historyScope : scope) + " ORDER BY j.updated_at DESC,j.id DESC"
    const items = this.db.prepare(query + " LIMIT @limit OFFSET @offset").all({ ...parameters, limit, offset }) as AsrQueueItem[]
    if (tab === 'waiting') {
      const waitingJobs = counts.waiting - beforeIndex.length
      const byRecording = new Map(residents.filter((file) => file.recordingId && scopedDirs.has(file.dir)).map((file) => [file.recordingId, file]))
      for (const row of items) row.file = byRecording.get(row.recordingId ?? undefined)
      items.push(...beforeIndex.slice(Math.max(0, offset - waitingJobs), Math.max(0, offset - waitingJobs) + limit - items.length)
        .map((file): AsrQueueItem => ({ jobId: null, recordingId: file.recordingId ?? null, title: file.file,
          location: file.directory, status: 'waiting', error: null, progress: 0, position: null, asOf: null, file })))
    }
    return { counts, items, asOf, throughJobId, offset, limit }
  }
}
