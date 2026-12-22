CREATE TABLE `highlight_runs` (
	`job_id` integer PRIMARY KEY NOT NULL,
	`recording_id` integer NOT NULL,
	`skill` text NOT NULL,
	`identity` text NOT NULL,
	`status_json` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `highlight_runs_scope` ON `highlight_runs` (`recording_id`,`skill`,`job_id`);--> statement-breakpoint
CREATE TABLE `highlight_steps` (
	`job_id` integer NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`job_id`, `key`),
	FOREIGN KEY (`job_id`) REFERENCES `highlight_runs`(`job_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `highlights` ADD `analysis_job_id` integer;