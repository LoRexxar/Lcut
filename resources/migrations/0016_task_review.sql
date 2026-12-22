DROP INDEX `jobs_asr_recording`;--> statement-breakpoint
ALTER TABLE `jobs` ADD `asr_recording_id` integer GENERATED ALWAYS AS (CASE WHEN type='asr' AND json_valid(payload_json) THEN json_extract(payload_json,'$.id') END) VIRTUAL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `stage` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `started_at` integer;--> statement-breakpoint
CREATE INDEX `jobs_asr_target` ON `jobs` (`asr_recording_id`,`id`) WHERE "jobs"."type"='asr';
--> statement-breakpoint
DROP TRIGGER asr_job_insert;
--> statement-breakpoint
DROP TRIGGER asr_job_status;
--> statement-breakpoint
CREATE TRIGGER asr_job_insert AFTER INSERT ON jobs WHEN NEW.type='asr' BEGIN
  UPDATE recordings SET asr_status=coalesce((
  SELECT CASE j.status WHEN 'pending' THEN 'queued' WHEN 'running' THEN 'running' WHEN 'waiting' THEN 'waiting'
    WHEN 'failed' THEN 'failed' WHEN 'ignored' THEN 'ignored' END
  FROM jobs j WHERE j.type='asr' AND j.asr_recording_id=NEW.asr_recording_id
  ORDER BY CASE j.status WHEN 'running' THEN 3 WHEN 'pending' THEN 2 WHEN 'waiting' THEN 1 ELSE 0 END DESC,j.id DESC LIMIT 1
), CASE WHEN EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id=recordings.id AND t.is_active=1)
  THEN 'ready' ELSE 'pending' END)
  WHERE id=NEW.asr_recording_id;
END;
--> statement-breakpoint
CREATE TRIGGER asr_job_status AFTER UPDATE OF status ON jobs WHEN NEW.type='asr' AND NEW.status<>OLD.status BEGIN
  UPDATE recordings SET asr_status=coalesce((
  SELECT CASE j.status WHEN 'pending' THEN 'queued' WHEN 'running' THEN 'running' WHEN 'waiting' THEN 'waiting'
    WHEN 'failed' THEN 'failed' WHEN 'ignored' THEN 'ignored' END
  FROM jobs j WHERE j.type='asr' AND j.asr_recording_id=NEW.asr_recording_id
  ORDER BY CASE j.status WHEN 'running' THEN 3 WHEN 'pending' THEN 2 WHEN 'waiting' THEN 1 ELSE 0 END DESC,j.id DESC LIMIT 1
), CASE WHEN EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id=recordings.id AND t.is_active=1)
  THEN 'ready' ELSE 'pending' END)
  WHERE id=NEW.asr_recording_id;
END;
