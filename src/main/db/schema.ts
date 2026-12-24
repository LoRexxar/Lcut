import { sql } from 'drizzle-orm'
import { sqliteTable, integer, text, real, blob, index, uniqueIndex, primaryKey } from 'drizzle-orm/sqlite-core'

const id = () => integer('id').primaryKey()
// 与入队操作在同一事务写入，避免重启或重复确认执行两次。
export const agentDecisions = sqliteTable('agent_decisions', {
  card: text('card').primaryKey(),
  session: text('session').notNull(),
  status: text('status').notNull(),
  jobs: text('jobs').notNull(),
  draft: text('draft'),
  result: text('result'),
})
export const evictionJournal = sqliteTable('eviction_journal', {
  locationId: integer('location_id').primaryKey(),
  path: text('path').notNull(),
  staged: text('staged').notNull(),
})
export const mediaSettings = sqliteTable('media_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})
const timestamp = (name: string) =>
  integer(name)
    .notNull()
    .default(sql`(unixepoch() * 1000)`)

export const nasConnections = sqliteTable('nas_connections', {
  id: id(),
  name: text('name').notNull(),
  smbHost: text('smb_host'),
  smbShare: text('smb_share'),
  webdavUrl: text('webdav_url'),
  credentialRef: text('credential_ref'),
  preferProtocol: text('prefer_protocol').notNull().default('smb_first'),
})

export const libraryGroups = sqliteTable('library_groups', {
  id: id(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at'),
  autoHighlights: integer('auto_highlights', { mode: 'boolean' }).notNull().default(false),
  highlightSkill: text('highlight_skill'),
})

export const storageDirectories = sqliteTable('storage_directories', {
  id: id(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  groupId: integer('group_id').references(() => libraryGroups.id, { onDelete: 'set null' }),
  nasConnectionId: integer('nas_connection_id').references(() => nasConnections.id, { onDelete: 'set null' }),
  path: text('path').notNull(),
  defaultStreamer: text('default_streamer'),
  defaultCategory: text('default_category'),
  watchEnabled: integer('watch_enabled', { mode: 'boolean' }).notNull().default(false),
  indexOnly: integer('index_only', { mode: 'boolean' }).notNull().default(false),
  priority: integer('priority').notNull().default(0),
  isCache: integer('is_cache', { mode: 'boolean' }).notNull().default(false),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  autoHighlights: integer('auto_highlights', { mode: 'boolean' }).notNull().default(false),
  autoAsr: integer('auto_asr', { mode: 'boolean' }).notNull().default(true),
  excludedSubdirsJson: text('excluded_subdirs_json').notNull().default('[]'),
})

export const syncRules = sqliteTable('sync_rules', {
  id: id(),
  name: text('name').notNull(),
  sourceDirId: integer('source_dir_id')
    .notNull()
    .references(() => storageDirectories.id, { onDelete: 'restrict' }),
  targetDirId: integer('target_dir_id')
    .notNull()
    .references(() => storageDirectories.id, { onDelete: 'restrict' }),
  mode: text('mode').notNull(),
  trigger: text('trigger').notNull(),
  preserveSubdirs: integer('preserve_subdirs', { mode: 'boolean' }).notNull().default(true),
  evictLocalAfterVerify: integer('evict_local_after_verify', { mode: 'boolean' }).notNull().default(false),
  bwlimitMbps: real('bwlimit_mbps'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
})

export const recordings = sqliteTable(
  'recordings',
  {
    id: id(),
    title: text('title').notNull(),
    streamerName: text('streamer_name'),
    category: text('category'),
    recordedAt: integer('recorded_at'),
    durationMs: integer('duration_ms'),
    fileSize: integer('file_size'),
    fastFingerprint: text('fast_fingerprint'),
    videoCodec: text('video_codec'),
    audioCodec: text('audio_codec'),
    width: integer('width'),
    height: integer('height'),
    fps: real('fps'),
    thumbPath: text('thumb_path'),
    spritePath: text('sprite_path'),
    summaryMd: text('summary_md'),
    tagsJson: text('tags_json'),
    asrStatus: text('asr_status').notNull().default('pending'),
    syncStatus: text('sync_status').notNull().default('pending'),
    createdAt: timestamp('created_at'),
  },
  (t) => [index('recordings_fingerprint').on(t.fastFingerprint)],
)

export const recordingLocations = sqliteTable(
  'recording_locations',
  {
    id: id(),
    recordingId: integer('recording_id')
      .notNull()
      .references(() => recordings.id, { onDelete: 'cascade' }),
    directoryId: integer('directory_id')
      .notNull()
      .references(() => storageDirectories.id, { onDelete: 'restrict' }),
    relativePath: text('relative_path').notNull(),
    state: text('state').notNull().default('present'),
    verifiedAt: integer('verified_at'),
    lastAccessedAt: integer('last_accessed_at'),
    observedSize: integer('observed_size'),
    observedMtime: real('observed_mtime'),
  },
  (t) => [
    uniqueIndex('location_path').on(t.directoryId, t.relativePath),
    index('locations_recording').on(t.recordingId),
  ],
)

export const transcripts = sqliteTable(
  'transcripts',
  {
    id: id(),
    recordingId: integer('recording_id')
      .notNull()
      .references(() => recordings.id, { onDelete: 'cascade' }),
    engine: text('engine').notNull(),
    sourceJobId: integer('source_job_id').unique(),
    language: text('language').notNull().default('zh'),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    segmentCount: integer('segment_count').notNull().default(0),
    wordCount: integer('word_count').notNull().default(0),
    createdAt: timestamp('created_at'),
    updatedAt: timestamp('updated_at'),
  },
  (t) => [index('transcripts_recording').on(t.recordingId)],
)

export const transcriptSegments = sqliteTable(
  'transcript_segments',
  {
    id: id(),
    transcriptId: integer('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    recordingId: integer('recording_id')
      .notNull()
      .references(() => recordings.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    startMs: integer('start_ms').notNull(),
    endMs: integer('end_ms').notNull(),
    text: text('text').notNull(),
    editedText: text('edited_text'),
    audioEvents: text('audio_events'),
    confidence: real('confidence'),
  },
  (t) => [
    uniqueIndex('segments_sequence').on(t.transcriptId, t.seq),
    index('segments_time').on(t.transcriptId, t.startMs),
  ],
)

export const transcriptChunks = sqliteTable(
  'transcript_chunks',
  {
    id: id(),
    transcriptId: integer('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    recordingId: integer('recording_id')
      .notNull()
      .references(() => recordings.id, { onDelete: 'cascade' }),
    startMs: integer('start_ms').notNull(),
    endMs: integer('end_ms').notNull(),
    chunkText: text('chunk_text').notNull(),
    embeddingModel: text('embedding_model'),
    updatedAt: timestamp('updated_at'),
  },
  (t) => [index('chunks_transcript').on(t.transcriptId, t.startMs)],
)

export const highlights = sqliteTable('highlights', {
  id: id(),
  recordingId: integer('recording_id')
    .notNull()
    .references(() => recordings.id, { onDelete: 'cascade' }),
  source: text('source').notNull(),
  title: text('title').notNull(),
  reason: text('reason'),
  score: real('score'),
  startMs: integer('start_ms').notNull(),
  endMs: integer('end_ms').notNull(),
  skillName: text('skill_name'),
  tagsJson: text('tags_json'),
  segmentsJson: text('segments_json'),
  analysisJobId: integer('analysis_job_id'),
  status: text('status').notNull().default('candidate'),
  feedbackAt: integer('feedback_at'),
})

export const extractedClips = sqliteTable('extracted_clips', {
  id: id(),
  recordingId: integer('recording_id')
    .notNull()
    .references(() => recordings.id, { onDelete: 'cascade' }),
  highlightId: integer('highlight_id').references(() => highlights.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  startMs: integer('start_ms').notNull(),
  endMs: integer('end_ms').notNull(),
  extractMode: text('extract_mode').notNull().default('lossless'),
  videoPath: text('video_path').notNull(),
  subtitleSrtPath: text('subtitle_srt_path'),
  segmentsJson: text('segments_json'),
  fileSize: integer('file_size'),
  createdAt: timestamp('created_at'),
})

export const clipDrafts = sqliteTable('clip_drafts', {
  id: id(),
  recordingId: integer('recording_id').references(() => recordings.id, { onDelete: 'cascade' }),
  assetId: integer('asset_id'),
  rangeJson: text('range_json').notNull(),
  captionJson: text('caption_json'),
  musicJson: text('music_json'),
  updatedAt: timestamp('updated_at'),
})

export const publishAssets = sqliteTable('publish_assets', {
  id: id(),
  sourceType: text('source_type').notNull(),
  extractedClipId: integer('extracted_clip_id').references(() => extractedClips.id, { onDelete: 'set null' }),
  recordingId: integer('recording_id').references(() => recordings.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  filePath: text('file_path').notNull(),
  coverPath: text('cover_path'),
  durationMs: integer('duration_ms'),
  notes: text('notes'),
  createdAt: timestamp('created_at'),
})

export const publishAccounts = sqliteTable('publish_accounts', {
  id: id(),
  platform: text('platform').notNull(),
  nickname: text('nickname').notNull(),
  authStoreRef: text('auth_store_ref'),
  authStatus: text('auth_status'),
  lastCheckedAt: integer('last_checked_at'),
  remoteUid: text('remote_uid'),
})

export const publishTasks = sqliteTable('publish_tasks', {
  id: id(),
  assetId: integer('asset_id')
    .notNull()
    .references(() => publishAssets.id, { onDelete: 'cascade' }),
  accountId: integer('account_id').references(() => publishAccounts.id, { onDelete: 'set null' }),
  accountName: text('account_name'),
  jobId: integer('job_id'),
  platform: text('platform').notNull(),
  title: text('title').notNull(),
  description: text('description'),
  tagsJson: text('tags_json'),
  coverPath: text('cover_path'),
  platformExtraJson: text('platform_extra_json'),
  status: text('status').notNull().default('draft'),
  remoteVideoId: text('remote_video_id'),
  remoteUrl: text('remote_url'),
  errorMessage: text('error_message'),
  publishedAt: integer('published_at'),
})

export const jobs = sqliteTable(
  'jobs',
  {
    id: id(),
    type: text('type').notNull(),
    payloadJson: text('payload_json').notNull(),
    priority: integer('priority').notNull().default(0),
    status: text('status', { enum: ['pending', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'ignored'] })
      .notNull()
      .default('pending'),
    progress: integer('progress').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    lastError: text('last_error'),
    resumeAt: integer('resume_at'),
    asrRecordingId: integer('asr_recording_id').generatedAlwaysAs(
      sql`CASE WHEN type='asr' AND json_valid(payload_json) THEN json_extract(payload_json,'$.id') END`,
    ),
    stage: text('stage'),
    startedAt: integer('started_at'),
    createdAt: timestamp('created_at'),
    updatedAt: timestamp('updated_at'),
  },
  (t) => [
    index('jobs_dispatch').on(t.type, t.status, t.priority, t.id),
    index('jobs_status_id').on(t.status, t.id),
    index('jobs_asr_target').on(t.asrRecordingId, t.id)
      .where(sql`${t.type}='asr'`),
  ],
)

export const highlightRuns = sqliteTable('highlight_runs', {
  jobId: integer('job_id').primaryKey().references(() => jobs.id, { onDelete: 'cascade' }),
  recordingId: integer('recording_id').notNull().references(() => recordings.id, { onDelete: 'cascade' }),
  skill: text('skill').notNull(),
  identity: text('identity').notNull(),
  statusJson: text('status_json').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => [index('highlight_runs_scope').on(t.recordingId, t.skill, t.jobId)])

export const highlightSteps = sqliteTable('highlight_steps', {
  jobId: integer('job_id').notNull().references(() => highlightRuns.jobId, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  value: text('value').notNull(),
}, (t) => [primaryKey({ columns: [t.jobId, t.key] })])

export const vaultEntries = sqliteTable(
  'vault_entries',
  {
    id: id(),
    key: text('key').notNull(),
    ciphertext: blob('ciphertext', { mode: 'buffer' }).notNull(),
  },
  (t) => [uniqueIndex('vault_key').on(t.key)],
)
