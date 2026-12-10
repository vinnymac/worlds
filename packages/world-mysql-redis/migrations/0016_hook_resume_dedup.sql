ALTER TABLE `workflow`.`workflow_events` ADD COLUMN `resume_id` VARBINARY(1020);
ALTER TABLE `workflow`.`workflow_events` ADD COLUMN `resume_payload_digest` VARCHAR(255);
CREATE UNIQUE INDEX `workflow_events_resume_unique`
  ON `workflow`.`workflow_events` (`run_id`, `resume_id`);
