CREATE TABLE `workflow`.`workflow_stream_write_locks` (
  `run_id` VARCHAR(255) NOT NULL,
  `stream_id` VARCHAR(255) NOT NULL,
  PRIMARY KEY (`run_id`, `stream_id`)
);
