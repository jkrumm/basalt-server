CREATE TABLE `tags` (
	`name` text NOT NULL,
	`note_id` integer NOT NULL REFERENCES `notes`(`id`)
);
--> statement-breakpoint
CREATE INDEX `tags_note_id` ON `tags` (`note_id`);
