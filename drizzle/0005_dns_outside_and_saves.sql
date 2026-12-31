ALTER TABLE `dns_change` ADD `save_id` text;--> statement-breakpoint
CREATE INDEX `dns_change_save_index` ON `dns_change` (`save_id`);--> statement-breakpoint
ALTER TABLE `dns_record` ADD `outside` text;