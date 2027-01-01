CREATE TABLE `monitor_state` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`monitor_id` text NOT NULL,
	`address_family` text NOT NULL,
	`state` text NOT NULL,
	`state_since` integer NOT NULL,
	`failures_in_a_row` integer DEFAULT 0 NOT NULL,
	`locations_failing` text NOT NULL,
	`certificate_expires_at` integer,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "monitor_state_address_family_allowed" CHECK("monitor_state"."address_family" in ('ipv4', 'ipv6')),
	CONSTRAINT "monitor_state_state_allowed" CHECK("monitor_state"."state" in ('up', 'partial', 'down', 'unknown'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_state_unique` ON `monitor_state` (`monitor_id`,`address_family`);--> statement-breakpoint
DROP INDEX `incident_open_unique`;--> statement-breakpoint
ALTER TABLE `incident` ADD `address_family` text NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `incident_open_unique` ON `incident` (`monitor_id`,`address_family`) WHERE "incident"."ended_at" is null;--> statement-breakpoint
DROP INDEX `monitor_result_hour_unique`;--> statement-breakpoint
ALTER TABLE `monitor_result_hour` ADD `address_family` text NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_result_hour_unique` ON `monitor_result_hour` (`monitor_id`,`from_machine_id`,`address_family`,`hour_start`);--> statement-breakpoint
ALTER TABLE `disk_health` ADD `pending_sectors` integer;--> statement-breakpoint
ALTER TABLE `sftp_endpoint` ADD `key_type` text;--> statement-breakpoint
ALTER TABLE `sftp_endpoint` ADD `status` text DEFAULT 'untested' NOT NULL;--> statement-breakpoint
ALTER TABLE `monitor_result` ADD `address_family` text NOT NULL;