ALTER TABLE `certificate` ADD `failed_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `certificate_target` ADD `proxy` text;--> statement-breakpoint
ALTER TABLE `certificate_target` ADD `last_error` text;--> statement-breakpoint
ALTER TABLE `dns_record` ADD `https` text;--> statement-breakpoint
ALTER TABLE `service` ADD `app_name` text;--> statement-breakpoint
ALTER TABLE `service` ADD `dokploy_server_id` text;--> statement-breakpoint
ALTER TABLE `service` ADD `placed_at` integer;--> statement-breakpoint
ALTER TABLE `service` ADD `domains_read_at` integer;