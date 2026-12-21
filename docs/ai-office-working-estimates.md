# AI Office working estimates

This is an internal, read-only card for drawing jobs. It does not update the drawing review, approve or send a quote, procure materials, or assign work. The instructions panel is still demo-only. A linked figure is always a working estimate; “incl. illustrative VAT” is not a VAT determination. Options are excluded from the base total.

## Prepare a release or test

1. Apply the existing journal through migration 0027 on a disposable database before testing. On a live release, verify the database and migration first; the migration adds only the new snapshot table and constraints. Until the migration is present, the new overview endpoint cannot load, but the original drawing list and upload are unchanged.
2. Keep the estimate input private, outside this repo. Its JSON follows `workingEstimateLinkSchema`: existing intake UUID, exact SHA-256 file hashes for all PDFs already in that intake, and the checked estimate revision. Amounts are integer pence. Check original drawing evidence and the source schedule before creating the input. The estimate revision must be unique for that intake; it is not a client quote version.
3. With the intended database selected, run `node --import tsx scripts/link-drawing-working-estimate.ts /private/working-estimate.json` for a read-only preflight. Add `--apply` only for the authorised target. An identical replay does nothing; edited inputs require a new revision. Verify exactly one existing card (no new job) and that its review status and quote version are unchanged.
4. Verify the existing `/admin-ai-office` route as an admin on desktop and mobile. No prices are inferred from incomplete metadata. A pack mismatch hides the old working price and displays a recheck. Non-admin sessions get no working estimate data. Do not put the private PDF bytes, figures, Library item ID, or source files in the public repository.
