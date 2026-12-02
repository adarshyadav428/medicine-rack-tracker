// A reading can support a suggestion. Only the owner can verify a purchase.
const CORE = globalThis.PurchaseCore;
const NAMES = globalThis.PurchaseNames;
const VARIANTS = ["contrast", "tight"];
const QUALITY_FLOOR = 80; // A triage heuristic, never an accuracy estimate.
const MINIMUM_RETRY_QUALITY = 50;
const ROW_FIELDS = CORE.fields.map(([key]) => key);
const OPTIONAL = new Set(["gst", "discount"]);
const AUTO_SOFT = new Set(["line", "pack"]);
const AUTO_ARITHMETIC = new Set(["net", "qty", "amount", "gst", "discount"]);

function wasEdited(row, key) {
  return row.audit?.some((entry) => entry.field === key && entry.at);
}

function canonical(key, value) {
  const text = String(value ?? "").trim();
  if (key === "expiry") return CORE.expiry(text);
  if (key === "line" || key === "qty") {
    const n = CORE.number(text);
    return n > 0 && (key !== "line" || Number.isInteger(n)) ? n : null;
  }
  if (["mrp", "net", "amount", "gst", "discount"].includes(key)) {
    const n = CORE.number(text);
    if (
      n === null ||
      (key === "mrp" && n === 0) ||
      (OPTIONAL.has(key) && n > 100)
    )
      return null;
    return n;
  }
  if (key === "batch")
    return /^[A-Za-z0-9][A-Za-z0-9./_-]*$/.test(text) ? text : null;
  return /[\p{L}\p{N}]/u.test(text) ? text.replace(/\s+/g, " ") : null;
}

function mappedFields(page) {
  return new Set(page.layout?.columns?.map((column) => column.type));
}

export function fieldIssue(
  row,
  key,
  mapped,
  basis = null,
) {
  if (row.reviewed || row.cancelled || (key === "pack" && row.combinedPack))
    return "";
  if (key === "net" && row.netMode === "calculate")
    return CORE.netRate(row) === null
      ? "Confirm the inputs for the net-rate calculation."
      : "";
  if (OPTIONAL.has(key) && !mapped.has(key) && row.netMode !== "calculate")
    return "";
  // The line amount only matters through the net rate it produces, and that
  // is checked on the net rate itself.
  if (key === "amount" && row.netMode !== "calculate") return "";
  if (
    ["net", "mrp"].includes(key) &&
    CORE.netRate(row) > CORE.number(row.mrp) &&
    CORE.number(row.mrp) > 0
  )
    return "Net rate exceeds MRP. Check both printed values and the pack unit.";
  if (canonical(key, row[key]) === null) return "Missing or unclear value.";
  if (wasEdited(row, key)) return "";
  if (key === "net") {
    const check = CORE.netCheck(row, basis, mapped);
    if (check.status === "disagree" && check.calculated === null)
      return `Printed net ${check.printed} matches no standard GST rate for this row's quantity, amount and discount. One of them is misread; compare with the scan.`;
    if (check.status === "disagree")
      return `Printed net ${check.printed} but this row's quantity, amount${basis === "gross" ? ", discount and GST" : ""} calculate to ${check.calculated.toFixed(2)}. One of them is misread; compare with the scan.`;
  }
  const current = canonical(key, row[key]);
  const firstAlternative = canonical(key, row.alternatives?.[key]);
  const recovered = row.recoveredFields?.includes(key);
  const evidence = row.extraReadings?.[key] ?? [];
  const disagrees = evidence.some((reading) => {
    const value = canonical(key, reading.value);
    return value !== null && value !== current;
  });
  if (
    disagrees ||
    (!recovered &&
      firstAlternative !== current &&
      row.alternatives?.[key] !== undefined)
  )
    return "The readings disagree. Compare them with the scan.";
  if (!recovered && row.confidence?.[key] < QUALITY_FLOOR)
    return "The first reading was unclear.";
  return "";
}

// A printed Net rate that would not read as a number is restored only when the
// restored value matches the arithmetic of the row's own figures. The original
// text is kept so the owner can see what was changed.
export function applyNetRepairs(draft) {
  const basis = CORE.supplierBasis(draft.seller);
  let repaired = 0;
  for (const page of draft.pages)
    for (const row of page.rows) {
      if (row.reviewed || row.cancelled || wasEdited(row, "net")) continue;
      const check = CORE.netCheck(row, basis, mappedFields(page));
      if (check.status !== "repair") continue;
      row.alternatives = { ...row.alternatives, net: row.net };
      row.netRepair = { from: row.net, to: check.repaired.toFixed(2) };
      row.net = check.repaired.toFixed(2);
      row.recoveredFields = [...new Set([...(row.recoveredFields ?? []), "net"])];
      repaired++;
    }
  return repaired;
}

// What the desk can establish about one row without the owner. knowledge is
// { index, aliases } built from the shop inventory and the owner's confirmed rows.
export function rowFacts(draft, page, row, knowledge) {
  const basis = CORE.supplierBasis(draft.seller);
  const mapped = mappedFields(page);
  const net = CORE.netCheck(row, basis, mapped);
  const name = knowledge?.index
    ? NAMES.matchName(row.medicine, knowledge.index, knowledge.aliases, draft.seller)
    : { status: "unknown", candidates: [] };
  const mrp = NAMES.mrpStatus(
    row.mrp,
    name.status === "known" ? name.entry.mrps : [],
    CORE.number,
  );
  return { basis, mapped, net, name, mrp };
}

// core: name, MRP and net rate are each confirmed independently of the OCR
// (stock list and arithmetic). Batch and expiry have no such anchor, so a
// core-verified row can still need the owner's eyes on those two cells.
//
// A row is ticked for the owner only when every figure that matters is
// confirmed by something other than one OCR pass. Net, quantity and amount are
// confirmed by arithmetic; name and MRP by what the shop already knows. Batch
// and expiry have no anchor, so they only count if every read was clear.
export function autoCheck(draft, page, row, knowledge) {
  if (row.reviewed) return { ok: false, done: true, blockers: [], reasons: [] };
  const blockers = [];
  if (row.cancelled) blockers.push("Cancelled rows are confirmed by you.");
  if (!page.countConfirmed)
    blockers.push("Confirm the row count and crossed-out items on this page first.");
  if (page.error || page.layout?.layoutIssue)
    blockers.push(page.error || page.layout.layoutIssue);
  if (row.netMode !== "printed")
    blockers.push("Net rate is not yet entered or calculated.");
  blockers.push(...CORE.rowIssues(row));
  const facts = rowFacts(draft, page, row, knowledge);
  for (const key of ROW_FIELDS) {
    // Printed row number and pack are descriptive, not purchase figures: they
    // only need to be present. Everything else must have clear, agreeing reads.
    // Net, quantity, amount, discount and GST that satisfy the arithmetic
    // together are confirmed by it, whatever the OCR confidence was.
    const soft =
      AUTO_SOFT.has(key) ||
      (facts.net.status === "agree" && AUTO_ARITHMETIC.has(key)) ||
      (facts.name.status === "known" && key === "medicine") ||
      (facts.mrp.status === "known-match" && key === "mrp");
    const reason = soft
      ? canonical(key, row[key]) === null && !(key === "pack" && row.combinedPack)
        ? "Missing or unclear value."
        : ""
      : fieldIssue(row, key, facts.mapped, facts.basis);
    if (reason)
      blockers.push(`${CORE.fields.find(([k]) => k === key)[1]}: ${reason}`);
  }
  if (facts.net.status !== "agree")
    blockers.push(
      row.netDerived
        ? "Net rate was calculated from this row's own amount and quantity, so it is not independently confirmed."
        : facts.net.status === "plausible"
        ? "Net rate cannot be confirmed by arithmetic because GST is not read for this supplier."
        : "Net rate is not confirmed by the row's own arithmetic.",
    );
  if (facts.name.status !== "known")
    blockers.push(
      facts.name.status === "near"
        ? `Name looks like "${facts.name.entry.name}"; confirm it.`
        : "Name is not in your stock list or confirmed rows.",
    );
  if (facts.mrp.status !== "known-match")
    blockers.push(
      facts.mrp.status === "differs-from-known"
        ? `MRP differs from the known ${facts.mrp.known.join(" / ")}.`
        : "MRP has nothing known to check against.",
    );
  // A fractional quantity (4.002 for 4.000) is a misread digit that the net
  // arithmetic is too coarse to catch, so it always goes to the owner.
  const wholeQty = Number.isInteger(CORE.number(row.qty));
  if (!wholeQty) blockers.push("Quantity is not a whole number.");
  const core =
    !row.cancelled &&
    wholeQty &&
    facts.net.status === "agree" &&
    facts.name.status === "known" &&
    facts.mrp.status === "known-match";
  if (blockers.length) return { ok: false, core, blockers, reasons: [], facts };
  return {
    ok: true,
    core,
    blockers,
    facts,
    reasons: [
      `Net ${facts.net.printed.toFixed(2)} matches ${facts.basis === "gross" ? "amount ÷ qty × discount × GST" : "amount ÷ qty"}`,
      "name matches stock list",
      "MRP matches known price",
      page.source === "text"
        ? "batch and expiry copied from the invoice's own text"
        : "batch and expiry read clearly (not independently verified)",
    ],
  };
}

// A supplier that prints no net rate: fill it from the row's own amount and
// quantity (and discount and GST where Amount is printed before them). It is
// marked as calculated, so it is never treated as independently confirmed.
export function applyDerivedNets(draft) {
  const basis = CORE.supplierBasis(draft.seller);
  let derived = 0;
  for (const page of draft.pages)
    for (const row of page.rows) {
      if (
        row.netMode !== "calculate" ||
        row.reviewed ||
        row.cancelled ||
        wasEdited(row, "net") ||
        String(row.net ?? "").trim()
      )
        continue;
      const net = CORE.derivedNet(row, basis);
      if (net === null) continue;
      row.net = net.toFixed(2);
      row.netMode = "printed";
      row.netDerived = { basis };
      derived++;
    }
  return derived;
}

// Printed page numbers and row counts: when the printed row numbers run 1..n
// the page's row count is known from the bill itself, so it is pre-filled.
// The owner still confirms it, and crossed-out lines, against the scan.
export function prefillRowCounts(draft) {
  let filled = 0;
  for (const page of draft.pages) {
    if (String(page.expectedRows ?? "").trim() || !page.rows.length) continue;
    const lines = page.rows.map((row) => CORE.number(row.line));
    if (lines.every((n, i) => n === i + 1)) {
      page.expectedRows = String(page.rows.length);
      filled++;
    }
  }
  return filled;
}

// A quantity that did not read as a whole number is restored only when the
// printed net rate and amount jointly imply exactly one whole number.
export function applyQtyRepairs(draft) {
  const basis = CORE.supplierBasis(draft.seller);
  let repaired = 0;
  for (const page of draft.pages)
    for (const row of page.rows) {
      if (row.reviewed || row.cancelled || wasEdited(row, "qty")) continue;
      const qty = CORE.impliedQuantity(row, basis);
      if (qty === null) continue;
      row.alternatives = { ...row.alternatives, qty: row.qty };
      row.qtyRepair = { from: row.qty, to: String(qty) };
      row.qty = String(qty);
      row.recoveredFields = [...new Set([...(row.recoveredFields ?? []), "qty"])];
      repaired++;
    }
  return repaired;
}

export function reviewIssues(draft) {
  const structure = [],
    fields = [];
  const pages = [...draft.pages].sort(
    (a, b) => CORE.number(a.printedPage) - CORE.number(b.printedPage),
  );
  const basis = CORE.supplierBasis(draft.seller);
  if (
    !draft.identityConfirmed ||
    !draft.seller ||
    !draft.invoice ||
    !draft.date
  )
    structure.push({
      key: "identityConfirmed",
      reason: "Check supplier, invoice number and date.",
    });
  if (!draft.complete || pages.at(-1)?.continued)
    structure.push({
      key: "complete",
      reason: "Confirm that all pages of this invoice are present.",
    });
  let serial = 1;
  const continuousLines = pages.every((page) =>
    page.rows.every((row) => CORE.number(row.line) === serial++),
  );
  for (const [index, page] of pages.entries()) {
    const pageId = page.id;
    if (CORE.number(page.printedPage) !== index + 1)
      structure.push({
        pageId,
        key: "printedPage",
        reason: "Check the printed page number and sequence.",
      });
    if (page.error || page.layout?.layoutIssue)
      structure.push({
        pageId,
        key: "show-checks",
        reason: page.error || page.layout.layoutIssue,
      });
    const pageRestarts = page.rows.every(
      (row, i) => CORE.number(row.line) === i + 1,
    );
    if (
      !page.countConfirmed ||
      page.rows.length === 0 ||
      CORE.number(page.expectedRows) !== page.rows.length ||
      (!continuousLines && !pageRestarts)
    )
      structure.push({
        pageId,
        key: "expectedRows",
        reason: "Check the item count, printed row numbers and cancellations.",
      });
    const mapped = mappedFields(page);
    for (const row of page.rows) {
      if (row.cancelled && !String(row.note ?? "").trim()) {
        fields.push({
          pageId,
          rowId: row.id,
          key: "note",
          reason: "Record the reason for cancellation.",
        });
        continue;
      }
      for (const key of ROW_FIELDS) {
        const reason = fieldIssue(row, key, mapped, basis);
        if (reason) fields.push({ pageId, rowId: row.id, key, reason });
      }
    }
  }
  return [...structure, ...fields];
}

function candidates(draft, page) {
  if (
    page.error ||
    page.layout?.layoutIssue ||
    !page.layout?.columns ||
    !page.image
  )
    return [];
  const mapped = mappedFields(page);
  const basis = CORE.supplierBasis(draft.seller);
  return page.rows
    .flatMap((row) => {
      if (
        !Number.isFinite(row.y0) ||
        !Number.isFinite(row.y1) ||
        row.y1 <= row.y0
      )
        return [];
      return ROW_FIELDS.filter(
        (key) =>
          mapped.has(key) &&
          !wasEdited(row, key) &&
          fieldIssue(row, key, mapped, basis) &&
          !(key === "net" && row.netMode === "calculate") &&
          (row.extraReadings?.[key]?.length ?? 0) < VARIANTS.length,
      ).map((key) => ({ row, key }));
    })
    .sort(
      (a, b) =>
        Number(canonical(a.key, a.row[a.key]) !== null) -
        Number(canonical(b.key, b.row[b.key]) !== null),
    );
}

function respectsRow(row, key, value) {
  const revised = { ...row, [key]: value };
  const mrp = CORE.number(revised.mrp);
  const priorMrp = CORE.number(row.mrp);
  return (
    mrp === null ||
    CORE.netRate(revised) === null ||
    CORE.netRate(revised) <= mrp ||
    (priorMrp > 0 && CORE.netRate(row) > priorMrp)
  );
}

function applyAgreement(draft, row, key, readings) {
  const [first, second] = readings;
  if (
    !first ||
    !second ||
    row.reviewed ||
    row.cancelled ||
    wasEdited(row, key) ||
    canonical(key, row[key]) !== null
  )
    return false;
  const comparable = canonical(key, first.value);
  if (
    comparable === null ||
    comparable !== canonical(key, second.value) ||
    [first, second].some(
      (reading) => reading.confidence < MINIMUM_RETRY_QUALITY,
    ) ||
    !respectsRow(row, key, first.value)
  )
    return false;
  row[key] = first.value;
  row.confidence ??= {};
  row.confidence[key] = Math.min(first.confidence, second.confidence);
  row.recoveredFields = [...new Set([...(row.recoveredFields ?? []), key])];
  return true;
}

export async function reviewPageFields(
  draft,
  page,
  { read, signal, budgetMs = 30000, onCell = () => {} },
) {
  const queue = candidates(draft, page);
  if (!queue.length) return { recovered: 0, attempts: 0, limited: false };
  const deadline = AbortSignal.timeout(budgetMs);
  const pageSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let recovered = 0,
    attempts = 0;
  try {
    for (const [index, { row, key }] of queue.entries()) {
      pageSignal.throwIfAborted();
      onCell(index + 1, queue.length);
      const results = ((row.extraReadings ??= {})[key] ??= []);
      for (const method of VARIANTS.slice(results.length)) {
        pageSignal.throwIfAborted();
        const { value, confidence } = await read(
          page,
          row,
          key,
          method,
          pageSignal,
        );
        pageSignal.throwIfAborted();
        results.push({
          method,
          value: String(value ?? "").trim(),
          confidence: Number.isFinite(confidence) ? confidence : 0,
        });
        attempts++;
      }
      if (applyAgreement(draft, row, key, results)) recovered++;
    }
  } catch (error) {
    if (!pageSignal.aborted) throw error;
  }
  return {
    recovered,
    attempts,
    limited: deadline.aborted,
    stopped: !!signal?.aborted,
  };
}
