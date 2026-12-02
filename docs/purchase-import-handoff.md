# Purchase import handoff

## 2 December 2026 — mixed scan and missing rows

The user supplied a 14-page Epson PDF named `Bills AY.pdf`. Keep that document and any OCR diagnostics local. The previous browser screen counted one processed file and showed four unidentified drafts with zero rows. In the selected Vimal invoice, rows appeared on only one of three pages. A successfully opened PDF can contain pages with no usable rows.

The first four source pages visibly contain purchase rows. Their suppliers are Sharma Agencies, Shree Hari Trading Company, Hariom Pharma (identified from the footer) and Pashu Aushadhi Kendra. The remaining pages include two Vimal invoices, a Guddu invoice, an Agrawal invoice and a Milan invoice with its final page scanned first. Physical PDF page numbers must remain traceable even when printed pages are reordered.

The OCR pass checks fields locally. The user's review remains necessary for critical fields, handwritten changes, cancellations and the complete invoice. The quantity printed in Qty is the received quantity for this workflow. Free is ignored. A printed net rate takes precedence. Calculation for suppliers without a printed net rate uses the user's confirmed base and billed quantity.

### What changed

- The **Import results** receipt persists with the latest upload. It shows physical pages, rows read, rows checked, invoices ready to save, and Google acknowledgements. The page list opens the exact source scan. Files that fail to read and pages saved with zero rows are visible.
- **Retry unread pages** works on existing empty page drafts without replacing extracted or reviewed rows on other pages. For an older page with a partial table, use its source panel and **Detect layout again** after considering any edits on that page.
- The reader uses confirmed table headings and supplier-specific column positions for Sharma Agencies, Shree Hari, Hariom, Pashu, Vimal, Guddu and Milan. It anchors ruled-table rows in multiple columns. Amount and Free are separate from printed Net and Qty. The header parser accepts Guddu series other than S and links both Milan pages while retaining physical page references.
- Initial extraction is followed by up to two local OCR reads of doubtful cells, with a 30-second per-page budget. Agreement can recover a missing or malformed draft value. It cannot check off a row or save an invoice to Google Sheets.

### Scan regression

Manually counted printed rows, including crossed-out lines. The deployed baseline reader produced 33 draft rows across these 14 pages in a fresh local run. The screenshot's older view was also misleading about overall coverage.

| Source PDF pages | Supplier | Printed rows by physical PDF page |
| --- | --- | --- |
| 1 | Sharma Agencies | 1 |
| 2 | Shree Hari Trading Company | 8 |
| 3 | Hariom Pharma | 4 |
| 4 | Pashu Aushadhi Kendra | 8 |
| 5–7 | Vimal Medicals | 15, 14, 5 |
| 8–9 | Guddu Medicals | 15, 5 |
| 10–11 | Vimal Medicals | 15, 13 |
| 12 | Agrawal Medical Store | 1 |
| 13–14 | Milan Drug House | 10, 18 |

Total expected is 132 printed lines across nine invoices. The first end-to-end trial saved all 14 pages, grouped nine invoices and read 129 rows. It recovered seven draft values during the OCR recheck and kept every row unchecked. The missing three rows were on Milan. The revised Milan row anchoring recovered all three in a focused reread of the same saved PDF. PDF page 14 is printed page 1 and PDF page 13 is printed page 2. The app displays them in printed order within the draft and physical order in the import receipt.

The Shree Hari invoice number remains unclear in OCR and requires a source check. Check the crossing on its printed row 6 before deciding whether it was supplied. Some batch, expiry, serial and pricing reads still need corrections. A row-count match establishes coverage only. The 99% field accuracy target requires a separately hand-checked reference and must count missed rows, wrong values, and blanks.

Automated regression coverage includes amount reconciliation, blocked verification for missing data, cancellation, preserving edited cells, duplicate file handling, opening a PDF page through the receipt, Excel export, and the Google acknowledgement flow with synthetic data. Do not use live Google writes for tests.

## 2 December 2026 (later) — page 10 recovered, 132 of 132, clearer receipt

Another LLM session took over after the previous one ran out of usage. Everything the previous session left was uncommitted; it is now committed on `codex/billing-integrity-fixes`.

### Verified in a real browser run

Playwright with the local `chromium_headless_shell` (the full `chrome.exe` is blocked by the sandbox on this machine with `spawn UNKNOWN`; point `PLAYWRIGHT_CHROMIUM_EXECUTABLE` at `chrome-headless-shell.exe`). `playwright-core` was installed outside the repo. Uploading the real `Bills AY.pdf` through the real page gave 14 of 14 pages saved, 9 invoices, and 117 rows. PDF page 10 (the first page of Vimal invoice A042017) had zero rows. Retry unread pages reproduced the same failure, so it was deterministic, not random OCR noise.

### Root cause

PDF page 10 is tilted about 1.8°. Deskew and the ruled-band detection worked: header rules at y=526 and 567, closing rule at 1009. The failure was the heading check inside the band. Tesseract read "Product" as `produet` and merged "M.R.P." with "Dis%" into `dmrpdis`. `detectRuledBand` required the Product heading to match, so it rejected the band, and the Vimal fallback in `readPage` raised "Could not confirm the Vimal column headings". Pages 5, 6, 7 and 11 only worked because their headings happened to OCR cleanly.

### Fix

- `headingsConfirmed()` (exported from `purchase-ocr.js`) is the single decision rule. With Product present it behaves as before. Without Product it accepts the band only when at least five of Qty, MRP, Batch, Amount, Net, Expiry and Pack headings are found in their own cells. The MRP heading pattern also accepts the merged `dmrpdis`. Unit test: `tests/purchase-headings.test.js`.
- Re-running the real PDF now gives 14 of 14 pages with rows and **132 of 132 rows**, matching the manual count per page: 1, 8, 4, 8, 15, 14, 5, 15, 5, 15, 13, 1, 10, 18.

### UI

The Import results panel now starts with a one-line status. Green: every page received, rows read across N invoices, how many rows are checked (nothing is verified automatically). Amber: N pages need attention, and the per-page list opens by itself. While reading it says how many pages are saved so far. The `#import-summary` counts line is unchanged (a browser test asserts on it). "1 rows" is now "1 row".

### What this does not mean

132 rows read is coverage, not accuracy. Page 10's own rows show it: Qty `2.00¢]` for 2.000, Qty `36,900` for 36.000, expiry `4129` for 4/29, a few batch codes garbled. Every row is still unchecked and Save stays blocked until the user checks rows against the scan; the recheck pass recovered 7 doubtful values and flagged the rest (Batch review listed 634 open issues after this run). Do not claim 99% field accuracy until a hand-checked reference exists.

### Still open

- Shree Hari's invoice number is not read from the scan (draft shows "Invoice details pending"). Check it against the original.
- Crossed-out rows: the reader reads them as ordinary rows; the user marks them Cancelled / not supplied.
- Misread values such as the Qty examples above could be caught earlier by a plausibility rule (quantity with three decimals whose integer part is implausible against the Free column, for example); not implemented.
- The Playwright browser test for the page-10 path needs the real PDF, which is not committed (private). Use the scratch recipe above with a local copy.
- Production deploys come from merges of PRs from `codex/billing-integrity-fixes` into `main` (see #21, #22). The `.vercel/` link exists locally; nothing here deployed it.

### Duplicate-file skip after deleting one invoice (PR 23 review)

Deleting one invoice draft from a multi-invoice PDF left the other drafts' copy of that source marked `complete`, so reselecting the same PDF skipped the whole file and the deleted invoice could not come back. `sourceFullyRetained()` in `purchase-batch.js` now treats a file as already imported only while every page of it (`totalPages`) is still held by some draft. Otherwise the existing per-page resume path rereads just the missing pages and leaves the other invoices and their corrections alone. When `totalPages` is unknown (older drafts) it keeps the old behaviour. Covered in `tests/purchase-batch.test.js`.

## 2 December 2026 (evening) — accuracy work: Name, MRP, Net rate

The owner asked for maximum correctness on **name, MRP and net rate** (net rate most important). Decisions: local checks first (no paid AI vision), read-only use of the shop inventory, auto-tick only rows that fully pass, and Claude transcribes the ground truth for the owner to spot-check about 20 rows.

### Ground truth and scorecard

- `private/truth/page01..14.json` (git-ignored, never commit): all 132 rows transcribed from the rendered scans, with `meta.basis` per supplier. Every row was checked against the supplier's arithmetic: 0 mismatches. It is a careful reading, **not a human audit**; the owner has not yet spot-checked it.
- `scripts/score-purchases.cjs` (`run`, `score`, `names`, `autotick`) measures against it. See `docs/purchase-desk.md` > Measuring accuracy.

### Supplier arithmetic (verified on all 132 rows)

| Basis | Suppliers | Formula |
| --- | --- | --- |
| gross (Amount before discount and GST) | Vimal, Guddu, Sharma, Agrawal | `net = amount/qty x (1-dis%) x (1+gst%)` |
| net (Amount after both) | Shree Hari, Hariom, Pashu, Milan | `net = amount/qty` |

Free schemes are already baked into Amount, so the formulas hold on scheme rows. Guddu prints SGST and CGST in columns the reader ignores (`gst` is unmapped), so for Guddu the net can only be shown to imply one standard GST slab (`plausible`); that is not enough to auto-check. Mapping those two columns would unlock Guddu.

### Baseline (reader alone, 132 of 132 rows, before these changes)

Exact match: name 72.7% (36 wrong, mostly trailing junk such as `TACRONOL OINTMENT er`), MRP 96.9% (4 wrong), **net 95.9% (4 wrong: `41.59` for 43.59, `199 86`, `2481`, `85.77` for 55.77)**, quantity 65.2% (39 wrong, mostly `2.000` read as `2000`, `2909`, `4.002`), amount 96.2%.

### What was built

- `netCheck` / `supplierBasis` (`purchase-core.js`): status `agree`, `repair`, `disagree`, `missing`, `plausible`, `unknown`. A lost decimal (`2481`, `199 86`) is restored only when the arithmetic confirms it. A clean-looking wrong value is flagged with both numbers and never overwritten.
- `impliedQuantity`: restores a quantity the OCR could not read as a whole number when net and amount imply exactly one whole number. A clean whole number that conflicts is flagged.
- `purchase-names.js`: exact normalised match is `known`; a similar name is only a suggestion (bigram or edit-distance score of at least 0.8), with `strengthDiffers` when the digits differ. MRP is `known-match`, `differs-from-known` or `unknown`.
- `purchase-inventory.js`: one read-only `GET /api/medicines` per page load (names and MRPs only). 401, 404, offline or a bad body all mean unavailable and silent. The desk never writes to inventory.
- `autoCheck` / `rowFacts` (`purchase-review.js`): auto-tick conditions; `core` means name, MRP and net are independently confirmed. Learning only from rows the owner ticks.
- UI: rule lines under the row form (green when confirmed, amber with a Use button when not), **Auto-check rows that pass**, **Undo auto-checks**, a status line, and provenance in the export (`Auto-checked by rules`, reasons in Notes).

### Measured on the real PDF (see numbers below, produced by the scorecard)

Fresh in-app run (132 of 132 rows, desk repairs applied): name 72.7% (unchanged; the stock list fixes these, not the reader), MRP 96.9%, **net 97.5% (2 wrong, both flagged `disagree` with a Use button, none accepted)**, quantity **84.1%** (was 65.2%), amount 96.2%.

Net cross-check on the 122 rows that print a net: `agree` 86 (all right), `disagree` 12 (2 truly wrong, 10 where a misread quantity or amount made a right net look wrong), `plausible` 8 (Guddu), `unknown` 15. **Zero rows where the check agreed with a wrong net.** Restored by arithmetic: 27 values.

Best case simulation (stock list holds every name and MRP): 61 of 130 rows have name, MRP and net independently confirmed and **0 of them have a wrong name, MRP, net, quantity or amount**; 3 rows are fully auto-checked (the rest are held back by batch and expiry reads). Per supplier core rows: Vimal 46/62, Milan 13/28, Shree Hari 1/7, Hariom 1/4, Guddu 0/20 (GST not read), Pashu and Sharma 0 (no printed net), Agrawal 0/1.

### Findings the next session should know

- **Batch and expiry are the weak spot and have no arithmetic anchor.** In the real run 78 of 132 batch cells and 36 expiry cells had OCR confidence below 80, 41 expiries were unusable (`229`, `428`, `827`), and 6 batches were empty. So in the best case (stock list already contains every name) only a handful of rows can be fully auto-checked, but roughly 60 rows have name, MRP and net confirmed independently ("core") and then only need batch and expiry looked at. Improving batch/expiry reading (separate crop, larger scale, digits-only whitelist for expiry) is the next accuracy lever.
- Whether the owner's stock list spells names like the suppliers is unmeasured; the scorecard assumes the best case. The memory of ticked rows helps over time.
- Not done: read Guddu SGST/CGST; the unit-mismatch row (Vimal p6 r28); Shree Hari invoice number; the owner's "other concerns" and "uploading and verifying thing" from the first message are still unexplained.
- Line endings: the repo is CRLF; the Edit tool may write LF, so run `sed -i 's/$//; s/$//'` on edited tracked files and check `git diff --stat` stays small.

## 2 December 2026 (night) — progress bar, typable net rate, no invoice total

- **Overall progress bar** (`#journey` in `purchases.html`, `journeyFacts`/`renderJourney` in `purchase-import.js`): 50% is the machine (reading pages 60%, rechecking and refining 40%), 50% is the owner's checks (rows reviewed or cancelled / all rows). It only moves forward during a run (`journey.high`) and reaches 100% only when every row is checked. Real-PDF run: 0 to 30% reading, 30 to 50% rechecking (about 5 min total), then "Ready for your checks 50%".
- **Net rate is always typable.** Typing sets `row.netEntered` and the arithmetic check then runs on the typed value; the read-only state in calculate mode is gone. Suppliers that print no net rate (Pashu, Sharma) get a **calculated** net: `purchase-core.js` `derivedNet` (needs amount, whole-number qty, and for gross suppliers GST and discount; refused when it would exceed the MRP, e.g. a lost-decimal amount). Such a row is marked `row.netDerived`, shown as "calculated", and can never be auto-checked because the net cannot confirm itself (circularity rule in `netCheck`). Real run: 5 Pashu nets calculated; Sharma and some Pashu rows stay blank for the owner to type.
- **Invoice total removed.** The "Expected sum of printed line amounts" field and its checks are gone. The per-row amount stays (the net arithmetic needs it), but a missing amount no longer blocks a row.
- **Row counts pre-filled** (`prefillRowCounts`) when printed row numbers run 1..n; the owner still confirms them against crossed-out lines.
- Open: Sharma GST is unmapped so its net cannot be calculated; Guddu SGST/CGST still unread; batch and expiry accuracy has no ground truth.

## 2 December 2026 (night, later) — digital invoice reader

- New `purchase-text.js` (pure, UMD, unit-tested in `tests/purchase-text.test.js`): `readTextTable(items, {width,height})` finds the header line (product + qty + 2 more known columns), maps columns by header text, groups body lines into rows (wrapped names join the row above, a Total line stops the table) and returns rows in the scan reader's shape with `confidence: 100` per cell, plus a synthetic `layout` (`profile: "text"`). Plain `Rate` is ignored on purpose; split CGST+SGST are summed into GST; a table with no row-number column gets `unprintedLine`.
- `purchase-ocr.js` `renderFile` now also yields `textItems` for a PDF page that has no full-page picture (a scan's hidden OCR text layer is never trusted). `readPage(..., digital)` returns the text reading with `page.source = "text"` and no OCR; any page the text reader cannot parse falls back to OCR.
- `tests/purchase-digital.browser.cjs` prints a synthetic invoice to PDF and asserts exact values with `source === "text"`. Not in `npm test` (needs Playwright and network for PDF.js).
- Unknown until a real digital sample arrives: each supplier's actual header wording and layout. The classifier in `classify()` is the one place to extend. Re-reading a text page from its stored image uses OCR (text items are not stored). Excel/CSV not supported.
