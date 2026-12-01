ALTER TABLE storage_directories ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE agent_decisions ADD COLUMN result TEXT;
