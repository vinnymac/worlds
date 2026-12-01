CREATE TABLE `workflow`.`workflow_start_hook_admissions` (
  `run_id` VARCHAR(255) NOT NULL PRIMARY KEY,
  `token` VARCHAR(255) NOT NULL,
  `decision` VARCHAR(255) NOT NULL,
  `conflicting_run_id` VARCHAR(255),
  `created_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `idx_workflow_start_hook_admissions_created_at` (`created_at`)
);
