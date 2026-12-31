CREATE TABLE `integration_state` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`integration` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`last_attempt_at` integer,
	`last_success_at` integer,
	`problem` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `integration_state_integration_unique` ON `integration_state` (`integration`);--> statement-breakpoint
CREATE TABLE `notification` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`dedupe_key` text NOT NULL,
	`kind` text NOT NULL,
	`severity` text,
	`machine_id` text,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`sent_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "notification_kind_allowed" CHECK("notification"."kind" in ('finding', 'recovery', 'daily_summary', 'test')),
	CONSTRAINT "notification_severity_allowed" CHECK("notification"."severity" in ('critical', 'warning', 'notice'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notification_dedupeKey_unique` ON `notification` (`dedupe_key`);--> statement-breakpoint
CREATE INDEX `notification_waiting_index` ON `notification` (`next_attempt_at`) WHERE "notification"."sent_at" is null;--> statement-breakpoint
CREATE INDEX `notification_machine_index` ON `notification` (`machine_id`);--> statement-breakpoint
CREATE TABLE `task_request` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`task_key` text NOT NULL,
	`machine_id` text,
	`requested_at` integer NOT NULL,
	`actor` text NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `task_request_machine_unique` ON `task_request` (`task_key`,`machine_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `task_request_fleet_unique` ON `task_request` (`task_key`) WHERE "task_request"."machine_id" is null;--> statement-breakpoint
ALTER TABLE `check_result` ADD `differences` text;--> statement-breakpoint
ALTER TABLE `check_result` ADD `unknown_since` integer;--> statement-breakpoint
ALTER TABLE `check_result` ADD `last_known_status` text;--> statement-breakpoint
ALTER TABLE `check_result` ADD `last_known_severity` text;--> statement-breakpoint
ALTER TABLE `firewall_state` ADD `ipv6` integer;--> statement-breakpoint
ALTER TABLE `update_state` ADD `held_packages` text;--> statement-breakpoint
ALTER TABLE `update_state` ADD `paid_plan_count` integer;--> statement-breakpoint
ALTER TABLE `update_state` ADD `restart_needed_since` integer;--> statement-breakpoint
ALTER TABLE `update_state` ADD `last_auto_success_at` integer;--> statement-breakpoint
ALTER TABLE `schedule` ADD `applied_at` integer;--> statement-breakpoint
ALTER TABLE `schedule` ADD `apply_problem` text;