PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_publish_tasks` (
	`id` integer PRIMARY KEY NOT NULL,
	`asset_id` integer NOT NULL,
	`account_id` integer,
	`account_name` text,
	`job_id` integer,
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
	FOREIGN KEY (`account_id`) REFERENCES `publish_accounts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_publish_tasks`("id", "asset_id", "account_id", "account_name", "job_id", "platform", "title", "description", "tags_json", "cover_path", "platform_extra_json", "status", "remote_video_id", "remote_url", "error_message", "published_at") SELECT "id", "asset_id", "account_id", (SELECT nickname FROM publish_accounts WHERE publish_accounts.id=publish_tasks.account_id), NULL, "platform", "title", "description", "tags_json", "cover_path", "platform_extra_json", "status", "remote_video_id", "remote_url", "error_message", "published_at" FROM `publish_tasks`;--> statement-breakpoint
DROP TABLE `publish_tasks`;--> statement-breakpoint
ALTER TABLE `__new_publish_tasks` RENAME TO `publish_tasks`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
ALTER TABLE `publish_accounts` ADD `remote_uid` text;