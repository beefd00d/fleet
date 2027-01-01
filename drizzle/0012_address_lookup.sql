CREATE TABLE `address_lookup` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`address` text NOT NULL,
	`source` text NOT NULL,
	`country` text,
	`region` text,
	`city` text,
	`network_number` text,
	`network_name` text,
	`is_hosting` integer,
	`hosting_provider` text,
	`hosting_region` text,
	`hosting_service` text,
	`looked_up_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `address_lookup_address_unique` ON `address_lookup` (`address`);--> statement-breakpoint
ALTER TABLE `machine` ADD `detected_location_source` text;