CREATE TABLE IF NOT EXISTS workflow.workflow_stream_write_locks (
  run_id text NOT NULL,
  stream_id text NOT NULL,
  PRIMARY KEY (run_id, stream_id)
);
