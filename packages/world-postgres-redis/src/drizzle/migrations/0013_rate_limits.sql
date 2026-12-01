CREATE TABLE IF NOT EXISTS workflow.workflow_rate_limits (
  scope varchar(64) NOT NULL,
  key varchar(64) NOT NULL,
  tat_us bigint,
  PRIMARY KEY (scope, key)
);
CREATE INDEX IF NOT EXISTS idx_workflow_rate_limits_expiry
  ON workflow.workflow_rate_limits (scope, tat_us);
