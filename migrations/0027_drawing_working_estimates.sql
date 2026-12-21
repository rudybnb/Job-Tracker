-- Internal snapshots only. Never updates an issued quote, job status or assignment.
CREATE TABLE drawing_working_estimate (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  drawing_intake_id UUID NOT NULL REFERENCES drawing_intake(id) ON DELETE RESTRICT,
  revision TEXT NOT NULL,
  file_hashes TEXT[] NOT NULL,
  estimate JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT drawing_working_estimate_revision_unique UNIQUE (drawing_intake_id, revision),
  CONSTRAINT drawing_working_estimate_hash_count CHECK (cardinality(file_hashes) BETWEEN 1 AND 10),
  CONSTRAINT drawing_working_estimate_is_object CHECK (jsonb_typeof(estimate) = 'object')
);
