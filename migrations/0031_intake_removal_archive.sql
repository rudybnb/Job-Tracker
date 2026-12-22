-- Private recovery copies of accidental intake removals. No public download or cascade.
CREATE TABLE job_intake_removal_archive (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL,
  job_id VARCHAR NOT NULL,
  actor TEXT NOT NULL,
  entity_kind TEXT NOT NULL,
  snapshot JSONB NOT NULL,
  removed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX job_intake_removal_archive_operation_idx ON job_intake_removal_archive(operation_id);
--> statement-breakpoint
REVOKE ALL ON TABLE job_intake_removal_archive FROM PUBLIC;
