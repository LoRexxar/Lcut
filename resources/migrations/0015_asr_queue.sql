ALTER TABLE jobs ADD COLUMN resume_at INTEGER;
--> statement-breakpoint
CREATE INDEX jobs_asr_recording ON jobs (json_extract(CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END,'$.id'),id) WHERE type='asr';
--> statement-breakpoint
UPDATE recordings SET asr_status=coalesce((
  SELECT CASE j.status WHEN 'pending' THEN 'queued' WHEN 'running' THEN 'running' WHEN 'waiting' THEN 'waiting'
    WHEN 'failed' THEN 'failed' WHEN 'ignored' THEN 'ignored' END
  FROM jobs j WHERE j.type='asr' AND json_extract(CASE WHEN json_valid(j.payload_json) THEN j.payload_json ELSE '{}' END,'$.id')=recordings.id
  ORDER BY CASE j.status WHEN 'running' THEN 3 WHEN 'pending' THEN 2 WHEN 'waiting' THEN 1 ELSE 0 END DESC,j.id DESC LIMIT 1
), CASE WHEN EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id=recordings.id AND t.is_active=1)
  THEN 'ready' ELSE 'pending' END)
WHERE asr_status IN ('queued','running','failed') OR EXISTS (
  SELECT 1 FROM jobs j WHERE j.type='asr' AND json_extract(CASE WHEN json_valid(j.payload_json) THEN j.payload_json ELSE '{}' END,'$.id')=recordings.id AND j.status IN ('pending','running')
);
--> statement-breakpoint
CREATE TRIGGER asr_job_insert AFTER INSERT ON jobs WHEN NEW.type='asr' BEGIN
  UPDATE recordings SET asr_status=coalesce((
  SELECT CASE j.status WHEN 'pending' THEN 'queued' WHEN 'running' THEN 'running' WHEN 'waiting' THEN 'waiting'
    WHEN 'failed' THEN 'failed' WHEN 'ignored' THEN 'ignored' END
  FROM jobs j WHERE j.type='asr' AND json_extract(CASE WHEN json_valid(j.payload_json) THEN j.payload_json ELSE '{}' END,'$.id')=recordings.id
  ORDER BY CASE j.status WHEN 'running' THEN 3 WHEN 'pending' THEN 2 WHEN 'waiting' THEN 1 ELSE 0 END DESC,j.id DESC LIMIT 1
), CASE WHEN EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id=recordings.id AND t.is_active=1)
  THEN 'ready' ELSE 'pending' END)
  WHERE id=json_extract(CASE WHEN json_valid(NEW.payload_json) THEN NEW.payload_json ELSE '{}' END,'$.id');
END;
--> statement-breakpoint
CREATE TRIGGER asr_job_status AFTER UPDATE OF status ON jobs WHEN NEW.type='asr' AND NEW.status<>OLD.status BEGIN
  UPDATE recordings SET asr_status=coalesce((
  SELECT CASE j.status WHEN 'pending' THEN 'queued' WHEN 'running' THEN 'running' WHEN 'waiting' THEN 'waiting'
    WHEN 'failed' THEN 'failed' WHEN 'ignored' THEN 'ignored' END
  FROM jobs j WHERE j.type='asr' AND json_extract(CASE WHEN json_valid(j.payload_json) THEN j.payload_json ELSE '{}' END,'$.id')=recordings.id
  ORDER BY CASE j.status WHEN 'running' THEN 3 WHEN 'pending' THEN 2 WHEN 'waiting' THEN 1 ELSE 0 END DESC,j.id DESC LIMIT 1
), CASE WHEN EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id=recordings.id AND t.is_active=1)
  THEN 'ready' ELSE 'pending' END)
  WHERE id=json_extract(CASE WHEN json_valid(NEW.payload_json) THEN NEW.payload_json ELSE '{}' END,'$.id');
END;
