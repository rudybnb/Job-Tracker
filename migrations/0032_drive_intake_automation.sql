-- Private intake receipts and draft take-off results; no client quote, purchase,
-- operational job task or existing estimate is altered by this migration.
CREATE TABLE drive_intake_receipt (
  source_key text PRIMARY KEY,
  folder_label text NOT NULL,
  source_manifest text NOT NULL,
  processed_manifest text,
  linked_intake text,
  stage text NOT NULL,
  detail text NOT NULL,
  stable_since timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE automated_takeoff (
  intake_ref text PRIMARY KEY,
  input_fingerprint text NOT NULL,
  rate_fingerprint text NOT NULL,
  stage text NOT NULL,
  detail text NOT NULL,
  result jsonb,
  started_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON drive_intake_receipt, automated_takeoff FROM PUBLIC;
