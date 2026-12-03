CREATE TABLE `library_groups` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
ALTER TABLE `storage_directories` ADD `group_id` integer REFERENCES library_groups(id) ON DELETE SET NULL;
--> statement-breakpoint
INSERT INTO library_groups(id,name) VALUES(1,'直播录像');
--> statement-breakpoint
UPDATE storage_directories SET group_id=1 WHERE is_cache=0;
