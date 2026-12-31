ALTER TABLE `job` ADD `queued_at` integer;--> statement-breakpoint
ALTER TABLE `schedule_run` ADD `timings` text;--> statement-breakpoint
CREATE INDEX `schedule_run_started_at_index` ON `schedule_run` (`started_at`);--> statement-breakpoint
CREATE INDEX `job_step_times_index` ON `job_step` (`job_id`,`key`,`status`,`started_at`,`finished_at`);