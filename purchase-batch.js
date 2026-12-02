// Files are separate invoices unless the owner explicitly chooses one bill's pages.
export async function importBatch(
  files,
  { mode = "separate", upload, isStopped = () => false, onProgress = () => {} },
) {
  const groups =
    mode === "pages"
      ? [Array.from(files)]
      : Array.from(files, (file) => [file]);
  const result = { processed: 0, failed: [], stopped: false, duplicates: 0 };
  for (let i = 0; i < groups.length; i++) {
    if (isStopped()) {
      result.stopped = true;
      break;
    }
    onProgress(i + 1, groups.length);
    try {
      const uploaded = await upload(groups[i]);
      result.duplicates += uploaded?.duplicates || 0;
      result.processed++;
    } catch (error) {
      if (isStopped()) {
        result.stopped = true;
        break;
      }
      result.failed.push({
        file: groups[i].map((f) => f.name).join(", "),
        message: error.message,
      });
    }
  }
  return result;
}
export function readyToSave(doc, core) {
  return (
    !core.invoiceIssues(doc).length &&
    doc.pages
      .flatMap((p) => p.rows)
      .every((row) => row.reviewed && !core.rowIssues(row).length)
  );
}
// Within one PDF, attach a page only when its identification agrees with the
// current supplier invoice or it carries explicit continuation evidence.
export function continuesInvoice(draft, page) {
  const last = draft?.pages.at(-1);
  if (!last) return false;
  const { seller, invoice, date, printedPage } = page.meta;
  if (
    !seller ||
    seller !== draft.seller ||
    (date && draft.date && date !== draft.date)
  )
    return false;
  if (invoice && draft.invoice)
    return invoice.toUpperCase() === draft.invoice.toUpperCase();
  const nextPage = +printedPage === +last.printedPage + 1;
  const carriedForward = /\btotal\s+b\s*[/i]?\s*f\b/i.test(page.ocrText || "");
  return Boolean(last.continued && (nextPage || carriedForward));
}
