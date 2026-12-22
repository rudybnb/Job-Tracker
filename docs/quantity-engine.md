# Quantity engine (offline release candidate)
The estimator extracts **measurements**, not prices or arbitrary resources.
The deterministic engine expands source-linked dimensions into measured
material, labour and plant workloads. It is separate from supplier rate lookup,
booking productivity and quote approval. Nothing in this module sends a message,
places an order or authorizes a paid model request.

- One stable assembly identity per physical work area. Net foundation polygons
  are represented as rectangular strips/pads and unioned, including intersections.
- The floor is computed as a union of net rectangles; the structural section
  specifies materials and thickness. A roof's clear joist spans and external deck
  area are separate measurements. Masonry leaf centrelines are separate, openings
  deducted once per leaf. Counted fittings and measured linear runs produce
  independently traceable material and fitting workload rows.
- All provisional geometry, specification conflicts, assumptions and unknown
  supplies remain review-only. The estimator extracts drawing-stated measurements;
  a separate vector verification supplies provisional calibrated measurements.
  PDF points and an arbitrary printed scale are not real-world dimensions.
- Labour work quantities use measurable units (m², m³, metres, count). Plant
  workloads record handled/excavated/placed volumes, lift items, or access areas;
  they are **not** hired days, capacities or a lifting/scaffold design. Explicit
  method and dated productivity matching the work key and unit are required to
  convert to labour crew-days or plant hire days. Booking rounding occurs once per
  explicit sequential group. Never silently invent missing productivity.
- Raw model-generated resource lines are not added on top of deterministic
  resources. Missing measurements and omitted legacy lines become review items.
  Client-supplied goods remain separate from fit labour. No full price is published.
- `scripts/recompute-quantity-plan.ts` exercises the same calculation path using
  reviewed measurement inputs offline, without a model request or live database
  write. Source identities and vector profile opt-in must be independently
  verified. `pdf-vector-measurements.ts` demonstrates a conservative stepped
  extension outline profile; ambiguous/unsupported plans are withheld.

Tests include the 3 × 800 × 800 × 1000 mm pad example (1.92 m³) and a modified
synthetic layout; strip/pad overlaps; L-floors; wall openings; separate deck/joists;
missing productivity; client-supplied finishes; recalculation and invalid refs.
The existing Patrick Brook drawing/HBXL fixtures remain a separate check,
not a source of rates or geometry for another project.

For a specifically authorized existing drawing job, a temporary
`SCULPT_APPROVED_QUANTITY_PLAN_B64` can carry a gzip/base64 JSON envelope with
the exact intake ID, input fingerprint, exact prior-result SHA-256 (PostgreSQL
JSONB textual digest), source count, independent calibration evidence, and
validated structured measurements. It is a **no-API** path: when configured,
the paid estimator is not called even if the envelope is invalid. The worker
revalidates retained bytes, current Drive receipt, unchanged job and lack of
approved estimate/quote. It preserves the complete prior result and history,
uses a one-time atomic write tied to that digest, and never prices the draft.
Do not configure it without authorization for that particular job.
