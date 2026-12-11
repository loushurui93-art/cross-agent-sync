ALTER TABLE `conversations` ADD COLUMN `cwd` text;
--> statement-breakpoint
ALTER TABLE `conversations` ADD COLUMN `updated_at` text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `conversations_updated_idx` ON `conversations` (`updated_at` DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `conversations_agent_external_idx` ON `conversations` (`agent_id`, `external_id`);
