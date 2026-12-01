ALTER TABLE `workflow`.`workflow_runs` ADD COLUMN `dynamic_workflow_code` MEDIUMBLOB;
ALTER TABLE `workflow`.`workflow_runs` ADD COLUMN `start_hook` MEDIUMBLOB;
ALTER TABLE `workflow`.`workflow_hooks` ADD COLUMN `claimed_from` MEDIUMBLOB;
CREATE TABLE `workflow`.`workflow_hook_token_locks` (`token` VARCHAR(255) PRIMARY KEY);
