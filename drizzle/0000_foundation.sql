CREATE TABLE `fleet_key` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`type` text NOT NULL,
	`public_key` text NOT NULL,
	`fingerprint` text NOT NULL,
	`retired_at` integer,
	CONSTRAINT "fleet_key_type_allowed" CHECK("fleet_key"."type" in ('ed25519', 'rsa4096'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `fleet_key_fingerprint_unique` ON `fleet_key` (`fingerprint`);--> statement-breakpoint
CREATE TABLE `location` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`unlocode` text,
	`country` text NOT NULL,
	`code` text NOT NULL,
	`city` text NOT NULL,
	`region` text,
	`common` integer DEFAULT false NOT NULL,
	`in_use` integer DEFAULT false NOT NULL,
	CONSTRAINT "location_code_format" CHECK("location"."code" glob '[a-z0-9][a-z0-9][a-z0-9]')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `location_unlocode_unique` ON `location` (`unlocode`);--> statement-breakpoint
CREATE UNIQUE INDEX `location_code_in_use_unique` ON `location` (`code`) WHERE "location"."in_use" = 1;--> statement-breakpoint
CREATE INDEX `location_code_index` ON `location` (`code`);--> statement-breakpoint
CREATE INDEX `location_city_index` ON `location` ("city" collate nocase);--> statement-breakpoint
CREATE TABLE `provider` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`name` text NOT NULL,
	`website` text,
	`dashboard_url` text,
	`notes` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_name_unique` ON `provider` (`name`);--> statement-breakpoint
CREATE TABLE `provider_key` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`provider_id` text NOT NULL,
	`fleet_key_id` text NOT NULL,
	`uploaded_at` integer NOT NULL,
	FOREIGN KEY (`provider_id`) REFERENCES `provider`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`fleet_key_id`) REFERENCES `fleet_key`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_key_unique` ON `provider_key` (`provider_id`,`fleet_key_id`);--> statement-breakpoint
CREATE TABLE `reserved_label` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`name` text NOT NULL,
	`identifier` text,
	CONSTRAINT "reserved_label_identifier_format" CHECK("reserved_label"."identifier" glob '[a-z][a-z][a-z][0-9][0-9].[a-z0-9][a-z0-9][a-z0-9]')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reserved_label_name_unique` ON `reserved_label` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `reserved_label_identifier_unique` ON `reserved_label` (`identifier`);--> statement-breakpoint
CREATE TABLE `role` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`name` text NOT NULL,
	`code` text NOT NULL,
	`color` text NOT NULL,
	`description` text,
	`hint_summary` text,
	`hint_matters_most` text,
	`hint_matters_less` text,
	`hint_starting_point` text,
	`starting_threads` integer,
	`starting_ram_mb` integer,
	`starting_disk_gb` integer,
	CONSTRAINT "role_code_format" CHECK("role"."code" glob '[a-z][a-z][a-z]')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `role_name_unique` ON `role` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `role_code_unique` ON `role` (`code`);--> statement-breakpoint
CREATE TABLE `setting` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `setting_key_unique` ON `setting` (`key`);--> statement-breakpoint
CREATE TABLE `benchmark_run` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`trigger` text NOT NULL,
	`status` text,
	`skip_reason` text,
	`test_version` text NOT NULL,
	`tool_versions` text,
	`load_before` real,
	`steal_percent` real,
	`results` text,
	`machine_then` text NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "benchmark_run_trigger_allowed" CHECK("benchmark_run"."trigger" in ('schedule', 'manual', 'setup')),
	CONSTRAINT "benchmark_run_status_allowed" CHECK("benchmark_run"."status" in ('ok', 'skipped', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `benchmark_run_machine_index` ON `benchmark_run` (`machine_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `check_result` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`check_key` text NOT NULL,
	`status` text NOT NULL,
	`severity` text NOT NULL,
	`actual` text,
	`first_seen_at` integer NOT NULL,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "check_result_status_allowed" CHECK("check_result"."status" in ('ok', 'changed', 'unknown')),
	CONSTRAINT "check_result_severity_allowed" CHECK("check_result"."severity" in ('critical', 'warning', 'notice'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `check_result_unique` ON `check_result` (`machine_id`,`check_key`);--> statement-breakpoint
CREATE TABLE `disk_health` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`device` text NOT NULL,
	`serial` text DEFAULT '' NOT NULL,
	`model` text,
	`kind` text,
	`smart_ok` integer,
	`wear_percent` real,
	`media_errors` integer,
	`reallocated` integer,
	`temperature_c` real,
	`power_on_hours` integer,
	`error_log_count` integer,
	`last_self_test` text,
	`checked_on` text NOT NULL,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `disk_health_unique` ON `disk_health` (`machine_id`,`device`,`serial`,`checked_on`);--> statement-breakpoint
CREATE TABLE `expected_state` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`check_key` text NOT NULL,
	`expected` text NOT NULL,
	`set_by` text NOT NULL,
	`reason` text,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "expected_state_set_by_allowed" CHECK("expected_state"."set_by" in ('setup', 'owner'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `expected_state_unique` ON `expected_state` (`machine_id`,`check_key`);--> statement-breakpoint
CREATE TABLE `firewall_state` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`type` text NOT NULL,
	`active` integer,
	`starts_on_boot` integer,
	`default_in` text,
	`default_out` text,
	`logging` text,
	`rules` text NOT NULL,
	`docker_rules_present` integer,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "firewall_state_type_allowed" CHECK("firewall_state"."type" in ('ufw', 'proxmox', 'none'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `firewall_state_machineId_unique` ON `firewall_state` (`machine_id`);--> statement-breakpoint
CREATE TABLE `system_details` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`section` text NOT NULL,
	`data` text NOT NULL,
	`hash` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "system_details_section_allowed" CHECK("system_details"."section" in ('system', 'hardware', 'disks', 'filesystems', 'network', 'firewall', 'open_ports', 'accounts', 'software', 'services_and_schedules', 'containers'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `system_details_unique` ON `system_details` (`machine_id`,`section`,`first_seen_at`);--> statement-breakpoint
CREATE TABLE `update_state` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`security_count` integer,
	`other_count` integer,
	`packages` text NOT NULL,
	`restart_needed` integer,
	`restart_reasons` text NOT NULL,
	`lists_refreshed_at` integer,
	`last_auto_run_at` integer,
	`last_auto_result` text,
	`new_release` text,
	`support_ends` text,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `update_state_machineId_unique` ON `update_state` (`machine_id`);--> statement-breakpoint
CREATE TABLE `certificate` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`names` text NOT NULL,
	`is_wildcard` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`issuer` text,
	`serial` text,
	`fingerprint` text,
	`issued_at` integer,
	`expires_at` integer,
	`renew_at` integer,
	`last_error` text,
	CONSTRAINT "certificate_status_allowed" CHECK("certificate"."status" in ('pending', 'active', 'renewing', 'failed', 'retired'))
);
--> statement-breakpoint
CREATE TABLE `certificate_target` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`certificate_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`method` text NOT NULL,
	`external_id` text,
	`delivered_fingerprint` text,
	`delivered_at` integer,
	`verified_at` integer,
	FOREIGN KEY (`certificate_id`) REFERENCES `certificate`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "certificate_target_method_allowed" CHECK("certificate_target"."method" in ('dokploy', 'files'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `certificate_target_unique` ON `certificate_target` (`certificate_id`,`machine_id`,`method`);--> statement-breakpoint
CREATE INDEX `certificate_target_machine_index` ON `certificate_target` (`machine_id`);--> statement-breakpoint
CREATE TABLE `dns_change` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`dns_record_id` text,
	`domain_id` text NOT NULL,
	`before` text,
	`after` text,
	`reason` text,
	`actor` text NOT NULL,
	`changed_at` integer NOT NULL,
	`result` text NOT NULL,
	FOREIGN KEY (`dns_record_id`) REFERENCES `dns_record`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`domain_id`) REFERENCES `domain`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "dns_change_result_allowed" CHECK("dns_change"."result" in ('pending', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `dns_change_record_index` ON `dns_change` (`dns_record_id`,`changed_at`);--> statement-breakpoint
CREATE INDEX `dns_change_domain_index` ON `dns_change` (`domain_id`,`changed_at`);--> statement-breakpoint
CREATE TABLE `dns_record` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`domain_id` text NOT NULL,
	`external_id` text,
	`type` text NOT NULL,
	`name` text NOT NULL,
	`content` text NOT NULL,
	`ttl` integer DEFAULT 600 NOT NULL,
	`prio` integer,
	`owner` text NOT NULL,
	`machine_id` text,
	`address_mode` text,
	`machine_address_id` text,
	`group_id` text,
	`reach` text,
	`runs_on_machine_id` text,
	`service_id` text,
	`purpose` text,
	`last_synced_at` integer,
	FOREIGN KEY (`domain_id`) REFERENCES `domain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`machine_address_id`) REFERENCES `machine_address`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`runs_on_machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`service_id`) REFERENCES `service`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "dns_record_owner_allowed" CHECK("dns_record"."owner" in ('fleet', 'external')),
	CONSTRAINT "dns_record_address_mode_allowed" CHECK("dns_record"."address_mode" in ('primary', 'specific')),
	CONSTRAINT "dns_record_reach_allowed" CHECK("dns_record"."reach" in ('internet', 'tailnet')),
	CONSTRAINT "dns_record_machine_has_mode" CHECK(("dns_record"."machine_id" is null) = ("dns_record"."address_mode" is null)),
	CONSTRAINT "dns_record_specific_has_address" CHECK(("dns_record"."address_mode" is 'specific') = ("dns_record"."machine_address_id" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `dns_record_external_unique` ON `dns_record` (`domain_id`,`external_id`);--> statement-breakpoint
CREATE INDEX `dns_record_name_index` ON `dns_record` (`domain_id`,`name`);--> statement-breakpoint
CREATE INDEX `dns_record_group_index` ON `dns_record` (`group_id`);--> statement-breakpoint
CREATE INDEX `dns_record_machine_index` ON `dns_record` (`machine_id`);--> statement-breakpoint
CREATE INDEX `dns_record_machine_address_index` ON `dns_record` (`machine_address_id`);--> statement-breakpoint
CREATE INDEX `dns_record_runs_on_index` ON `dns_record` (`runs_on_machine_id`);--> statement-breakpoint
CREATE INDEX `dns_record_service_index` ON `dns_record` (`service_id`);--> statement-breakpoint
CREATE TABLE `domain` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`name` text NOT NULL,
	`provider` text NOT NULL,
	`is_base` integer DEFAULT false NOT NULL,
	`managed` integer DEFAULT false NOT NULL,
	`nameservers_ok` integer,
	`last_synced_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `domain_name_unique` ON `domain` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `domain_base_unique` ON `domain` (`is_base`) WHERE "domain"."is_base" = 1;--> statement-breakpoint
CREATE TABLE `discovered_item` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`integration` text NOT NULL,
	`external_id` text NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'new' NOT NULL,
	CONSTRAINT "discovered_item_status_allowed" CHECK("discovered_item"."status" in ('new', 'linked', 'ignored'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `discovered_item_unique` ON `discovered_item` (`integration`,`external_id`);--> statement-breakpoint
CREATE TABLE `guide_progress` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`guide` text NOT NULL,
	`guide_version` text NOT NULL,
	`step` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`override_reason` text,
	`completed_at` integer,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "guide_progress_status_allowed" CHECK("guide_progress"."status" in ('open', 'completed', 'skipped', 'overridden')),
	CONSTRAINT "guide_progress_override_reason" CHECK("guide_progress"."status" <> 'overridden' or "guide_progress"."override_reason" is not null)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `guide_progress_unique` ON `guide_progress` (`machine_id`,`guide`,`step`);--> statement-breakpoint
CREATE TABLE `identifier_history` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text,
	`identifier` text NOT NULL,
	`changed_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `identifier_history_identifier_unique` ON `identifier_history` (`identifier`);--> statement-breakpoint
CREATE INDEX `identifier_history_machine_index` ON `identifier_history` (`machine_id`);--> statement-breakpoint
CREATE TABLE `integration_link` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`integration` text NOT NULL,
	`external_id` text NOT NULL,
	`match_method` text NOT NULL,
	`last_seen_at` integer,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "integration_link_match_method_allowed" CHECK("integration_link"."match_method" in ('auto', 'manual'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `integration_link_external_unique` ON `integration_link` (`integration`,`external_id`);--> statement-breakpoint
CREATE INDEX `integration_link_machine_index` ON `integration_link` (`machine_id`);--> statement-breakpoint
CREATE TABLE `machine` (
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
	CONSTRAINT "machine_kind_allowed" CHECK("machine"."kind" in ('vps', 'dedicated', 'proxmox_node', 'truenas', 'network_device', 'sftp', 'vm', 'lxc', 'other')),
	CONSTRAINT "machine_hosting_allowed" CHECK("machine"."hosting" in ('provider', 'home')),
	CONSTRAINT "machine_lifecycle_allowed" CHECK("machine"."lifecycle" in ('unassigned', 'awaiting_ip', 'draft', 'bootstrapping', 'active', 'failed', 'retired')),
	CONSTRAINT "machine_manage_level_allowed" CHECK("machine"."manage_level" in ('record', 'monitor', 'manage')),
	CONSTRAINT "machine_virtualization_allowed" CHECK("machine"."virtualization" in ('kvm', 'lxc', 'bare_metal', 'other')),
	CONSTRAINT "machine_specs_source_allowed" CHECK("machine"."specs_source" in ('detected', 'none')),
	CONSTRAINT "machine_traffic_counting_allowed" CHECK("machine"."traffic_counting" in ('unknown', 'in_and_out', 'out_only', 'larger_of_in_or_out')),
	CONSTRAINT "machine_name_format" CHECK("machine"."name" glob '[a-z]*' and "machine"."name" not glob '*[^a-z0-9-]*' and length("machine"."name") between 2 and 63),
	CONSTRAINT "machine_identifier_format" CHECK("machine"."identifier" glob '[a-z][a-z][a-z][0-9][0-9].[a-z0-9][a-z0-9][a-z0-9]'),
	CONSTRAINT "machine_sequence_range" CHECK("machine"."sequence" between 1 and 99),
	CONSTRAINT "machine_identifier_complete" CHECK(("machine"."identifier" is null and "machine"."sequence" is null) or ("machine"."identifier" is not null and "machine"."sequence" is not null and "machine"."primary_role_id" is not null and "machine"."location_id" is not null)),
	CONSTRAINT "machine_assigned_complete" CHECK("machine"."lifecycle" = 'unassigned' or ("machine"."name" is not null and "machine"."primary_role_id" is not null and "machine"."location_id" is not null)),
	CONSTRAINT "machine_central_not_retired" CHECK(not ("machine"."is_central" = 1 and "machine"."lifecycle" = 'retired')),
	CONSTRAINT "machine_home_gateway_at_home" CHECK("machine"."is_home_gateway" = 0 or "machine"."hosting" = 'home'),
	CONSTRAINT "machine_not_own_parent" CHECK("machine"."parent_id" <> "machine"."id"),
	CONSTRAINT "machine_unmetered_has_no_allowance" CHECK("machine"."traffic_unmetered" = 0 or "machine"."traffic_allowance_tb" is null),
	CONSTRAINT "machine_traffic_reset_day_range" CHECK("machine"."traffic_reset_day" between 1 and 31),
	CONSTRAINT "machine_price_not_negative" CHECK("machine"."price_cents" >= 0),
	CONSTRAINT "machine_term_positive" CHECK("machine"."term_months" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_name_unique` ON `machine` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `machine_identifier_unique` ON `machine` (`identifier`);--> statement-breakpoint
CREATE UNIQUE INDEX `machine_central_unique` ON `machine` (`is_central`) WHERE "machine"."is_central" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_sequence_unique` ON `machine` (`primary_role_id`,`location_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `machine_location_index` ON `machine` (`location_id`);--> statement-breakpoint
CREATE INDEX `machine_parent_index` ON `machine` (`parent_id`);--> statement-breakpoint
CREATE INDEX `machine_provider_index` ON `machine` (`provider_id`);--> statement-breakpoint
CREATE TABLE `machine_address` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`address` text NOT NULL,
	`family` text NOT NULL,
	`scope` text NOT NULL,
	`interface` text,
	`prefix` integer,
	`label` text,
	`is_primary` integer DEFAULT false NOT NULL,
	`source` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "machine_address_family_allowed" CHECK("machine_address"."family" in ('ipv4', 'ipv6')),
	CONSTRAINT "machine_address_scope_allowed" CHECK("machine_address"."scope" in ('public', 'tailnet', 'lan', 'private')),
	CONSTRAINT "machine_address_source_allowed" CHECK("machine_address"."source" in ('detected', 'entered')),
	CONSTRAINT "machine_address_status_allowed" CHECK("machine_address"."status" in ('active', 'missing')),
	CONSTRAINT "machine_address_prefix_range" CHECK("machine_address"."prefix" between 0 and case "machine_address"."family" when 'ipv4' then 32 else 128 end)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_address_unique` ON `machine_address` (`machine_id`,`address`);--> statement-breakpoint
CREATE UNIQUE INDEX `machine_address_primary_unique` ON `machine_address` (`machine_id`,`family`,`scope`) WHERE "machine_address"."is_primary" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_address_public_unique` ON `machine_address` (`address`) WHERE "machine_address"."scope" = 'public' and "machine_address"."status" = 'active';--> statement-breakpoint
CREATE INDEX `machine_address_address_index` ON `machine_address` (`address`);--> statement-breakpoint
CREATE TABLE `machine_role` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`role_id` text NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`role_id`) REFERENCES `role`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_role_unique` ON `machine_role` (`machine_id`,`role_id`);--> statement-breakpoint
CREATE INDEX `machine_role_role_index` ON `machine_role` (`role_id`);--> statement-breakpoint
CREATE TABLE `machine_tag` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`tag_id` text NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tag_id`) REFERENCES `tag`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_tag_unique` ON `machine_tag` (`machine_id`,`tag_id`);--> statement-breakpoint
CREATE INDEX `machine_tag_tag_index` ON `machine_tag` (`tag_id`);--> statement-breakpoint
CREATE TABLE `sftp_endpoint` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`host` text NOT NULL,
	`port` integer DEFAULT 22 NOT NULL,
	`username` text NOT NULL,
	`auth_method` text NOT NULL,
	`host_key` text,
	`base_path` text NOT NULL,
	`read_only` integer,
	`capacity_gb` integer,
	`capacity_source` text,
	`watched_folders` text NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sftp_endpoint_auth_method_allowed" CHECK("sftp_endpoint"."auth_method" in ('password', 'fleet_key')),
	CONSTRAINT "sftp_endpoint_capacity_source_allowed" CHECK("sftp_endpoint"."capacity_source" in ('detected', 'entered')),
	CONSTRAINT "sftp_endpoint_port_range" CHECK("sftp_endpoint"."port" between 1 and 65535)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sftp_endpoint_machineId_unique` ON `sftp_endpoint` (`machine_id`);--> statement-breakpoint
CREATE TABLE `snapshot` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`integration` text NOT NULL,
	`payload` text NOT NULL,
	`fetched_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `snapshot_unique` ON `snapshot` (`machine_id`,`integration`);--> statement-breakpoint
CREATE TABLE `ssh_access` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`host` text NOT NULL,
	`port` integer DEFAULT 22 NOT NULL,
	`username` text NOT NULL,
	`method` text NOT NULL,
	`host_key` text,
	`via_machine_id` text,
	`status` text DEFAULT 'untested' NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`via_machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ssh_access_method_allowed" CHECK("ssh_access"."method" in ('password', 'fleet_key')),
	CONSTRAINT "ssh_access_status_allowed" CHECK("ssh_access"."status" in ('untested', 'working', 'refused', 'unreachable', 'host_key_changed')),
	CONSTRAINT "ssh_access_port_range" CHECK("ssh_access"."port" between 1 and 65535),
	CONSTRAINT "ssh_access_not_via_itself" CHECK("ssh_access"."via_machine_id" <> "ssh_access"."machine_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ssh_access_unique` ON `ssh_access` (`machine_id`,`host`,`port`,`username`);--> statement-breakpoint
CREATE INDEX `ssh_access_via_index` ON `ssh_access` (`via_machine_id`);--> statement-breakpoint
CREATE TABLE `tag` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`name` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tag_name_unique` ON `tag` (`name`);--> statement-breakpoint
CREATE TABLE `traffic_counter` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`interface` text NOT NULL,
	`last_rx_bytes` integer NOT NULL,
	`last_tx_bytes` integer NOT NULL,
	`read_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `traffic_counter_unique` ON `traffic_counter` (`machine_id`,`interface`);--> statement-breakpoint
CREATE TABLE `traffic_period` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`period_start` integer NOT NULL,
	`period_end` integer NOT NULL,
	`bytes_in` integer DEFAULT 0 NOT NULL,
	`bytes_out` integer DEFAULT 0 NOT NULL,
	`complete` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "traffic_period_order" CHECK("traffic_period"."period_end" > "traffic_period"."period_start"),
	CONSTRAINT "traffic_period_not_negative" CHECK("traffic_period"."bytes_in" >= 0 and "traffic_period"."bytes_out" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `traffic_period_unique` ON `traffic_period` (`machine_id`,`period_start`);--> statement-breakpoint
CREATE TABLE `incident` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`monitor_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`locations_failing` text NOT NULL,
	`cause` text,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `incident_open_unique` ON `incident` (`monitor_id`) WHERE "incident"."ended_at" is null;--> statement-breakpoint
CREATE INDEX `incident_monitor_index` ON `incident` (`monitor_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `monitor` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`name` text NOT NULL,
	`machine_id` text,
	`service_id` text,
	`type` text NOT NULL,
	`target` text NOT NULL,
	`port` integer,
	`address_family` text DEFAULT 'both' NOT NULL,
	`expect` text DEFAULT 'up' NOT NULL,
	`expected_status` text,
	`follow_redirects` integer DEFAULT true NOT NULL,
	`verify_tls` integer DEFAULT true NOT NULL,
	`reach` text NOT NULL,
	`interval_seconds` integer DEFAULT 60 NOT NULL,
	`timeout_seconds` integer DEFAULT 10 NOT NULL,
	`failures_before_alert` integer DEFAULT 2 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`paused_until` integer,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`service_id`) REFERENCES `service`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "monitor_type_allowed" CHECK("monitor"."type" in ('http', 'tcp', 'ping')),
	CONSTRAINT "monitor_address_family_allowed" CHECK("monitor"."address_family" in ('ipv4', 'ipv6', 'both')),
	CONSTRAINT "monitor_expect_allowed" CHECK("monitor"."expect" in ('up', 'closed')),
	CONSTRAINT "monitor_reach_allowed" CHECK("monitor"."reach" in ('internet', 'tailnet')),
	CONSTRAINT "monitor_port_range" CHECK("monitor"."port" between 1 and 65535),
	CONSTRAINT "monitor_tcp_has_port" CHECK("monitor"."type" <> 'tcp' or "monitor"."port" is not null),
	CONSTRAINT "monitor_closed_is_tcp" CHECK("monitor"."expect" <> 'closed' or "monitor"."type" = 'tcp'),
	CONSTRAINT "monitor_interval_minimum" CHECK("monitor"."interval_seconds" >= 30),
	CONSTRAINT "monitor_limits_positive" CHECK("monitor"."timeout_seconds" > 0 and "monitor"."failures_before_alert" > 0)
);
--> statement-breakpoint
CREATE INDEX `monitor_machine_index` ON `monitor` (`machine_id`);--> statement-breakpoint
CREATE INDEX `monitor_service_index` ON `monitor` (`service_id`);--> statement-breakpoint
CREATE TABLE `monitor_location` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`monitor_id` text NOT NULL,
	`machine_id` text NOT NULL,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_location_unique` ON `monitor_location` (`monitor_id`,`machine_id`);--> statement-breakpoint
CREATE INDEX `monitor_location_machine_index` ON `monitor_location` (`machine_id`);--> statement-breakpoint
CREATE TABLE `monitor_result` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`monitor_id` text NOT NULL,
	`from_machine_id` text NOT NULL,
	`ok` integer,
	`status_code` integer,
	`response_ms` integer,
	`error` text,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`from_machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `monitor_result_monitor_index` ON `monitor_result` (`monitor_id`,`checked_at`);--> statement-breakpoint
CREATE INDEX `monitor_result_checked_at_index` ON `monitor_result` (`checked_at`);--> statement-breakpoint
CREATE INDEX `monitor_result_from_index` ON `monitor_result` (`from_machine_id`);--> statement-breakpoint
CREATE TABLE `monitor_result_hour` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`monitor_id` text NOT NULL,
	`from_machine_id` text NOT NULL,
	`hour_start` integer NOT NULL,
	`ok_count` integer NOT NULL,
	`failed_count` integer NOT NULL,
	`unknown_count` integer NOT NULL,
	`average_response_ms` real,
	`slowest_response_ms` integer,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`from_machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_result_hour_unique` ON `monitor_result_hour` (`monitor_id`,`from_machine_id`,`hour_start`);--> statement-breakpoint
CREATE INDEX `monitor_result_hour_from_index` ON `monitor_result_hour` (`from_machine_id`);--> statement-breakpoint
CREATE TABLE `log_ignore_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`pattern` text NOT NULL,
	`machine_id` text,
	`service` text,
	`note` text,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `log_ignore_rule_machine_index` ON `log_ignore_rule` (`machine_id`);--> statement-breakpoint
CREATE TABLE `service` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`source` text NOT NULL,
	`external_id` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`project` text,
	`environment` text,
	`last_deploy_status` text,
	`running_state` text,
	`container_count` integer,
	`cpu_percent` real,
	`ram_mb` integer,
	`domains` text NOT NULL,
	`dokploy_url` text,
	`last_deployed_at` integer,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "service_source_allowed" CHECK("service"."source" in ('dokploy', 'container', 'truenas')),
	CONSTRAINT "service_type_allowed" CHECK("service"."type" in ('application', 'compose', 'database', 'container'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `service_unique` ON `service` (`machine_id`,`source`,`external_id`);--> statement-breakpoint
CREATE TABLE `event` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text,
	`type` text NOT NULL,
	`message` text NOT NULL,
	`actor` text NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `event_machine_index` ON `event` (`machine_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `event_created_at_index` ON `event` (`created_at`);--> statement-breakpoint
CREATE TABLE `job` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text,
	`type` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`parameters` text NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "job_status_allowed" CHECK("job"."status" in ('queued', 'running', 'succeeded', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `job_running_machine_unique` ON `job` (`machine_id`) WHERE "job"."status" = 'running';--> statement-breakpoint
CREATE INDEX `job_status_index` ON `job` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `job_machine_index` ON `job` (`machine_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `job_step` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`job_id` text NOT NULL,
	`order` integer NOT NULL,
	`key` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`output` text DEFAULT '' NOT NULL,
	`error` text,
	`started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`job_id`) REFERENCES `job`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "job_step_status_allowed" CHECK("job_step"."status" in ('pending', 'running', 'succeeded', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `job_step_order_unique` ON `job_step` (`job_id`,`order`);--> statement-breakpoint
CREATE UNIQUE INDEX `job_step_key_unique` ON `job_step` (`job_id`,`key`);--> statement-breakpoint
CREATE TABLE `schedule` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`task_key` text NOT NULL,
	`machine_id` text,
	`enabled` integer DEFAULT true NOT NULL,
	`interval_seconds` integer,
	`cron_expression` text,
	`window_start` integer,
	`window_end` integer,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "schedule_one_timing" CHECK(("schedule"."interval_seconds" is null) <> ("schedule"."cron_expression" is null)),
	CONSTRAINT "schedule_interval_positive" CHECK("schedule"."interval_seconds" > 0),
	CONSTRAINT "schedule_window_complete" CHECK(("schedule"."window_start" is null) = ("schedule"."window_end" is null)),
	CONSTRAINT "schedule_window_range" CHECK("schedule"."window_start" between 0 and 1439 and "schedule"."window_end" between 0 and 1439)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `schedule_machine_unique` ON `schedule` (`task_key`,`machine_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `schedule_default_unique` ON `schedule` (`task_key`) WHERE "schedule"."machine_id" is null;--> statement-breakpoint
CREATE TABLE `schedule_run` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`task_key` text NOT NULL,
	`machine_id` text,
	`due_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`result` text,
	`skip_reason` text,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "schedule_run_result_allowed" CHECK("schedule_run"."result" in ('running', 'succeeded', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE INDEX `schedule_run_task_index` ON `schedule_run` (`task_key`,`machine_id`,`due_at`);--> statement-breakpoint
CREATE INDEX `schedule_run_due_at_index` ON `schedule_run` (`due_at`);