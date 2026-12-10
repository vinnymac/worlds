CREATE TABLE `workflow`.`workflow_orchestrator_leases` (
  `run_id` VARCHAR(255) NOT NULL PRIMARY KEY,
  `owner` VARCHAR(36) NOT NULL,
  `expires_at` TIMESTAMP(3) NOT NULL,
  INDEX `idx_workflow_orchestrator_leases_expiry` (`expires_at`)
);
