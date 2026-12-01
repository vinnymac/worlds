ALTER TABLE "workflow"."workflow_runs" ADD COLUMN IF NOT EXISTS "dynamic_workflow_code" bytea;
ALTER TABLE "workflow"."workflow_runs" ADD COLUMN IF NOT EXISTS "start_hook" bytea;
ALTER TABLE "workflow"."workflow_hooks" ADD COLUMN IF NOT EXISTS "claimed_from" bytea;
ALTER TABLE "workflow"."workflow_steps" ALTER COLUMN "input_cbor" DROP NOT NULL;
