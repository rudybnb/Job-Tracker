# Automatic construction intake and draft estimating

This is a disabled-by-default integration; manual uploads and existing approved
quotes/jobs continue to work. Apply migration 0032 before deploying this revision.

## One-time private connection

Configure the existing Render service, not a public endpoint. Create a dedicated
Google Cloud service account with no project roles, enable the Drive API, and
grant that account viewer access ONLY to the selected private incoming folder.
Never use a user's general Drive credential or publish the service account JSON.

Set secret environment values through the hosting dashboard:
- SCULPT_DRIVE_FOLDER_ID: the selected incoming folder ID.
- SCULPT_DRIVE_SERVICE_ACCOUNT_JSON: dedicated service-account credential JSON.
- OPENAI_API_KEY: a dedicated project API key with owner-approved billing limits.
- SCULPT_ESTIMATE_MODEL: enabled multimodal Responses API model.
- SCULPT_TRANSCRIPTION_MODEL: enabled transcription model.
- SCULPT_ESTIMATE_RATE_BOOK_JSON: approved, dated rate rows. Each row includes
  code, category (MATERIAL/LABOUR/PLANT), exact description, unit, unitPence,
  source and checkedOn (YYYY-MM-DD). No model-generated unit rate is accepted.
- SCULPT_AUTOMATED_INTAKE: true after read-only folder access and intake have
  been approved. This alone never enables model processing.
- SCULPT_ESTIMATE_PILOT_JSON: a separately approved one-job JSON object with
  intakeId (exact pending UUID), sourceKey (exact private job folder ID),
  manifest (64-character stable Drive manifest), and inputFingerprint
  (64-character hash of the retained PDFs and evidence, including context).
  Do not set alongside a model key until the owner approves processing and cost.
  Each pilot is a single attempt, durably claimed before a provider call;
  an explicitly approved retry may add retry: {priorStartedAt, priorUpdatedAt}
  with exact UTC timestamps of the failed, empty-result attempt. The atomic
  retry claim archives that complete attempt within the private database result;
  it cannot run a second time, against a different pack, or replace a successful
  take-off. Archive-only results never appear as current draft data.

If either connection is missing, its capability remains visibly disconnected.
This module never hands a private service credential to the browser. AI calls
send the selected job files to the configured OpenAI API and are bounded by a
30 MB original input budget and a 16,000-output-token cap; locally preprocessed PDF text and page images have separate bounds before any provider call. Model audio requests are
also bounded by supported file size. API billing is separate from the hosting
and ChatGPT plans. Verify provider access, billing, and document handling before
enabling. Source file content is treated as untrusted data. No client quotes,
supplier orders, communications, payment or job assignment are dispatched.

## Operation

One client/site per folder directly under Upload (root files may be used for
a single job). The worker checks every minute, waits for a stable file manifest,
reads only this folder, fingerprints document bytes, matches existing jobs
and preserves existing job records. It blocks conflicting or revised drawing
sets for review rather than silently making a duplicate. Unsupported or oversized
files remain in Drive and are identified. Source files are never deleted or moved.
Existing exact drawings are reused; existing matching attachments not duplicated.
Large 3D recordings remain outside this automatic file-transfer/AI analysis path.

The initial paid estimating pilot requires an exact successful Imported receipt,
a fresh successful Drive scan of the approved manifest, and an unchanged
job fingerprint before every paid attempt. It never selects an older unrelated
manual draft. A missing, failed, revised or incomplete scan sends no files.
The internal estimating stage reads retained PDF, photo, and voice evidence and
produces draft quantities with source references and explicit unresolved items.
The model is not an independent QS or structural verification. The first run
records base, option and review scope and explicit supply responsibility; only
matched contractor-supplied base materials and applicable labour/plant enter
the base subtotal. Client-supplied materials are excluded; options remain separate.
The whole-job headline is always withheld until the separate reviewed estimate
workflow confirms completeness, current rates, 5% allowance, 30% markup and VAT.
Any partial priced sum is explicitly before allowance, markup and VAT, not a quote. The current private
automation result is shown in AI Office only while the input fingerprint and
date/rate book match. No historical approved estimate is overwritten.

To test, use a dedicated unissued test job with the source files in one folder,
check exact file hashes, check original file and evidence attachment counts,
validate the take-off against the actual drawing and source references, compare
resource rates independently, and verify no other jobs or quotes changed.
