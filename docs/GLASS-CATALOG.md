# Glass catalogue — 2026-11-29

## Classification evidence

In `A 297 670 96 01`, `670` is the functional group after the model digits.
It does not establish that the item is glass, or distinguish front/side/rear glass.
The official [Mercedes-Benz USA glass catalogue](https://mbparts.mbusa.com/c/glass)
lists side glass in 670, 720, 725, 730 and 735; rear-end door glass also uses 740/745.
The [Mercedes-Benz bonding bulletin](https://static.nhtsa.gov/odi/tsbs/2014/SB-10059833-2280.pdf)
identifies A2216708101 as an installation/bonding kit, not a windshield.
[Mercedes-Benz roof parts](https://mbparts.mbusa.com/c/exterior/sunroof-convertible-hardtop)
include both glass and non-glass parts in 780/782.

`MercedesGlassClassification` therefore combines a valid Mercedes A number,
its technical EPC group and explicit product-name semantics. Glass-related seals,
guides, mouldings, sensors, mirrors, lighting glass, wipers, bonding kits and
window regulators are excluded. Ambiguous names and conflicting technical
groups do not receive a narrow automatic glass assignment.

The navigation direction `glass` covers existing `body-windshields` and
`body-side-windows`, plus additive `body-rear-windows` and `body-roof-glass`.
Body direction queries exclude those subtrees before counts and pagination.
No original category, product URL, image URL or manual assignment is renamed.
The new aggregate uses `/uk/catalog?direction=glass` (and matching ru/en URLs).
Existing leaf URLs remain unchanged. The legacy body category URL remains
accessible; new body-root selection uses its own correctly scoped union URL.

## Imports and release order

Newly created products follow the existing `ImportService` classification path,
including manual API uploads and the latest-only EMAIL importer. Restocks of
already classified glass keep their existing membership. Price-only reloads
do not reclassify the entire catalogue. The EMAIL launcher now defaults its
classification flag to true after loading both env sources; explicit false wins.
No additional worker or legacy scheduler is started.

Migration `137_customer_glass_catalog.sql` adds two leaves, six translations
and seven v10-compatible additive rules. Existing rules and memberships are
not rewritten. It has been applied only in an isolated local test schema.

For a later approved production release:

1. Back up and apply migration 137 before enabling the new classifier.
2. Run `node scripts/backfill-customer-taxonomy-glass.mjs` in DRY_RUN mode.
3. Review `outstanding`, `preserved` and `review`. If approved, apply exactly
   the reviewed count with `--apply --confirm=CUSTOMER_TAXONOMY_GLASS
   --expected-count=<COUNT>`. One SERIALIZABLE transaction rolls back on any
   changed candidate, count mismatch or integrity error.
4. Release API/Frontend and restart the existing latest-only EMAIL importer
   so it loads the new modules. Do not start a second importer.

Local preview uses the real database in mandatory READ ONLY mode. Before
migration/backfill, it shows only already-approved glass memberships; it does
not fabricate the new rear/roof categories or apply assignments to production.
