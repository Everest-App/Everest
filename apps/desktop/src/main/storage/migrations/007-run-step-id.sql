-- Flow runs only. One request can be used by several steps of a flow, so item_id does not identify the step.
ALTER TABLE run_steps ADD COLUMN step_id TEXT;
