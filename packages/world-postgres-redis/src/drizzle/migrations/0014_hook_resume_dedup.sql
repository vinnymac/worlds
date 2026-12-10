ALTER TABLE workflow.workflow_events
  ADD COLUMN IF NOT EXISTS resume_id varchar,
  ADD COLUMN IF NOT EXISTS resume_payload_digest varchar;

CREATE UNIQUE INDEX IF NOT EXISTS workflow_events_resume_unique
  ON workflow.workflow_events (run_id, resume_id);
