-- Private supporting evidence, intentionally separate from estimates and quote revisions.
CREATE TABLE job_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id VARCHAR NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('voice','finish')),
  original_filename TEXT NOT NULL CHECK (length(original_filename) BETWEEN 1 AND 255),
  mime_type TEXT NOT NULL,
  file_size INTEGER NOT NULL CHECK (file_size BETWEEN 1 AND 15728640),
  source_hash VARCHAR(64) NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  original_file_base64 TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '' CHECK (length(context) <= 2000),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 160),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(job_id, kind, source_hash)
);
--> statement-breakpoint
CREATE INDEX job_evidence_job_created_idx ON job_evidence(job_id, created_at);
