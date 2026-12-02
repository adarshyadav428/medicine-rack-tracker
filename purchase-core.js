/* Deterministic purchase rules. No network, inventory writes, or OCR guesses. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PurchaseCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const fields = [
    ["line", "Printed row"],
    ["medicine", "Medicine / strength"],
    ["pack", "Pack"],
    ["qty", "Quantity received"],
    ["batch", "Batch"],
    ["expiry", "Expiry (MM/YY)"],
    ["mrp", "MRP"],
    ["net", "Net rate"],
    ["amount", "Printed line amount"],
    ["gst", "GST %"],
    ["discount", "Discount %"],
  ];
  function number(value) {
    const s = String(value ?? "").trim();
    // Commas only as thousands separators. Never guess misplaced decimals or O/0.
    if (
      !/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/.test(s)
    )
      return null;
    const n = Number(s.replace(/,/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  function expiry(value) {
    const m = String(value || "")
      .trim()
      .match(/^(\d{1,2})[\/-](\d{2}|\d{4})$/);
    if (!m || +m[1] < 1 || +m[1] > 12) return null;
    const year = m[2].length === 2 ? 2000 + +m[2] : +m[2];
    return year >= 2000 && year <= 2099
      ? `${year}-${m[1].padStart(2, "0")}`
      : null;
  }
  function netRate(row) {
    if (row.netMode !== "calculate") return number(row.net);
    const amount = number(row.amount),
      qty = number(row.qty),
      gst = number(row.gst),
      discount = number(row.discount);
    if (
      !row.baseConfirmed ||
      amount === null ||
      !qty ||
      gst === null ||
      discount === null ||
      gst > 100 ||
      discount > 100
    )
      return null;
    return (
      Math.round(
        ((amount * (1 + gst / 100) * (1 - discount / 100)) / qty +
          Number.EPSILON) *
          100,
      ) / 100
    );
  }
  // What the printed Amount column already contains. Checked by hand against
  // every row of the real bills: "gross" suppliers print Amount before discount
  // and GST; "net" suppliers print it after both. A supplier we have not
  // checked gets no arithmetic verdict rather than a guessed one.
  function supplierBasis(seller) {
    const name = String(seller || "");
    if (/VIMAL\s+MEDICALS|GUDDU\s*MEDICALS|SHARMA\s+AGENCIES|AGRAWAL\s+MEDICAL/i.test(name))
      return "gross";
    if (/SHREE\s+HARI|HARIOM|PASHU\s+AUSHADHI|MILAN\s+DRUG/i.test(name))
      return "net";
    return null;
  }
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  const NET_TOLERANCE = 0.02;
  // Restores the decimal point in a printed rate that did not read as a number.
  function repairedRate(text, calculated) {
    const raw = String(text ?? "").trim();
    if (!raw) return null;
    const cleaned = raw.replace(/[^\d.]/g, "").replace(/^\.+|\.+$/g, "");
    const digits = raw.replace(/\D/g, "");
    const options = [
      raw.replace(/[\s,]+/g, "."),
      cleaned,
      digits.length >= 3 ? `${digits.slice(0, -2)}.${digits.slice(-2)}` : "",
    ];
    for (const option of options) {
      if (!/^\d+\.\d{1,2}$/.test(option)) continue;
      if (Math.abs(Number(option) - calculated) <= NET_TOLERANCE)
        return round2(Number(option));
    }
    return null;
  }
  // Net rate from the row's own Amount, Quantity, Discount and GST, so the
  // printed Net rate is checked against arithmetic instead of trusted.
  // agree/repair/disagree/missing carry a `calculated` value; unknown does not.
  const GST_SLABS = [0, 5, 12, 18, 28];
  function netCheck(row, basis, mapped = null) {
    const none = { status: "unknown", printed: number(row.net), calculated: null };
    // A net the desk calculated itself cannot be checked against the same figures.
    if (!basis || row.netMode === "calculate" || row.netDerived) return none;
    const amount = number(row.amount),
      qty = number(row.qty);
    if (amount === null || !(qty > 0)) return none;
    let calculated = amount / qty;
    if (basis === "gross") {
      const gst = number(row.gst),
        discount = number(row.discount);
      if (discount === null || discount > 100) return none;
      if (gst === null && mapped && !mapped.has("gst")) {
        // GST is not a column we read (Guddu prints SGST and CGST). The printed
        // net can still be checked: it must imply one standard GST slab.
        const printed = number(row.net);
        if (printed === null) return none;
        const base = calculated * (1 - discount / 100);
        const implied = GST_SLABS.filter(
          (slab) => Math.abs(round2(base * (1 + slab / 100)) - printed) <= NET_TOLERANCE,
        );
        return implied.length === 1
          ? { status: "plausible", printed, calculated: printed, impliedGst: implied[0] }
          : { status: "disagree", printed, calculated: null };
      }
      if (gst === null || gst > 100) return none;
      calculated *= (1 - discount / 100) * (1 + gst / 100);
    }
    calculated = round2(calculated);
    const printed = number(row.net);
    if (printed !== null && Math.abs(printed - calculated) <= NET_TOLERANCE)
      return { status: "agree", printed, calculated };
    if (!String(row.net ?? "").trim())
      return { status: "missing", printed: null, calculated };
    // A printed value with a decimal point that merely disagrees (41.59 for
    // 43.59) is a misread digit: never rewritten. Text with no decimal point
    // ("2481", "199 86") lost its point, and is restored only on a match.
    const lostPoint = printed === null || !/[.]/.test(String(row.net));
    const repaired = lostPoint ? repairedRate(row.net, calculated) : null;
    return repaired === null
      ? { status: "disagree", printed, calculated }
      : { status: "repair", printed, calculated, repaired };
  }
  // For a supplier that prints no net rate: the net the row's own figures give.
  // Only offered where the supplier's basis is known and the inputs read cleanly.
  function derivedNet(row, basis) {
    if (!basis) return null;
    const amount = number(row.amount),
      qty = number(row.qty);
    if (!(amount > 0) || !(qty > 0) || !Number.isInteger(qty)) return null;
    let net = amount / qty;
    if (basis === "gross") {
      const gst = number(row.gst),
        discount = number(row.discount);
      if (gst === null || discount === null || gst > 100 || discount > 100)
        return null;
      net *= (1 - discount / 100) * (1 + gst / 100);
    }
    net = round2(net);
    // A calculated net above the printed MRP means the amount or quantity was
    // misread (e.g. a lost decimal point), so nothing is offered.
    const mrp = number(row.mrp);
    if (mrp > 0 && net > mrp) return null;
    return net;
  }
  // The whole-number quantity that the printed net rate, amount (and discount
  // and GST) jointly imply. Only offered for a quantity the OCR did not read
  // as a clean whole number; a clean number that disagrees is left to the owner.
  function impliedQuantity(row, basis) {
    if (!basis || row.netMode === "calculate") return null;
    const typed = number(row.qty);
    if (typed !== null && Number.isInteger(typed) && typed > 0) return null;
    const amount = number(row.amount),
      net = number(row.net);
    if (amount === null || !(net > 0) || !(amount > 0)) return null;
    let factor = 1;
    if (basis === "gross") {
      const gst = number(row.gst),
        discount = number(row.discount);
      if (gst === null || discount === null || gst > 100 || discount > 100)
        return null;
      factor = (1 - discount / 100) * (1 + gst / 100);
    }
    const qty = Math.round((amount * factor) / net);
    if (qty < 1 || qty > 10000) return null;
    return Math.abs(round2((amount * factor) / qty) - net) <= NET_TOLERANCE
      ? qty
      : null;
  }
  function rowIssues(row) {
    if (row.cancelled)
      return row.note?.trim() ? [] : ["Give the reason for cancellation."];
    const issues = [];
    if (!Number.isInteger(number(row.line)) || number(row.line) < 1)
      issues.push("Check the printed row number.");
    for (const [key, label] of [
      ["medicine", "Medicine / strength"],
      ["pack", "Pack"],
      ["batch", "Batch"],
    ]) {
      if (key === "pack" && row.combinedPack) continue;
      if (!String(row[key] || "").trim()) issues.push(`${label} is missing.`);
    }
    if (!expiry(row.expiry))
      issues.push("Expiry is missing or unclear. Enter month/year only.");
    if (!(number(row.qty) > 0))
      issues.push("Quantity must be a clear positive number. Ignore Free.");
    if (!(number(row.mrp) > 0)) issues.push("MRP is missing or unclear.");
    if (netRate(row) === null || netRate(row) < 0)
      issues.push(
        "Net rate is missing, unclear, or its calculation basis is unconfirmed.",
      );
    if (netRate(row) > number(row.mrp))
      issues.push("Net rate exceeds MRP; resolve the rate or unit mismatch.");
    return issues;
  }
  function pageIssues(page) {
    const issues = [];
    if (page.error) issues.push(page.error);
    if (!page.countConfirmed)
      issues.push(
        "Compare the row count and marked/crossed-out items with the original page.",
      );
    if (number(page.expectedRows) !== page.rows.length)
      issues.push(
        `Expected ${page.expectedRows || "?"} printed rows; extracted ${page.rows.length}.`,
      );
    if (!page.rows.length)
      issues.push(
        "No purchase rows found. Adjust the reading area or add missing rows.",
      );
    if (
      !Number.isInteger(number(page.printedPage)) ||
      number(page.printedPage) < 1
    )
      issues.push("Confirm the printed page number.");
    return issues;
  }
  function invoiceIssues(doc) {
    const issues = [];
    if (
      !doc.seller?.trim() ||
      !doc.invoice?.trim() ||
      !/^\d{4}-\d{2}-\d{2}$/.test(doc.date || "") ||
      !Number.isFinite(Date.parse(doc.date))
    )
      issues.push("Confirm supplier, invoice number, and invoice date.");
    if (!doc.identityConfirmed)
      issues.push(
        "Check that every page belongs to this supplier and invoice.",
      );
    if (!doc.complete)
      issues.push("Add all invoice pages and confirm the invoice is complete.");
    if (!doc.pages.length) issues.push("Upload an invoice.");
    const sorted = [...doc.pages].sort(
      (a, b) => number(a.printedPage) - number(b.printedPage),
    );
    if (sorted.some((p, i) => number(p.printedPage) !== i + 1))
      issues.push(
        "Printed page numbers must run from 1 without gaps or duplicates.",
      );
    if (sorted.at(-1)?.continued)
      issues.push(
        "The last page says Continued. Add the final page or correct this reading after checking the source.",
      );
    for (const p of sorted)
      for (const issue of pageIssues(p))
        issues.push(`Page ${p.printedPage || "?"}: ${issue}`);
    const rows = sorted.flatMap((p) => p.rows);
    const serials = rows.map((r) => number(r.line));
    const perPageSequence = sorted.every((p) =>
      p.rows.every((r, i) => number(r.line) === i + 1),
    );
    if (serials.some((n, i) => n !== i + 1) && !perPageSequence)
      issues.push(
        "Printed row numbers must run from 1 without gaps or duplicates, across the invoice or on each page. Check missing or repeated rows.",
      );
    return [...new Set(issues)];
  }
  function invalidate(doc, row) {
    doc.updatedAt = new Date().toISOString();
    if (row) {
      row.reviewed = false;
      delete row.autoChecked;
    }
  }
  function exportTables(docs) {
    const columns = [
      "Supplier",
      "Invoice",
      "Invoice date",
      "Source file",
      "Source page",
      "Printed page",
      "Printed row",
      "Medicine / strength",
      "Pack",
      "Quantity received",
      "Batch",
      "Expiry as written",
      "Expiry month",
      "MRP",
      "Net rate",
      "Net rate source",
      "Printed line amount",
      "GST %",
      "Discount %",
      "Status",
      "Notes",
      "Original OCR row",
      "Source SHA-256",
    ];
    const verified = [columns],
      pending = [columns.concat("Question")],
      record = [columns];
    for (const doc of docs) {
      const invoiceErrors = invoiceIssues(doc);
      if (invoiceErrors.length)
        pending.push([
          doc.seller,
          doc.invoice,
          doc.date,
          ...Array(20).fill(""),
          invoiceErrors.join(" "),
        ]);
      for (const page of doc.pages)
        for (const row of page.rows) {
          const issues = rowIssues(row);
          const ok =
            !invoiceErrors.length &&
            row.reviewed &&
            !issues.length &&
            !row.cancelled;
          const status = row.cancelled
            ? "Cancelled / not supplied"
            : ok
              ? row.autoChecked
                ? "Auto-checked by rules"
                : "Verified against source"
              : "Needs checking";
          const cells = [
            doc.seller,
            doc.invoice,
            doc.date,
            page.fileName,
            page.filePage,
            page.printedPage,
            row.line,
            row.medicine,
            row.pack,
            row.cancelled ? 0 : (number(row.qty) ?? row.qty),
            row.batch,
            row.expiry,
            expiry(row.expiry) || "",
            number(row.mrp) ?? row.mrp,
            netRate(row) ?? row.net,
            row.netMode === "calculate"
              ? "Calculated from confirmed pre-adjustment amount"
              : row.netDerived
                ? "Calculated from amount and quantity (supplier prints no net rate)"
                : row.netEntered
                  ? "Entered by owner"
                  : "Printed",
            number(row.amount) ?? row.amount,
            row.gst,
            row.discount,
            status,
            [row.note, ok && row.autoChecked ? `Auto-checked: ${row.autoChecked.reasons.join("; ")}` : ""]
              .filter(Boolean)
              .join(" · "),
            row.raw || "",
            page.hash,
          ];
          record.push(cells);
          if (ok) verified.push(cells);
          else if (!row.cancelled || issues.length || !row.reviewed)
            pending.push(
              cells.concat(
                [
                  ...issues,
                  ...(!row.reviewed
                    ? ["Check this row against the original scan."]
                    : []),
                  ...invoiceErrors,
                ].join(" "),
              ),
            );
        }
    }
    return {
      "Verified purchases": verified,
      "Needs checking": pending,
      "Invoice record": record,
    };
  }
  function words(data) {
    return (data.blocks || []).flatMap((b) =>
      (b.paragraphs || []).flatMap((p) =>
        (p.lines || []).flatMap((l) => l.words || []),
      ),
    );
  }
  function metadata(text) {
    const inv =
      text.match(
        /\b(?:[itl]nv(?:oice)?|bill)\.?\s*(?:N[OD]\.?|Number)\s*[:.©]*\s*([A-Z]*\d[A-Z0-9/-]*)/i,
      )?.[1] || "";
    const d = text.match(
      /(?:\bDate|Bill\s*DT\.?)\s*[:.]?\s*(\d{1,2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{4})/i,
    );
    const seller = /VIMAL\s+MEDICALS|vimalmedicalsazm/i.test(text)
      ? "VIMAL MEDICALS"
      : /MILAN\s+DRUG\s+HOUSE/i.test(text)
        ? "MILAN DRUG HOUSE"
        : /SHRI\s+SAI\s+MEDICAL\s+AGENCY/i.test(text)
          ? "SHRI SAI MEDICAL AGENCY"
          : /GUDDU\s*MEDICALS|guddumedicals69/i.test(text)
            ? "GUDDU MEDICALS"
            : /AGRAWAL\s+MEDICAL\s+STORE/i.test(text)
              ? "AGRAWAL MEDICAL STORE"
              : /VINAYAK\s+MEDICAL\s+AGENCIES/i.test(text)
                ? "VINAYAK MEDICAL AGENCIES"
                : /ANIL\s+MEDICAL\s+STORE/i.test(text)
                  ? "ANIL MEDICAL STORE"
                  : /\bSHARMA\s+AGENCIES\b/i.test(text)
                    ? "SHARMA AGENCIES"
                    : /\bSHREE\s+HARI\s+TRADING\b/i.test(text)
                      ? "SHREE HARI TRADING COMPANY"
                      : /\bHARIOM\s+PHARMA\b/i.test(text)
                        ? "HARIOM PHARMA"
                        : /\bPASHU\s+AUSHADHI\s+KENDRA\b/i.test(text)
                          ? "PASHU AUSHADHI KENDRA"
                          : "";
    const headingDates =
      seller === "GUDDU MEDICALS"
        ? [
            ...text
              .split(/\bQty\b/i)[0]
              .matchAll(/\b(\d{2})\/(\d{2})\/(\d{4})\b/g),
          ]
        : [];
    const date = d || (headingDates.length === 1 ? headingDates[0] : null);
    const serial = text.match(
      /\bSerial\s+No\.?\s*[:+.]?\s*(?:\d{2}\s*\/?\s*\d{2}\s*\/\s*)?([A-Z]+\d{5,})\b/i,
    )?.[1];
    return {
      invoice: inv || serial || "",
      seller,
      date: date
        ? `${date[3]}-${date[2].padStart(2, "0")}-${date[1].padStart(2, "0")}`
        : "",
      printedPage: text.match(/Page\s*No[.\s:)]*(\d+)/i)?.[1] || "",
      continued: /Continued\s*\.?|\btotal\s+c\s*\/\s*f\b/i.test(text),
    };
  }
  return {
    fields,
    number,
    expiry,
    netRate,
    supplierBasis,
    netCheck,
    derivedNet,
    impliedQuantity,
    rowIssues,
    pageIssues,
    invoiceIssues,
    invalidate,
    exportTables,
    words,
    metadata,
  };
});
