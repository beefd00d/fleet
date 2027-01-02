CREATE TABLE `poll_hour` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`task_key` text NOT NULL,
	`hour` integer NOT NULL,
	`runs` integer NOT NULL,
	`succeeded_runs` integer NOT NULL,
	`failed_runs` integer NOT NULL,
	`succeeded_time` integer NOT NULL,
	`failed_time` integer NOT NULL,
	`slowest_succeeded` integer NOT NULL,
	`slowest_failed` integer NOT NULL,
	`succeeded_buckets` text NOT NULL,
	`failed_buckets` text NOT NULL,
	`last_at` integer NOT NULL,
	`last_state` text NOT NULL,
	CONSTRAINT "poll_hour_last_state_allowed" CHECK("poll_hour"."last_state" in ('succeeded', 'failed', 'skipped', 'interrupted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `poll_hour_unique` ON `poll_hour` (`task_key`,`hour`);--> statement-breakpoint
-- The index reads the JSON of every row, and a damaged one would stop the update.
UPDATE `schedule_run` SET `timings` = NULL WHERE `timings` IS NOT NULL AND NOT json_valid(`timings`);--> statement-breakpoint
CREATE INDEX `schedule_run_times_index` ON `schedule_run` (`task_key`,`started_at`,`machine_id`,`result`,`finished_at`,`due_at`,"timings" ->> '$.waited',"timings" ->> '$.waits.limit',"timings" ->> '$.isCutOff');