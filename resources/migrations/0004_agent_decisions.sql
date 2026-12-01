CREATE TABLE `agent_decisions` (
	`card` text PRIMARY KEY NOT NULL,
	`session` text NOT NULL,
	`status` text NOT NULL,
	`jobs` text NOT NULL,
	`draft` text
);
