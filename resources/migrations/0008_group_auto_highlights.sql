ALTER TABLE `library_groups` ADD `auto_highlights` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `library_groups` ADD `highlight_skill` text;
--> statement-breakpoint
UPDATE library_groups SET auto_highlights=1 WHERE id=1 AND EXISTS (
  SELECT 1 FROM media_settings WHERE key='agent' AND json_type(value,'$.autoSummary')='true'
);
