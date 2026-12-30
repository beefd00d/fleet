-- Proxmox and TrueNAS are main roles now. A machine with another main role keeps it, because its identifier has it.
-- A new database has no roles yet and gets them all from the first data.
INSERT INTO `role` (`id`, `created_at`, `updated_at`, `name`, `code`, `color`, `hint_summary`, `hint_matters_most`, `hint_matters_less`, `hint_starting_point`, `starting_ram_mb`)
	SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
		cast(unixepoch('subsec') * 1000 as integer), cast(unixepoch('subsec') * 1000 as integer),
		'TrueNAS', 'nas', 'geekblue', 'Matching disks, and RAM for the cache',
		'Number and size of matching disks, RAM, ECC memory, a disk controller without its own RAID',
		'CPU speed, disk speed', 'Dedicated, 16 GB RAM, 2 or more matching disks, and a small disk for the system', 16384
	WHERE EXISTS (SELECT 1 FROM `setting` WHERE `key` = 'first_data_added_at')
		AND NOT EXISTS (SELECT 1 FROM `role` WHERE `code` = 'nas' OR `name` = 'TrueNAS');--> statement-breakpoint
UPDATE `machine` SET `primary_role_id` = (SELECT `id` FROM `role` WHERE `code` = 'pve') WHERE `kind` = 'proxmox_node' AND `primary_role_id` IS NULL;--> statement-breakpoint
UPDATE `machine` SET `primary_role_id` = (SELECT `id` FROM `role` WHERE `code` = 'nas') WHERE `kind` = 'truenas' AND `primary_role_id` IS NULL;--> statement-breakpoint
-- The others are ordinary servers for Fleet from now on, so their page says what they were.
INSERT INTO `event` (`id`, `created_at`, `updated_at`, `machine_id`, `type`, `message`, `actor`)
	SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
		cast(unixepoch('subsec') * 1000 as integer), cast(unixepoch('subsec') * 1000 as integer), `machine`.`id`, 'machine_changed',
		CASE `machine`.`kind`
			WHEN 'truenas' THEN 'The kind was TrueNAS and is Dedicated server now. If TrueNAS runs on it, change its main role to TrueNAS, because Fleet treats it as an ordinary server until then'
			ELSE 'The kind was Proxmox node and is Dedicated server now. If Proxmox runs on it, change its main role to Proxmox node, because Fleet treats it as an ordinary server until then'
		END, 'fleet'
	FROM `machine` INNER JOIN `role` ON `role`.`id` = `machine`.`primary_role_id`
	WHERE (`machine`.`kind` = 'proxmox_node' AND `role`.`code` <> 'pve') OR (`machine`.`kind` = 'truenas' AND `role`.`code` <> 'nas');--> statement-breakpoint
UPDATE `machine` SET `kind` = 'dedicated' WHERE `kind` IN ('proxmox_node', 'truenas');--> statement-breakpoint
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
	`parent_id` text,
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
	FOREIGN KEY (`parent_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`provider_id`) REFERENCES `provider`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "machine_kind_allowed" CHECK("__new_machine"."kind" in ('vps', 'dedicated', 'network_device', 'sftp', 'vm', 'lxc', 'other')),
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
	CONSTRAINT "machine_assigned_complete" CHECK("__new_machine"."lifecycle" = 'unassigned' or ("__new_machine"."name" is not null and "__new_machine"."primary_role_id" is not null and "__new_machine"."location_id" is not null)),
	CONSTRAINT "machine_central_not_retired" CHECK(not ("__new_machine"."is_central" = 1 and "__new_machine"."lifecycle" = 'retired')),
	CONSTRAINT "machine_home_gateway_at_home" CHECK("__new_machine"."is_home_gateway" = 0 or "__new_machine"."hosting" = 'home'),
	CONSTRAINT "machine_not_own_parent" CHECK("__new_machine"."parent_id" <> "__new_machine"."id"),
	CONSTRAINT "machine_unmetered_has_no_allowance" CHECK("__new_machine"."traffic_unmetered" = 0 or "__new_machine"."traffic_allowance_tb" is null),
	CONSTRAINT "machine_traffic_reset_day_range" CHECK("__new_machine"."traffic_reset_day" between 1 and 31),
	CONSTRAINT "machine_price_not_negative" CHECK("__new_machine"."price_cents" >= 0),
	CONSTRAINT "machine_term_positive" CHECK("__new_machine"."term_months" > 0)
);
--> statement-breakpoint
INSERT INTO `__new_machine`("id", "created_at", "updated_at", "name", "primary_role_id", "location_id", "sequence", "identifier", "kind", "is_central", "hosting", "always_on", "parent_id", "lifecycle", "provider_id", "is_home_gateway", "manage_level", "tailnet_name", "fqdn", "detected_location", "detected_network", "os", "arch", "virtualization", "purpose", "notes", "accepts_new_services", "placement_notes", "product_name", "price_cents", "term_months", "renewal_date", "provider_label", "console_url", "threads", "cpu_model", "cpu_ghz", "ram_mb", "disks", "disk_total_gb", "specs_source", "specs_detected_at", "network_gbps", "traffic_allowance_tb", "traffic_unmetered", "traffic_reset_day", "traffic_counting") SELECT "id", "created_at", "updated_at", "name", "primary_role_id", "location_id", "sequence", "identifier", "kind", "is_central", "hosting", "always_on", "parent_id", "lifecycle", "provider_id", "is_home_gateway", "manage_level", "tailnet_name", "fqdn", "detected_location", "detected_network", "os", "arch", "virtualization", "purpose", "notes", "accepts_new_services", "placement_notes", "product_name", "price_cents", "term_months", "renewal_date", "provider_label", "console_url", "threads", "cpu_model", "cpu_ghz", "ram_mb", "disks", "disk_total_gb", "specs_source", "specs_detected_at", "network_gbps", "traffic_allowance_tb", "traffic_unmetered", "traffic_reset_day", "traffic_counting" FROM `machine`;--> statement-breakpoint
DROP TABLE `machine`;--> statement-breakpoint
ALTER TABLE `__new_machine` RENAME TO `machine`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_name_unique` ON `machine` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `machine_identifier_unique` ON `machine` (`identifier`);--> statement-breakpoint
CREATE UNIQUE INDEX `machine_central_unique` ON `machine` (`is_central`) WHERE "machine"."is_central" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_sequence_unique` ON `machine` (`primary_role_id`,`location_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `machine_location_index` ON `machine` (`location_id`);--> statement-breakpoint
CREATE INDEX `machine_parent_index` ON `machine` (`parent_id`);--> statement-breakpoint
CREATE INDEX `machine_provider_index` ON `machine` (`provider_id`);