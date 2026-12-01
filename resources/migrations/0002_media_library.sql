CREATE TABLE `media_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `recording_locations` ADD `observed_size` integer;--> statement-breakpoint
ALTER TABLE `recording_locations` ADD `observed_mtime` real;--> statement-breakpoint
CREATE INDEX `locations_recording` ON `recording_locations` (`recording_id`);--> statement-breakpoint
ALTER TABLE `transcripts` ADD `source_job_id` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `transcripts_source_job_id_unique` ON `transcripts` (`source_job_id`);--> statement-breakpoint
CREATE INDEX `recordings_fingerprint` ON `recordings` (`fast_fingerprint`);--> statement-breakpoint
CREATE INDEX `segments_time` ON `transcript_segments` (`transcript_id`,`start_ms`);