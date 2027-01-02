CREATE TABLE `finished_work` (
	`id` text PRIMARY KEY NOT NULL,
	`text` text NOT NULL,
	`quote` text NOT NULL,
	`repo` text,
	`agent` text,
	`session` text NOT NULL,
	`at` text NOT NULL,
	`updated_at` text NOT NULL,
	`removed_at` text,
	`external_id` text
);
--> statement-breakpoint
CREATE INDEX `idx_finished_work_at` ON `finished_work` (`at`);--> statement-breakpoint
CREATE INDEX `idx_finished_work_session` ON `finished_work` (`session`);--> statement-breakpoint
CREATE INDEX `idx_finished_work_updated` ON `finished_work` (`updated_at`);