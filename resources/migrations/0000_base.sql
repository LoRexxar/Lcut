CREATE TABLE `extracted_clips` (
	`id` integer PRIMARY KEY NOT NULL,
	`recording_id` integer NOT NULL,
	`highlight_id` integer,
	`title` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`extract_mode` text DEFAULT 'lossless' NOT NULL,
	`video_path` text NOT NULL,
	`subtitle_srt_path` text,
	`file_size` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`highlight_id`) REFERENCES `highlights`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `highlights` (
	`id` integer PRIMARY KEY NOT NULL,
	`recording_id` integer NOT NULL,
	`source` text NOT NULL,
	`title` text NOT NULL,
	`reason` text,
	`score` real,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`tags_json` text,
	`status` text DEFAULT 'candidate' NOT NULL,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` integer PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`payload_json` text NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`progress` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`last_error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `jobs_dispatch` ON `jobs` (`type`,`status`,`priority`,`id`);--> statement-breakpoint
CREATE TABLE `nas_connections` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`smb_host` text,
	`smb_share` text,
	`webdav_url` text,
	`credential_ref` text,
	`prefer_protocol` text DEFAULT 'smb_first' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `publish_accounts` (
	`id` integer PRIMARY KEY NOT NULL,
	`platform` text NOT NULL,
	`nickname` text NOT NULL,
	`auth_store_ref` text,
	`auth_status` text,
	`last_checked_at` integer
);
--> statement-breakpoint
CREATE TABLE `publish_assets` (
	`id` integer PRIMARY KEY NOT NULL,
	`source_type` text NOT NULL,
	`extracted_clip_id` integer,
	`recording_id` integer,
	`title` text NOT NULL,
	`file_path` text NOT NULL,
	`cover_path` text,
	`duration_ms` integer,
	`notes` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`extracted_clip_id`) REFERENCES `extracted_clips`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `publish_tasks` (
	`id` integer PRIMARY KEY NOT NULL,
	`asset_id` integer NOT NULL,
	`account_id` integer NOT NULL,
	`platform` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`tags_json` text,
	`cover_path` text,
	`platform_extra_json` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`remote_video_id` text,
	`remote_url` text,
	`error_message` text,
	`published_at` integer,
	FOREIGN KEY (`asset_id`) REFERENCES `publish_assets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `publish_accounts`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE TABLE `recording_locations` (
	`id` integer PRIMARY KEY NOT NULL,
	`recording_id` integer NOT NULL,
	`directory_id` integer NOT NULL,
	`relative_path` text NOT NULL,
	`state` text DEFAULT 'present' NOT NULL,
	`verified_at` integer,
	`last_accessed_at` integer,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`directory_id`) REFERENCES `storage_directories`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `location_path` ON `recording_locations` (`directory_id`,`relative_path`);--> statement-breakpoint
CREATE TABLE `recordings` (
	`id` integer PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`streamer_name` text,
	`category` text,
	`recorded_at` integer,
	`duration_ms` integer,
	`file_size` integer,
	`fast_fingerprint` text,
	`video_codec` text,
	`audio_codec` text,
	`width` integer,
	`height` integer,
	`fps` real,
	`thumb_path` text,
	`sprite_path` text,
	`summary_md` text,
	`tags_json` text,
	`asr_status` text DEFAULT 'pending' NOT NULL,
	`sync_status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `storage_directories` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`nas_connection_id` integer,
	`path` text NOT NULL,
	`default_streamer` text,
	`default_category` text,
	`watch_enabled` integer DEFAULT false NOT NULL,
	`index_only` integer DEFAULT false NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`nas_connection_id`) REFERENCES `nas_connections`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `sync_rules` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`source_dir_id` integer NOT NULL,
	`target_dir_id` integer NOT NULL,
	`mode` text NOT NULL,
	`trigger` text NOT NULL,
	`preserve_subdirs` integer DEFAULT true NOT NULL,
	`evict_local_after_verify` integer DEFAULT false NOT NULL,
	`bwlimit_mbps` real,
	`enabled` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`source_dir_id`) REFERENCES `storage_directories`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`target_dir_id`) REFERENCES `storage_directories`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE TABLE `transcript_chunks` (
	`id` integer PRIMARY KEY NOT NULL,
	`transcript_id` integer NOT NULL,
	`recording_id` integer NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`chunk_text` text NOT NULL,
	`embedding_model` text,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`transcript_id`) REFERENCES `transcripts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `chunks_transcript` ON `transcript_chunks` (`transcript_id`,`start_ms`);--> statement-breakpoint
CREATE TABLE `transcript_segments` (
	`id` integer PRIMARY KEY NOT NULL,
	`transcript_id` integer NOT NULL,
	`recording_id` integer NOT NULL,
	`seq` integer NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`text` text NOT NULL,
	`edited_text` text,
	`confidence` real,
	FOREIGN KEY (`transcript_id`) REFERENCES `transcripts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `segments_sequence` ON `transcript_segments` (`transcript_id`,`seq`);--> statement-breakpoint
CREATE TABLE `transcripts` (
	`id` integer PRIMARY KEY NOT NULL,
	`recording_id` integer NOT NULL,
	`engine` text NOT NULL,
	`language` text DEFAULT 'zh' NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`segment_count` integer DEFAULT 0 NOT NULL,
	`word_count` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `transcripts_recording` ON `transcripts` (`recording_id`);--> statement-breakpoint
CREATE TABLE `vault_entries` (
	`id` integer PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`ciphertext` blob NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vault_key` ON `vault_entries` (`key`);