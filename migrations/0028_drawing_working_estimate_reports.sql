-- Admin-only PDF artifacts, stored separately from pricing snapshots.
CREATE TABLE drawing_working_estimate_report (
  working_estimate_id INTEGER PRIMARY KEY REFERENCES drawing_working_estimate(id) ON DELETE RESTRICT,
  filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 240),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  pdf BYTEA NOT NULL CHECK (octet_length(pdf) BETWEEN 5 AND 15728640),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
