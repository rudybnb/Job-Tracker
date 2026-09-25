-- Drawing-led intake and budget quote gate. PDF source bytes and every approved
-- quote scope are retained; this migration performs no operational conversion.
CREATE TABLE drawing_intake (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id VARCHAR NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
  source_import_id UUID NOT NULL REFERENCES project_source_import(id) ON DELETE RESTRICT,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size INTEGER NOT NULL CHECK (file_size > 0),
  source_hash VARCHAR(64) NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  original_file_base64 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'REVIEW_REQUIRED'
    CHECK (status IN ('REVIEW_REQUIRED', 'APPROVED', 'ACCEPTED', 'CONVERTED')),
  analysis JSONB NOT NULL,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  accepted_by TEXT,
  accepted_at TIMESTAMPTZ,
  acceptance_reference TEXT,
  converted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT drawing_intake_approval_guard
    CHECK (status = 'REVIEW_REQUIRED' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CONSTRAINT drawing_intake_acceptance_guard
    CHECK (status NOT IN ('ACCEPTED', 'CONVERTED') OR (accepted_by IS NOT NULL AND accepted_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX drawing_intake_source_import_unique ON drawing_intake (source_import_id);
--> statement-breakpoint
CREATE INDEX drawing_intake_job_status_idx ON drawing_intake (job_id, status);
--> statement-breakpoint
CREATE TABLE budget_quote_version (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  drawing_intake_id UUID NOT NULL REFERENCES drawing_intake(id) ON DELETE RESTRICT,
  job_id VARCHAR NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  status TEXT NOT NULL DEFAULT 'APPROVED_FOR_CLIENT'
    CHECK (status IN ('APPROVED_FOR_CLIENT', 'ACCEPTED', 'SUPERSEDED')),
  currency_code VARCHAR(3) NOT NULL DEFAULT 'GBP' CHECK (currency_code ~ '^[A-Z]{3}$'),
  scope_snapshot JSONB NOT NULL,
  totals JSONB NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL,
  accepted_by TEXT,
  accepted_at TIMESTAMPTZ,
  acceptance_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT budget_quote_version_acceptance_guard
    CHECK (status <> 'ACCEPTED' OR (accepted_by IS NOT NULL AND accepted_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX budget_quote_version_intake_version_unique
  ON budget_quote_version (drawing_intake_id, version_number);
--> statement-breakpoint
CREATE INDEX budget_quote_version_job_status_idx ON budget_quote_version (job_id, status);
