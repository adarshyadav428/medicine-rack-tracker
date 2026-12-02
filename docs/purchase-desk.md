# Purchase bills

Open **Purchase bills** from Home, Medicine Database or Billing. This is a separate purchase register; it never calls the inventory replacement importer or writes stock, racks, selling prices, bills, or customers.

For a local preview, run `npm run purchases` and open <http://127.0.0.1:4321/purchases.html>. That preview serves only this feature, not the rest of the shop app.

## Daily use

To import several invoices, leave Upload mode on **Detect separate invoices**. You can select a PDF containing multiple invoices or choose several PDFs together. Within each PDF, pages with matching supplier and invoice numbers stay together. A page with an unreadable identity stays separate unless there is evidence it continues the preceding invoice. Check the resulting drafts against the scans. Choose **Pages of one bill** when selected files belong to the same invoice. Identified conflicts still create separate drafts. Stop reading keeps completed pages and prevents later files from starting.

Open **Import results** to see how many source pages are in browser drafts, which produced rows, and how many invoices are ready to save. Expand **See each PDF page** to open a page or see its error. A page can be saved with zero rows. **Retry unread pages** reruns the current reader on those saved scans. If a page never opened or was interrupted before being saved, select the same PDF again to resume. For a page with some rows, open its scan and use **Detect layout again** if you want to replace that page's draft reading.

Inspect the drafts using **Invoice drafts**. After completing invoice and page checks and checking every row, **Save all checked bills** sends fully checked invoices to Google Sheets. It stops on the first unconfirmed Google save and reports how many Google confirmed. A retry updates those draft IDs. Configure the Google connection before the first save. Saving an individual bill can also put unresolved entries in **Needs checking**.

The main view is now an editable table showing all rows across the invoice's pages. Edit medicine, quantity, MRP, net rate, batch and expiry directly in the cells. Tab moves to the next cell. Tick Checked for each row after comparing it with the scan. A row's source button opens its scan and detailed form; Page checks / scan opens the page-count and continuation controls. Amber cells indicate uncertain or differing readings. The save bar stays under the table, with Copy table, Open Google Sheet, and Save bill to Google Sheets.

## Google Sheets connection (one time)

The newly created purchase workbook is linked by Open Google Sheet. Direct saving uses a small Google Apps Script deployed in the owner's Google account. This is separate from the chat's Google Drive connector, which the standalone app cannot reuse.

1. Choose Google connection settings, then Copy connection script. Open the linked Google Apps Script editor and replace its starter code with the copied script.
2. Deploy → New deployment → Web app. Execute as Me; access Anyone. Authorize the script in your own Google account. A random 256-bit connection key restricts accepted writes; keep both the script and key private.
3. Paste the Web app URL ending in /exec into the app and save the connection. Save bill to Google Sheets then sends only the current bill's tabular data. It waits for explicit confirmation; a failure is never displayed as a successful save.

There is no paid service, API subscription, or Google Cloud OAuth client setup. This deployment has to be authorized in the owner's Google account; creating the sheet through the chat does not deploy this connection automatically. Until it is deployed, Copy table and Download Excel remain available. Copy table includes an explicit status column for unverified rows.

The script retains other invoices and replaces only the current invoice's records, identified by a hidden Purchase desk ID column, in the three dedicated tabs. Retrying a save does not append duplicates of the same draft. Rescanning into a new draft produces a new identifier; check duplicate invoice numbers yourself. Corrections should be made in the app and saved again; manually editing a synced bill in the three dedicated tabs can be overwritten by its next save. Browser draft deletion does not delete a previously synced invoice. Connection details are stored separately in this browser and are not included in a draft backup.

1. Scan one complete supplier invoice using the Epson L3210: colour, 300 dpi, all pages in one PDF. Multiple files for the same invoice can also be selected together. Keep the paper flat and in the same position.
2. Choose the file(s) in Purchase bills. Reading happens in the browser. Upload other invoices separately so each keeps its own source record.
3. Check supplier, invoice number and date. For each page, enter its printed row count and confirm the cancellation marks. Select each row, compare with the original scan, correct any errors, then choose **Checked against scan · next**. There is no bulk “trust OCR” button. Amber underlines indicate low reading confidence or differing readings, not a calibrated probability of error.
4. Use **Cancelled / not supplied** and a reason for cancelled lines. They stay in the invoice record and printed-amount reconciliation but never enter received purchases. Quantity is the final quantity received. **Free is not extracted or used.**
5. Keep the printed net rate. Only when absent, choose Calculate and explicitly confirm that the line amount is before GST and discount. Calculation: amount × (1 + GST/100) × (1 − discount/100) ÷ quantity. Do not apply this to a line amount already discounted or taxed.
6. Add missing pages with **Add remaining pages**. Confirm completeness and enter the expected sum of printed line amounts, including cancellations. This is not necessarily the grand total: invoice-level tax, discount and rounding may use a different basis. A mismatch keeps all items out of Verified purchases.
7. Download the spreadsheet. It contains **Verified purchases**, **Needs checking**, and **Invoice record**. It opens in Excel or Google Sheets. It is **not** an inventory replacement file.

Missing expiry, batch, rate, medicine, pack or quantity remains unresolved. Month/year expiry is kept as month precision, not an invented day. Batch characters and decimal points are not repaired by guessing. A valid-looking but incorrect OCR result is still possible: every row must be checked.

## Supplier layouts

Vimal has a supplier template. Guddu uses its own layout when the printed headings and borders match. Guddu's combined **Item Name & Packing** text stays together, and its **Net** and **Amount** columns are read separately. Other ruled invoices need identifiable headings and table boundaries before the app fills rows. If the app cannot confirm the layout, it retains the scan and requests a mapping.

## Batch review

The app saves the initial drafts for the selected batch, then rereads doubtful cells in your browser. Each cell gets up to two extra reads and each page gets up to 30 seconds of extra reading. **Stop reading** keeps completed results. **Recheck extracted values** starts the pass for existing drafts and resumes any unfinished retries.

**Batch review** puts invoice and page checks before cell issues. Choose an issue or click **Next issue** to see the relevant source. The extra reads can fill a blank or invalid draft value when they agree. Conflicting readings stay available for comparison. Manual edits and checked rows are protected. Check the remaining cells and ordinary unchecked rows against the bill before saving.

To measure the 99% target, compare the first read and the rechecked values with a hand-checked reference for each recurring supplier layout. Report exact matches for medicine and strength, quantity, MRP, printed net rate, batch and expiry where there is a readable source value. Count missing rows and missed values as errors, and record the fields still needing correction and the operator's review time. Agreement between OCR readings is a review signal, not measured accuracy.

For an existing draft with shifted columns, select the affected page under **Page checks / scan**, then click **Detect layout again**. Successful detection replaces that page's draft rows and clears page review. A failed reread keeps the existing rows. If needed, use **Adjust reading area / columns** to set the page area and map fields, keep **Free** on **Ignore**, then click **Read this area again**. You can save the layout for reuse. An automatic reading only uses saved column boundaries when they agree with the detected layout. Use **Use saved layout** and a manual reread to intentionally apply a different mapping.

Rotated pages can be turned with Rotate page and read again. Obscured handwriting cannot be reconstructed; check the pack or supplier copy and record the correction source. If OCR misses a line, Add missing row. Remove false OCR row is for non-item text, not cancellations. Earlier readings and removed rows remain in the backup audit history.

## Storage and privacy

Documents, images, corrections and review states are stored in IndexedDB on this browser and origin. They do not sync to another device or a different site address. They are accessible to people using this browser profile. Browser data deletion removes them. Use **Back up work** regularly: the JSON backup includes original files, page images and corrections. Restore merges new invoice IDs and resets review confirmations for rechecking; existing IDs are not overwritten. Do not share backups publicly.

Tesseract.js 7.0.0, its language data, PDF.js 6.5.438 and SheetJS 0.18.5 are downloaded from public CDNs. Invoice pixels are processed locally, not posted to an OCR service. Internet is required for those dependencies on a fresh browser. There is no paid API or API key. No offline guarantee is made.

Exact duplicate source files are detected by SHA-256. Rescanning the same invoice produces a different file; check invoice identity to avoid recording it twice. Stopping a multi-page upload retains completed pages; reselecting an unfinished source resumes remaining pages. Source pages and printed pages are recorded separately.

## Verification

`npm test` includes purchase arithmetic and export gate tests. `node tests/purchase-desk.browser.cjs` exercises browser storage, corrections, missing-data blocking, cancellation, XLSX export, duplicate-file detection and reload (Playwright required; set `PLAYWRIGHT_MODULE` and optionally `PLAYWRIGHT_CHROMIUM_EXECUTABLE` if not on the default paths). Real scan OCR is additionally tested locally; real supplier invoices are not committed as fixtures.

This first version reduces retyping but still requires row review. Measure correction time on the shop's actual supplier formats before expanding use. It does not provide unattended, error-free invoice posting or batch-aware inventory synchronization.
