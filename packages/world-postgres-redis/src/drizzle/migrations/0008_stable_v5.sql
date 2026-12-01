ALTER TABLE "workflow"."workflow_runs" ADD COLUMN IF NOT EXISTS "dynamic_workflow_code" bytea;
ALTER TABLE "workflow"."workflow_runs" ADD COLUMN IF NOT EXISTS "start_hook" bytea;
ALTER TABLE "workflow"."workflow_hooks" ADD COLUMN IF NOT EXISTS "claimed_from" bytea;
ALTER TABLE "workflow"."workflow_steps" ALTER COLUMN "input_cbor" DROP NOT NULL;

CREATE TABLE IF NOT EXISTS "workflow"."workflow_pending_purges" ("run_id" varchar PRIMARY KEY);

CREATE OR REPLACE FUNCTION "workflow".notify_run_update() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status IN ('completed', 'failed', 'cancelled')
    AND NEW.expired_at IS NULL AND NEW.attributes->>'$retention' = '0' THEN
    RETURN NEW;
  END IF;
  PERFORM pg_notify(
    'workflow_run_update',
    json_build_object('runId', NEW.id, 'status', NEW.status, 'updatedAt', NEW.updated_at)::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
