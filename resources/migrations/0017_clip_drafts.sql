CREATE TABLE `clip_drafts` (
	`id` integer PRIMARY KEY NOT NULL,
	`recording_id` integer,
	`asset_id` integer,
	`range_json` text NOT NULL,
	`caption_json` text,
	`music_json` text,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `extracted_clips` ADD `segments_json` text;