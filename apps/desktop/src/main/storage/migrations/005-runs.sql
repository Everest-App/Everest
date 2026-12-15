-- 005-runs.sql
-- Persisted collection and folder runs. Secrets are redacted before insert.

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    -- 'flow' is reserved; nothing writes it yet
    target_type TEXT NOT NULL CHECK (target_type IN ('collection', 'folder', 'flow')),
    target_id TEXT NOT NULL,
    collection_id TEXT,
    environment_id TEXT,
    name TEXT NOT NULL,
    state TEXT NOT NULL,
    healthy INTEGER NOT NULL DEFAULT 0,
    iterations INTEGER NOT NULL,
    total_steps INTEGER NOT NULL,
    passed_steps INTEGER NOT NULL,
    failed_steps INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    completed_at INTEGER NOT NULL,
    duration_ms REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_target ON runs(target_type, target_id, started_at DESC);

-- foreign_keys is off, so steps are deleted explicitly by run-service.ts
CREATE TABLE IF NOT EXISTS run_steps (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    -- Execution order. One item can run several times through setNextRequest.
    seq INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    item_name TEXT NOT NULL,
    iteration INTEGER NOT NULL,
    method TEXT NOT NULL,
    url TEXT NOT NULL,
    status INTEGER,
    duration_ms REAL NOT NULL,
    passed INTEGER NOT NULL,
    healthy INTEGER NOT NULL,
    error TEXT,
    request_json TEXT NOT NULL,
    response_json TEXT,
    body_omitted INTEGER NOT NULL DEFAULT 0,
    assertions_json TEXT NOT NULL,
    UNIQUE (run_id, seq)
);

ALTER TABLE history ADD COLUMN collection_item_id TEXT;
CREATE INDEX IF NOT EXISTS idx_history_collection_item ON history(collection_item_id);
