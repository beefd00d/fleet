PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_ssh_access` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`machine_id` text NOT NULL,
	`host` text NOT NULL,
	`port` integer DEFAULT 22 NOT NULL,
	`username` text NOT NULL,
	`method` text NOT NULL,
	`host_key` text,
	`status` text DEFAULT 'untested' NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "ssh_access_method_allowed" CHECK("__new_ssh_access"."method" in ('password', 'fleet_key')),
	CONSTRAINT "ssh_access_status_allowed" CHECK("__new_ssh_access"."status" in ('untested', 'working', 'refused', 'unreachable', 'host_key_changed')),
	CONSTRAINT "ssh_access_port_range" CHECK("__new_ssh_access"."port" between 1 and 65535)
);
--> statement-breakpoint
INSERT INTO `__new_ssh_access`("id", "created_at", "updated_at", "machine_id", "host", "port", "username", "method", "host_key", "status") SELECT "id", "created_at", "updated_at", "machine_id", "host", "port", "username", "method", "host_key", "status" FROM `ssh_access`;--> statement-breakpoint
DROP TABLE `ssh_access`;--> statement-breakpoint
ALTER TABLE `__new_ssh_access` RENAME TO `ssh_access`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `ssh_access_unique` ON `ssh_access` (`machine_id`,`host`,`port`,`username`);--> statement-breakpoint
ALTER TABLE `notification` ADD `deliveries` text;--> statement-breakpoint
-- What was in the setting goes to the messages that still wait. JSON that is damaged must not stop the update, so only what can be read is taken.
CREATE TABLE `__delivery` (`message_id` text NOT NULL, `format` text NOT NULL, `state` text, PRIMARY KEY (`message_id`, `format`));--> statement-breakpoint
INSERT OR REPLACE INTO `__delivery`
	SELECT `message`.`key`, `delivery`.`key`,
		CASE WHEN `delivery`.`key` IN ('webhook', 'ntfy', 'discord') AND `delivery`.`value` IN ('sending', 'sent', 'unknown') THEN `delivery`.`value` END
	FROM `setting`,
		json_each(CASE WHEN CASE WHEN json_valid(`setting`.`value`) THEN json_type(`setting`.`value`) END = 'object' THEN `setting`.`value` ELSE '{"damaged":{"":""}}' END) AS `message`,
		json_each(CASE `message`.`type` WHEN 'object' THEN `message`.`value` ELSE '{"":""}' END) AS `delivery`
	WHERE `setting`.`key` = 'notification_deliveries';--> statement-breakpoint
UPDATE `notification` SET `deliveries` = (
	SELECT json_group_object(`format`, `state`) FROM `__delivery` WHERE `message_id` = `notification`.`id` AND `state` IS NOT NULL
) WHERE `sent_at` IS NULL AND `id` IN (SELECT `message_id` FROM `__delivery` WHERE `state` IS NOT NULL);--> statement-breakpoint
-- `migrateDatabase` writes events of this type to the log.
INSERT INTO `event` (`id`, `created_at`, `updated_at`, `machine_id`, `type`, `message`, `actor`)
	SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
		cast(unixepoch('subsec') * 1000 as integer), cast(unixepoch('subsec') * 1000 as integer), NULL, 'database_migrated',
		'Fleet could not read all of what it had noted about messages that were being sent. One of them can arrive twice', 'fleet'
	WHERE EXISTS (SELECT 1 FROM `__delivery` WHERE `state` IS NULL);--> statement-breakpoint
DROP TABLE `__delivery`;--> statement-breakpoint
DELETE FROM `setting` WHERE `key` = 'notification_deliveries';
