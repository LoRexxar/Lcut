ALTER TABLE `storage_directories` ADD `auto_highlights` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE storage_directories SET auto_highlights = 1
WHERE NOT is_cache AND group_id IN (SELECT id FROM library_groups WHERE auto_highlights = 1);
