-- What runs inside a Proxmox node was a machine that Fleet had made, and is a guest now. The next look at the node fills the new
-- table. A machine that somebody changed is kept, because its notes and other fields are nowhere else.
CREATE TABLE `__made_by_fleet` AS
	SELECT `machine`.`id` FROM `machine`
		INNER JOIN `machine` AS `node` ON `node`.`id` = `machine`.`parent_id`
		INNER JOIN `role` ON `role`.`id` = `node`.`primary_role_id` AND `role`.`code` = 'pve'
	WHERE `machine`.`kind` IN ('vm', 'lxc') AND `machine`.`lifecycle` = 'unassigned' AND `machine`.`name` IS NULL
		AND NOT EXISTS (SELECT 1 FROM `event` WHERE `event`.`machine_id` = `machine`.`id` AND `event`.`actor` <> 'fleet')
		AND NOT EXISTS (SELECT 1 FROM `job` WHERE `job`.`machine_id` = `machine`.`id`)
		AND NOT EXISTS (SELECT 1 FROM `ssh_access` WHERE `ssh_access`.`machine_id` = `machine`.`id`)
		AND NOT EXISTS (SELECT 1 FROM `dns_record` WHERE `dns_record`.`machine_id` = `machine`.`id`);--> statement-breakpoint
DELETE FROM `integration_link` WHERE `integration` = 'proxmox';--> statement-breakpoint
-- By hand, because foreign keys are off while migrations run.
DELETE FROM `machine_address` WHERE `machine_id` IN (SELECT `id` FROM `__made_by_fleet`);--> statement-breakpoint
UPDATE `event` SET `machine_id` = NULL WHERE `machine_id` IN (SELECT `id` FROM `__made_by_fleet`);--> statement-breakpoint
DELETE FROM `machine` WHERE `id` IN (SELECT `id` FROM `__made_by_fleet`);--> statement-breakpoint
DROP TABLE `__made_by_fleet`;--> statement-breakpoint
UPDATE `snapshot` SET `payload` = json_remove(`payload`, '$.guests') WHERE `integration` = 'proxmox';--> statement-breakpoint
INSERT INTO `event` (`id`, `created_at`, `updated_at`, `machine_id`, `type`, `message`, `actor`)
	SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
		cast(unixepoch('subsec') * 1000 as integer), cast(unixepoch('subsec') * 1000 as integer), `machine`.`id`, 'machine_changed',
		CASE `machine`.`kind` WHEN 'vm' THEN 'This was the virtual machine ' ELSE 'This was the container ' END
			|| coalesce(`machine`.`name`, `machine`.`provider_label`, 'without a name') || coalesce(' on ' || `parent`.`name`, '')
			|| '. Fleet shows what runs on a Proxmox node only on the page of the node now. This entry is kept, but Fleet does not update it from the node any more',
		'fleet'
	FROM `machine` LEFT JOIN `machine` AS `parent` ON `parent`.`id` = `machine`.`parent_id`
	WHERE `machine`.`kind` IN ('vm', 'lxc');--> statement-breakpoint
UPDATE `machine` SET `kind` = 'other' WHERE `kind` IN ('vm', 'lxc');--> statement-breakpoint
CREATE TABLE `guest` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`node_id` text NOT NULL,
	`number` integer NOT NULL,
	`kind` text NOT NULL,
	`name` text,
	`state` text NOT NULL,
	`is_template` integer NOT NULL,
	`cores` integer,
	`ram_mb` integer,
	`disks` text NOT NULL,
	`disk_total_gb` integer,
	`bridges` text NOT NULL,
	`addresses` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`gone_at` integer,
	FOREIGN KEY (`node_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "guest_kind_allowed" CHECK("guest"."kind" in ('vm', 'lxc'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `guest_number_unique` ON `guest` (`node_id`,`number`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_machine` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`name` text,
	`primary_role_id` text,
	`location_id` text,
	`sequence` integer,
	`identifier` text,
	`kind` text NOT NULL,
	`is_central` integer DEFAULT false NOT NULL,
	`hosting` text DEFAULT 'provider' NOT NULL,
	`always_on` integer DEFAULT true NOT NULL,
	`lifecycle` text DEFAULT 'unassigned' NOT NULL,
	`provider_id` text,
	`is_home_gateway` integer DEFAULT false NOT NULL,
	`manage_level` text DEFAULT 'record' NOT NULL,
	`tailnet_name` text,
	`fqdn` text,
	`detected_location` text,
	`detected_network` text,
	`os` text,
	`arch` text,
	`virtualization` text,
	`purpose` text,
	`notes` text,
	`accepts_new_services` integer DEFAULT false NOT NULL,
	`placement_notes` text,
	`product_name` text,
	`price_cents` integer,
	`term_months` integer,
	`renewal_date` text,
	`provider_label` text,
	`console_url` text,
	`threads` integer,
	`cpu_model` text,
	`cpu_ghz` real,
	`ram_mb` integer,
	`disks` text,
	`disk_total_gb` integer,
	`specs_source` text DEFAULT 'none' NOT NULL,
	`specs_detected_at` integer,
	`network_gbps` real,
	`traffic_allowance_tb` real,
	`traffic_unmetered` integer DEFAULT false NOT NULL,
	`traffic_reset_day` integer,
	`traffic_counting` text DEFAULT 'unknown' NOT NULL,
	FOREIGN KEY (`primary_role_id`) REFERENCES `role`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`location_id`) REFERENCES `location`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`provider_id`) REFERENCES `provider`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "machine_kind_allowed" CHECK("__new_machine"."kind" in ('vps', 'dedicated', 'network_device', 'sftp', 'other')),
	CONSTRAINT "machine_hosting_allowed" CHECK("__new_machine"."hosting" in ('provider', 'home')),
	CONSTRAINT "machine_lifecycle_allowed" CHECK("__new_machine"."lifecycle" in ('unassigned', 'awaiting_ip', 'draft', 'bootstrapping', 'active', 'failed', 'retired')),
	CONSTRAINT "machine_manage_level_allowed" CHECK("__new_machine"."manage_level" in ('record', 'monitor', 'manage')),
	CONSTRAINT "machine_virtualization_allowed" CHECK("__new_machine"."virtualization" in ('kvm', 'lxc', 'bare_metal', 'other')),
	CONSTRAINT "machine_specs_source_allowed" CHECK("__new_machine"."specs_source" in ('detected', 'none')),
	CONSTRAINT "machine_traffic_counting_allowed" CHECK("__new_machine"."traffic_counting" in ('unknown', 'in_and_out', 'out_only', 'larger_of_in_or_out')),
	CONSTRAINT "machine_name_format" CHECK("__new_machine"."name" glob '[a-z]*' and "__new_machine"."name" not glob '*[^a-z0-9-]*' and length("__new_machine"."name") between 2 and 63),
	CONSTRAINT "machine_identifier_format" CHECK("__new_machine"."identifier" glob '[a-z][a-z][a-z][0-9][0-9].[a-z0-9][a-z0-9][a-z0-9]'),
	CONSTRAINT "machine_sequence_range" CHECK("__new_machine"."sequence" between 1 and 99),
	CONSTRAINT "machine_identifier_complete" CHECK(("__new_machine"."identifier" is null and "__new_machine"."sequence" is null) or ("__new_machine"."identifier" is not null and "__new_machine"."sequence" is not null and "__new_machine"."primary_role_id" is not null and "__new_machine"."location_id" is not null)),
	CONSTRAINT "machine_assigned_complete" CHECK("__new_machine"."lifecycle" = 'unassigned' or ("__new_machine"."name" is not null and "__new_machine"."location_id" is not null and ("__new_machine"."primary_role_id" is not null or "__new_machine"."kind" = 'network_device'))),
	CONSTRAINT "machine_central_not_retired" CHECK(not ("__new_machine"."is_central" = 1 and "__new_machine"."lifecycle" = 'retired')),
	CONSTRAINT "machine_home_gateway_at_home" CHECK("__new_machine"."is_home_gateway" = 0 or "__new_machine"."hosting" = 'home'),
	CONSTRAINT "machine_unmetered_has_no_allowance" CHECK("__new_machine"."traffic_unmetered" = 0 or "__new_machine"."traffic_allowance_tb" is null),
	CONSTRAINT "machine_traffic_reset_day_range" CHECK("__new_machine"."traffic_reset_day" between 1 and 31),
	CONSTRAINT "machine_price_not_negative" CHECK("__new_machine"."price_cents" >= 0),
	CONSTRAINT "machine_term_positive" CHECK("__new_machine"."term_months" > 0)
);
--> statement-breakpoint
INSERT INTO `__new_machine`("id", "created_at", "updated_at", "name", "primary_role_id", "location_id", "sequence", "identifier", "kind", "is_central", "hosting", "always_on", "lifecycle", "provider_id", "is_home_gateway", "manage_level", "tailnet_name", "fqdn", "detected_location", "detected_network", "os", "arch", "virtualization", "purpose", "notes", "accepts_new_services", "placement_notes", "product_name", "price_cents", "term_months", "renewal_date", "provider_label", "console_url", "threads", "cpu_model", "cpu_ghz", "ram_mb", "disks", "disk_total_gb", "specs_source", "specs_detected_at", "network_gbps", "traffic_allowance_tb", "traffic_unmetered", "traffic_reset_day", "traffic_counting") SELECT "id", "created_at", "updated_at", "name", "primary_role_id", "location_id", "sequence", "identifier", "kind", "is_central", "hosting", "always_on", "lifecycle", "provider_id", "is_home_gateway", "manage_level", "tailnet_name", "fqdn", "detected_location", "detected_network", "os", "arch", "virtualization", "purpose", "notes", "accepts_new_services", "placement_notes", "product_name", "price_cents", "term_months", "renewal_date", "provider_label", "console_url", "threads", "cpu_model", "cpu_ghz", "ram_mb", "disks", "disk_total_gb", "specs_source", "specs_detected_at", "network_gbps", "traffic_allowance_tb", "traffic_unmetered", "traffic_reset_day", "traffic_counting" FROM `machine`;--> statement-breakpoint
DROP TABLE `machine`;--> statement-breakpoint
ALTER TABLE `__new_machine` RENAME TO `machine`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_name_unique` ON `machine` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `machine_identifier_unique` ON `machine` (`identifier`);--> statement-breakpoint
CREATE UNIQUE INDEX `machine_central_unique` ON `machine` (`is_central`) WHERE "machine"."is_central" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_sequence_unique` ON `machine` (`primary_role_id`,`location_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `machine_location_index` ON `machine` (`location_id`);--> statement-breakpoint
CREATE INDEX `machine_provider_index` ON `machine` (`provider_id`);