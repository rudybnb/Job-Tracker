-- Keep the original drawing in drawing_intake for existing reviews and links.
-- Extra sheets are immutable and belong to the same review.
ALTER TABLE drawing_intake ADD COLUMN pack_key VARCHAR(64);
--> statement-breakpoint
CREATE UNIQUE INDEX drawing_intake_pack_key_unique ON drawing_intake (pack_key);
--> statement-breakpoint
CREATE TABLE drawing_intake_file (
  drawing_intake_id UUID NOT NULL REFERENCES drawing_intake(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 1),
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size INTEGER NOT NULL CHECK (file_size > 0),
  source_hash VARCHAR(64) NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  original_file_base64 TEXT NOT NULL,
  PRIMARY KEY (drawing_intake_id, position)
);
