-- Durable, admin-only office tasks. These rows record read-only checks, never business approvals.
CREATE TABLE ai_office_task (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id UUID NOT NULL UNIQUE,
  drawing_intake_id UUID NOT NULL REFERENCES drawing_intake(id) ON DELETE RESTRICT,
  working_estimate_id INTEGER NOT NULL REFERENCES drawing_working_estimate(id) ON DELETE RESTRICT,
  estimate_revision TEXT NOT NULL CHECK (estimate_revision ~ '^[A-Za-z0-9._-]{1,64}$'),
  instruction TEXT NOT NULL CHECK (length(instruction) BETWEEN 1 AND 1000),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 160),
  kind TEXT NOT NULL DEFAULT 'CHECK_SAVED_ESTIMATE' CHECK (kind = 'CHECK_SAVED_ESTIMATE'),
  stage TEXT NOT NULL DEFAULT 'Queued' CHECK (stage IN ('Queued','Working','Needs review','Done')),
  progress_done INTEGER NOT NULL DEFAULT 0 CHECK (progress_done BETWEEN 0 AND 3),
  progress_total INTEGER NOT NULL DEFAULT 3 CHECK (progress_total = 3),
  stage_since TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  reviewed_at TIMESTAMPTZ,
  reviewed_by TEXT,
  claim_id UUID,
  lease_until TIMESTAMPTZ,
  result JSONB CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX ai_office_one_active_estimate_check ON ai_office_task (working_estimate_id, kind) WHERE stage IN ('Queued','Working');
--> statement-breakpoint
CREATE INDEX ai_office_queue_idx ON ai_office_task (stage, id);
