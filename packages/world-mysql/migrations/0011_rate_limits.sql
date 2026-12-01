CREATE TABLE `workflow`.`workflow_rate_limits` (
  `scope` VARCHAR(64) NOT NULL,
  `key` VARCHAR(64) NOT NULL,
  `tat_us` BIGINT,
  PRIMARY KEY (`scope`, `key`),
  INDEX `idx_workflow_rate_limits_expiry` (`scope`, `tat_us`)
);
