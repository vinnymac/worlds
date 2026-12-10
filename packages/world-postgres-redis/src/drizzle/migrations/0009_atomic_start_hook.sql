CREATE TABLE IF NOT EXISTS workflow.workflow_start_hook_admissions (
  run_id text PRIMARY KEY,
  token text NOT NULL,
  decision text NOT NULL,
  conflicting_run_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_workflow_start_hook_admissions_created_at
  ON workflow.workflow_start_hook_admissions (created_at);
