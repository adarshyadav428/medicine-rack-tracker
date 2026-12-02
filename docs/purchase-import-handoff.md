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
