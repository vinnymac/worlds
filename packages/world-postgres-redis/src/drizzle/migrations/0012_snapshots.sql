CREATE TABLE IF NOT EXISTS workflow.workflow_snapshots (
  run_id text PRIMARY KEY,
  data bytea NOT NULL
);
