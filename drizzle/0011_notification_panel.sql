ALTER TABLE `notification` ADD `findings` text;--> statement-breakpoint
ALTER TABLE `notification` ADD `read_at` integer;--> statement-breakpoint
ALTER TABLE `notification` ADD `dismissed_at` integer;--> statement-breakpoint
CREATE INDEX `notification_unread_index` ON `notification` (`created_at`) WHERE "notification"."read_at" is null and "notification"."dismissed_at" is null;