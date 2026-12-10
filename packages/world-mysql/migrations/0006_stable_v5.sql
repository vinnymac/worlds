ALTER TABLE `workflow`.`workflow_runs` ADD COLUMN `dynamic_workflow_code` MEDIUMBLOB;
ALTER TABLE `workflow`.`workflow_runs` ADD COLUMN `start_hook` MEDIUMBLOB;
ALTER TABLE `workflow`.`workflow_hooks` ADD COLUMN `claimed_from` MEDIUMBLOB;
ALTER TABLE `workflow`.`workflow_jobs` ADD COLUMN `delivery_count` INT NOT NULL DEFAULT 0;
CREATE TABLE `workflow`.`workflow_hook_token_locks` (`token` VARCHAR(255) PRIMARY KEY);
CREATE TABLE `workflow`.`workflow_pending_purges` (`run_id` VARCHAR(255) PRIMARY KEY);
