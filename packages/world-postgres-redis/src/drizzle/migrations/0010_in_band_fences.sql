CREATE TABLE IF NOT EXISTS workflow.workflow_in_band_fences (
  run_id text PRIMARY KEY,
  seq_in_band integer NOT NULL
);
