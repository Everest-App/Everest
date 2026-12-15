-- 008-flow-baselines.sql
-- The approved run that later runs of a flow are compared with. Retention keeps these runs.

CREATE TABLE IF NOT EXISTS flow_baselines (
    flow_id TEXT NOT NULL,
    -- '' means no environment, because NULL values are never equal in a primary key
    environment_id TEXT NOT NULL DEFAULT '',
    run_id TEXT NOT NULL,
    accepted_at INTEGER NOT NULL,
    PRIMARY KEY (flow_id, environment_id)
);
