import {
  renderFile,
  readPage,
  readColumns,
  imageCanvas,
  blobOf,
  loadScript,
  stop,
  resetStop,
  validateLayout,
  createReviewReader,
} from "./purchase-ocr.js";
import {
  applyDerivedNets,
  applyNetRepairs,
  applyQtyRepairs,
  autoCheck,
  prefillRowCounts,
  reviewIssues,
  reviewPageFields,
  rowFacts,
} from "./purchase-review.js";
import { loadInventory } from "./purchase-inventory.js";
import { SHEET_URL, connectionScript, saveGoogle } from "./purchase-google.js";
import {
  continuesInvoice,
  importBatch,
  readyToSave,
  sourceFullyRetained,
} from "./purchase-batch.js";
const C = globalThis.PurchaseCore,
  N = globalThis.PurchaseNames,
  $ = (id) => document.getElementById(id);
let docs = [],
  templates = {},
  memory = N.emptyMemory(),
  inventory = { available: false, entries: [] },
  knowledgeCache = null,
  lastImport = null,
  currentId = "",
  pageIndex = 0,
  rowIndex = 0,
  busy = false,
  batchActive = false,
  batchStopped = false,
  batchLabel = "",
  extraReviewController,
  reviewQueue = [],
  selectedIssue,
  zoom = 1,
  sourceUrl = "",
  saveTimer,
  db,
  saveQueue = Promise.resolve();
const doc = () => docs.find((d) => d.id === currentId),
  page = () => doc()?.pages[pageIndex],
  row = () => page()?.rows[rowIndex];
const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
const blankRow = () => ({
  id: crypto.randomUUID(),
  ...Object.fromEntries(C.fields.map(([k]) => [k, ""])),
  netMode: "printed",
  baseConfirmed: false,
  cancelled: false,
  reviewed: false,
  note: "",
  raw: "Manually added; check against original.",
  confidence: {},
  audit: [],
});
function message(text, error = false) {
  $("message").textContent = text;
  $("message").className = error ? "error" : "";
}
function caught(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      console.error(e);
      message(
        e.message ||
          "The action could not finish. Your saved draft is still available.",
        true,
      );
    }
  };
}
async function openDB() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("adarsh-purchase-desk", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("work");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function readSaved() {
  return new Promise((resolve, reject) => {
    const r = db.transaction("work").objectStore("work").get("state");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function saveNow() {
  clearTimeout(saveTimer);
  $("save-state").textContent = "Saving…";
  const snapshot = structuredClone({
    version: 1,
    docs,
    templates,
    lastImport,
    known: memory,
  });
  saveQueue = saveQueue
    .catch(() => {})
    .then(
      () =>
        new Promise((resolve, reject) => {
          const tx = db.transaction("work", "readwrite");
          tx.objectStore("work").put(snapshot, "state");
          tx.oncomplete = () => {
            $("save-state").textContent = "Saved on this browser";
            resolve();
          };
          tx.onerror = () => {
            const e = new Error(
              "Browser storage is full or unavailable. Download a backup before closing this page.",
            );
            $("save-state").textContent = "Not saved — download a backup";
            message(e.message, true);
            reject(e);
          };
        }),
    );
  return saveQueue;
}
function scheduleSave() {
  clearTimeout(saveTimer);
  $("save-state").textContent = "Unsaved changes";
  saveTimer = setTimeout(() => saveNow().catch(() => {}), 250);
}
function touch(r) {
  C.invalidate(doc(), r);
  scheduleSave();
  renderChecks();
  renderRail();
  renderGrid();
}
function setBusy(value) {
  value = value || batchActive;
  busy = value;
  for (const id of [
    "upload",
    "append",
    "restore",
    "export",
    "reread",
    "detect-layout",
    "retry-saved-scan",
    "retry-unread",
    "rotate",
    "delete-invoice",
    "backup",
    "add-row",
    "remove-row",
    "save-layout",
    "load-layout",
    "upload-mode",
    "supplier-layout",
    "google-save-all",
    "check-drafts",
  ])
    $(id).disabled = value;
  $("cancel-read").hidden = !value;
  $("progress-wrap").hidden = !value;
  $("workspace").inert = value;
  $("invoice-list").inert = value;
}
function progress(label, percent) {
  $("progress-text").textContent = batchLabel + label;
  $("progress").value = percent;
  journey.partial = Math.max(0, Math.min(1, (percent || 0) / 100));
  renderJourney();
}
// One bar for the whole job: reading the pages (60% of the machine's work),
// rechecking and refining the values (40%), then your own checking. The first
// half of the bar is the machine's work and the second half is yours, so it
// reaches 100% only when every row is checked.
const journey = {
  stage: "idle",
  partial: 0,
  recheckDone: 0,
  recheckTotal: 0,
  cell: 0,
  cells: 0,
  stopped: false,
  high: 0,
};
function journeyFacts() {
  const files = lastImport?.files ?? [];
  const finished = (f) => ["saved", "duplicate", "failed"].includes(f.status);
  const fraction = (f) =>
    finished(f)
      ? 1
      : f.totalPages
        ? Math.min(1, ((f.pagesDone || 0) + journey.partial) / f.totalPages)
        : 0;
  const reading = files.length
    ? files.reduce((sum, f) => sum + (f.status === "reading" ? fraction(f) : finished(f) ? 1 : 0), 0) / files.length
    : journey.stage === "idle"
      ? 1
      : 0;
  const pagesTotal = files.reduce((n, f) => n + (f.totalPages || 0), 0);
  const pagesDone = files.reduce(
    (n, f) => n + (finished(f) ? f.totalPages || 0 : Math.min(f.pagesDone || 0, f.totalPages || 0)),
    0,
  );
  const rechecking = journey.recheckTotal
    ? (journey.recheckDone + (journey.cells ? Math.max(0, journey.cell - 1) / journey.cells : 0)) / journey.recheckTotal
    : 0;
  const rows = docs.flatMap((d) => d.pages.flatMap((p) => p.rows));
  const done = rows.filter((r) => r.reviewed || r.cancelled).length;
  const auto = rows.filter((r) => r.autoChecked).length;
  const machine =
    journey.stage === "reading"
      ? 0.6 * reading
      : journey.stage === "rechecking"
        ? 0.6 + 0.4 * Math.min(1, rechecking)
        : 1;
  const review = rows.length ? done / rows.length : 0;
  let percent = Math.round(50 * machine + 50 * review);
  // While the machine is working the bar only moves forward, so a page that
  // restarts its own progress cannot make the whole bar step backwards.
  if (journey.stage === "idle") journey.high = 0;
  else percent = journey.high = Math.max(journey.high, percent);
  return {
    reading, rechecking, pagesTotal, pagesDone, rows: rows.length, done, auto,
    percent,
    interrupted: files.some((f) => ["waiting", "reading"].includes(f.status)) && journey.stage === "idle",
  };
}
function renderJourney() {
  const panel = $("journey");
  if (!panel) return;
  const f = journeyFacts();
  const running = journey.stage !== "idle";
  panel.hidden = !running && !docs.length;
  if (panel.hidden) return;
  $("journey-bar").value = f.percent;
  $("journey-percent").textContent = `${f.percent}%`;
  const state = (n) => {
    const step = running ? (journey.stage === "reading" ? 1 : 2) : 3;
    return n < step ? "done" : n === step ? "active" : "todo";
  };
  const steps = [
    [1, "Reading pages", journey.stage === "reading"
      ? `page ${Math.min(f.pagesDone + 1, f.pagesTotal || f.pagesDone + 1)}${f.pagesTotal ? ` of ${f.pagesTotal}` : ""}`
      : f.interrupted ? "interrupted: select the file again to resume"
        : `${f.pagesTotal || docs.reduce((n, d) => n + d.pages.length, 0)} pages read`],
    [2, "Rechecking and refining values", journey.stage === "rechecking"
      ? `page ${Math.min(journey.recheckDone + 1, journey.recheckTotal)} of ${journey.recheckTotal}${journey.cells ? `, cell ${journey.cell} of ${journey.cells}` : ""}`
      : journey.stage === "reading" ? "waiting"
        : journey.stopped ? "stopped before finishing" : "done"],
    [3, "Your checks", `${f.done} of ${f.rows} rows checked${f.auto ? ` (${f.auto} by rules)` : ""}`],
  ];
  $("journey-steps").replaceChildren(
    ...steps.map(([n, name, detail]) => {
      const li = node("li", undefined, `journey-${state(n)}`);
      li.append(node("strong", name), node("span", detail));
      return li;
    }),
  );
  $("journey-title").textContent = running
    ? journey.stage === "reading" ? "Reading your bills" : "Rechecking and refining"
    : f.rows && f.done === f.rows ? "All rows checked" : "Ready for your checks";
}
function renderReviewQueue() {
  const pageChecks = [],
    fieldChecks = [];
  const counts = new Map();
  for (const draft of docs) {
    const issues = reviewIssues(draft);
    const rows = draft.pages.flatMap((page) => page.rows);
    const unread = draft.pages.filter((p) => !p.rows.length).length;
    counts.set(
      draft.id,
      `${rows.length} ${rows.length === 1 ? "row" : "rows"} read · ${rows.filter((row) => row.reviewed).length} checked${unread ? ` · ${unread} unread page(s)` : ""}`,
    );
    for (const issue of issues) {
      const entry = {
        ...issue,
        draft,
        id: JSON.stringify([draft.id, issue.pageId, issue.rowId, issue.key]),
      };
      (issue.rowId ? fieldChecks : pageChecks).push(entry);
    }
  }
  for (const count of $("invoice-list").querySelectorAll(
    "[data-invoice-review]",
  ))
    count.textContent = counts.get(count.dataset.invoiceReview);
  reviewQueue = [...pageChecks, ...fieldChecks];
  const list = $("review-issues");
  list.replaceChildren(
    new Option(
      reviewQueue.length
        ? `${reviewQueue.length} open issues`
        : "No flagged issues",
      "",
    ),
  );
  for (const issue of reviewQueue) {
    const p = issue.draft.pages.find((page) => page.id === issue.pageId);
    const r = p?.rows.find((row) => row.id === issue.rowId);
    const label =
      C.fields.find(([key]) => key === issue.key)?.[1] ??
      "Page or invoice check";
    const parts = [
      issue.draft.invoice || issue.draft.seller || "Unidentified invoice",
    ];
    if (p) parts.push(`Page ${p.printedPage || p.filePage}`);
    if (r) parts.push(`Row ${r.line || "?"}, ${label}`);
    parts.push(issue.reason);
    list.add(new Option(parts.join(" · "), issue.id));
  }
  const current = reviewQueue.find((issue) => issue.id === selectedIssue?.id);
  list.value = current?.id ?? "";
  $("next-issue").disabled = !reviewQueue.length;
  $("check-drafts").disabled = busy || !docs.length;
  $("review-status").textContent =
    current?.reason ??
    (reviewQueue.length
      ? "Page and invoice checks come first. Compare doubtful cells with the scan."
      : "No flagged issues. Compare any unchecked rows with the scan before saving.");
}

function jumpToIssue(issue) {
  if (!issue || busy) return;
  selectedIssue = issue;
  currentId = issue.draft.id;
  pageIndex = Math.max(
    0,
    doc().pages.findIndex((p) => p.id === issue.pageId),
  );
  rowIndex = Math.max(
    0,
    page()?.rows.findIndex((r) => r.id === issue.rowId) ?? 0,
  );
  if (issue.pageId) $("detail-review").hidden = false;
  if (issue.key === "show-checks") $("layout-panel").open = true;
  renderDoc();
  let target = $(issue.key);
  if (issue.rowId && issue.key !== "note") {
    target =
      issue.key === "net" && row()?.netMode === "calculate"
        ? $("baseConfirmed")
        : $(`field-${issue.key}`);
  }
  target?.focus();
}

function renderIssueReadings() {
  const r = row(),
    panel = $("review-readings");
  if (!r || r.id !== selectedIssue?.rowId) {
    panel.hidden = true;
    return;
  }
  const key = selectedIssue.key;
  const label = C.fields.find(([field]) => field === key)?.[1] ?? "Notes";
  const values = [
    r[key],
    r.alternatives?.[key],
    ...(r.extraReadings?.[key] ?? []).map((reading) => reading.value),
  ];
  const distinct = [
    ...new Set(
      values.map((value) => String(value ?? "").trim()).filter(Boolean),
    ),
  ];
  panel.textContent = distinct.length
    ? `${label} readings: ${distinct.join(" / ")}`
    : `${label}: no clear reading.`;
  if (key === "net" && r.netRepair)
    panel.textContent += `. Printed text "${r.netRepair.from}" was restored to ${r.netRepair.to} because the row's own figures calculate to that.`;
  panel.hidden = false;
}

async function recheckPages(jobs) {
  const controller = new AbortController();
  extraReviewController = controller;
  Object.assign(journey, {
    stage: "rechecking",
    recheckDone: 0,
    recheckTotal: jobs.length,
    cell: 0,
    cells: 0,
    stopped: false,
  });
  renderJourney();
  let recovered = 0,
    limited = 0,
    failures = 0;
  try {
    for (const [index, { draft, page: sourcePage }] of jobs.entries()) {
      if (controller.signal.aborted) break;
      batchLabel = `Rechecking page ${index + 1} of ${jobs.length}: `;
      progress("Checking for doubtful values", 0);
      try {
        prefillRowCounts(draft);
        recovered += applyNetRepairs(draft) + applyQtyRepairs(draft);
        applyDerivedNets(draft);
        const result = await reviewPageFields(draft, sourcePage, {
          read: createReviewReader(),
          signal: controller.signal,
          onCell: (cell, total) => {
            journey.cell = cell;
            journey.cells = total;
            progress(
              `Cell ${cell} of ${total}`,
              Math.round(((cell - 1) / total) * 100),
            );
          },
        });
        recovered += result.recovered;
        if (result.limited) limited++;
      } catch (error) {
        console.error(error);
        failures++;
      }
      journey.recheckDone = index + 1;
      journey.cell = journey.cells = 0;
      await saveNow();
    }
  } finally {
    journey.stopped = controller.signal.aborted;
    journey.stage = "idle";
    journey.partial = 0;
    extraReviewController = undefined;
    batchLabel = "";
    renderJourney();
  }
  return `${controller.signal.aborted ? "Recheck stopped. " : ""}${recovered} draft values recovered.${limited ? " Some pages reached the recheck time limit." : ""}${failures ? " Some extra reads failed. Initial drafts are still saved." : ""} Use Batch review to inspect the remaining issues.`;
}
function renderRail() {
  const selected = $("supplier-layout").value;
  $("supplier-layout").replaceChildren(
    new Option("Detect automatically", ""),
    ...Object.keys(templates).map((k) => new Option(k, k)),
  );
  $("supplier-layout").value = selected;
  const list = $("invoice-list");
  list.replaceChildren();
  if (!docs.length) list.append(node("p", "No invoices yet.", "small"));
  for (const d of docs) {
    const b = node(
      "button",
      undefined,
      "invoice-choice" + (d.id === currentId ? " selected" : ""),
    );
    const counts = node("small");
    counts.dataset.invoiceReview = d.id;
    b.append(
      node("strong", d.seller || "Unidentified supplier"),
      node("span", d.invoice || "Invoice details pending"),
      node("small", d.pages.length ? d.pages.map((p) => p.filePage).join(", ").replace(/^/, "Source pages ") : ""),
      counts,
    );
    b.onclick = () => {
      if (busy) return;
      currentId = d.id;
      pageIndex = 0;
      rowIndex = 0;
      renderDoc();
    };
    list.append(b);
  }
  renderReviewQueue();
  renderImportReceipt();
  renderJourney();
}
function receiptFiles() {
  if (lastImport) return lastImport.files;
  return [...new Map(docs.flatMap((d) => d.sources).map((s) => [
      s.hash, { name: s.name, hash: s.hash, status: "saved", totalPages: s.totalPages },
  ])).values()];
}
function receiptEntries(file) {
  if (!file.hash) return [];
  return docs.flatMap((draft) =>
    draft.pages.filter((p) => p.hash === file.hash).map((page) => ({ draft, page })),
  ).sort((a, b) => a.page.filePage - b.page.filePage);
}
function unreadJobs() {
  return receiptFiles().flatMap(receiptEntries).filter(({ page, draft }) =>
    page.image && !page.rows.length && !page.countConfirmed && !draft.googleSavedAt,
  );
}
function renderImportReceipt() {
  const files = receiptFiles();
  $("import-receipt").hidden = !files.length;
  if (!files.length) return;
  const list = $("import-pages");
  list.replaceChildren();
  const allEntries = new Map();
  const counted = new Set();
  let expected = 0, unknown = 0, unavailable = 0;
  for (const file of files) {
    const entries = receiptEntries(file);
    for (const entry of entries) allEntries.set(entry.page.id, entry);
    if (!counted.has(file.hash || file)) {
      counted.add(file.hash || file);
      if (file.totalPages) expected += file.totalPages;
      else unknown++;
    }
    if (file.status === "failed") unavailable++;
    const item = node("li");
    const fileStatus = { waiting: busy ? "Waiting" : "Not started", reading: busy ? "Reading" : "Read interrupted",
      failed: "Read interrupted", duplicate: "Already in drafts", saved: "Saved in this browser" };
    item.append(node("strong", `${file.name} · ${fileStatus[file.status] || "Saved in this browser"}`));
    if (file.error) item.append(node("p", file.error));
    const pages = node("ul");
    const pageNumbers = file.totalPages
      ? Array.from({ length: file.totalPages }, (_, index) => index + 1)
      : [...new Set(entries.map(({ page }) => page.filePage))];
    for (const number of pageNumbers) {
      const entry = entries.find(({ page }) => page.filePage === number);
      const row = node("li");
      if (!entry) row.textContent = `PDF page ${number} · ${file.pageErrors?.[number] || (busy && file.status === "reading" ? "Waiting to be read" : "Not yet saved")}`;
      else {
        const { draft, page } = entry;
        const rows = page.rows.length;
        const title = [draft.seller, draft.invoice].filter(Boolean).join(" ") || "Invoice unidentified";
        const status = !rows ? "No rows read" : page.error ? "Partial read" : "Rows ready to check";
        const button = node("button", `PDF page ${number} · ${title} · ${rows} rows · ${status}`, "receipt-page");
        button.disabled = busy;
        button.onclick = () => {
          currentId = draft.id;
          pageIndex = draft.pages.indexOf(page);
          rowIndex = 0;
          renderDoc();
          $("detail-review").hidden = false;
          $("detail-review").scrollIntoView({ block: "start" });
        };
        row.append(button);
        if (page.error) row.append(node("small", page.error));
      }
      pages.append(row);
    }
    if (pageNumbers.length) item.append(pages);
    list.append(item);
  }
  const entries = [...allEntries.values()];
  const drafts = [...new Set(entries.map(({ draft }) => draft))];
  const rows = entries.flatMap(({ page }) => page.rows);
  const missing = entries.filter(({ page }) => !page.rows.length).length;
  const verified = drafts.filter((d) => readyToSave(d, C)).length;
  const saved = drafts.filter((d) => d.googleSavedAt).length;
  $("import-summary").textContent = [
    `${entries.length}${unknown ? "" : ` of ${expected}`} pages in drafts`,
    `${entries.length - missing} with rows · ${missing} with no rows`,
    `${rows.length} rows · ${rows.filter((r) => r.reviewed).length} checked`,
    `${verified}/${drafts.length} invoices ready to save · ${saved} saved to Google Sheets`,
    unavailable ? `${unavailable} file(s) interrupted` : "",
  ].filter(Boolean).join("  |  ");
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const checked = rows.filter((r) => r.reviewed).length;
  const attention = missing + unavailable + (unknown ? 0 : Math.max(0, expected - entries.length));
  const status = $("import-status");
  if (busy) {
    status.dataset.state = "busy";
    status.textContent = `Reading… ${entries.length}${unknown ? "" : ` of ${expected}`} pages saved so far.`;
  } else if (attention) {
    status.dataset.state = "warn";
    status.textContent = `${plural(attention, "page")} need attention. ${entries.length - missing} of ${unknown ? entries.length : expected} pages have rows. Open the list below to see which.`;
  } else {
    status.dataset.state = "ok";
    status.textContent = `All ${plural(entries.length, "page")} received · ${plural(rows.length, "row")} read across ${plural(drafts.length, "invoice")}. ${checked === rows.length ? "Every row is checked." : `Not verified yet: ${checked} of ${rows.length} rows checked against the scan.`}`;
  }
  if (attention && !busy) $("import-receipt").querySelector("details").open = true;
  $("import-recheck-status").textContent = lastImport?.recheck || "";
  $("retry-unread").hidden = !missing || !unreadJobs().length;
  $("retry-unread").disabled = busy;
}
function renderDoc() {
  renderRail();
  $("empty").hidden = !!doc();
  $("workspace").hidden = !doc();
  if (!doc()) {
    return;
  }
  $("retry-saved-scan").hidden = !canRetryScan(doc());
  $("invoice-title").textContent = doc().invoice
    ? `Invoice ${doc().invoice}`
    : "Invoice details";
  for (const key of ["seller", "invoice", "date"])
    $(key).value = doc()[key] || "";
  for (const key of ["identityConfirmed", "complete"])
    $(key).checked = !!doc()[key];
  const select = $("page-select");
  select.replaceChildren();
  doc().pages.forEach((p, i) =>
    select.add(new Option(`Page ${p.printedPage || i + 1} · ${p.fileName}`, i)),
  );
  pageIndex = Math.min(pageIndex, Math.max(0, doc().pages.length - 1));
  select.value = pageIndex;
  renderPage();
  renderChecks();
  renderGrid();
}
const gridFields = [
  ["line", "Row"],
  ["medicine", "Medicine / strength"],
  ["pack", "Pack"],
  ["qty", "Qty"],
  ["mrp", "MRP"],
  ["net", "Net rate"],
  ["batch", "Batch"],
  ["expiry", "Expiry"],
  ["amount", "Line amount"],
  ["gst", "GST %"],
  ["discount", "Discount %"],
];
function renderGrid() {
  if (!doc()) return;
  const errors = doc()
    .pages.filter((p) => p.error)
    .map((p) => `Page ${p.printedPage || p.filePage}: ${p.error}`);
  $("layout-status").textContent = errors.join(" ");
  $("layout-status").hidden = !errors.length;
  const table = $("purchase-grid"),
    head = node("tr");
  for (const label of [
    "Page",
    ...gridFields.map((f) => f[1]),
    "Cancelled",
    "Checked",
    "Check / source",
  ])
    head.append(node("th", label));
  table.tHead.replaceChildren(head);
  const body = table.tBodies[0];
  body.replaceChildren();
  let count = 0,
    checked = 0;
  const flagged = new Set(
    reviewIssues(doc())
      .filter((issue) => issue.rowId)
      .map((issue) => `${issue.rowId}:${issue.key}`),
  );
  doc().pages.forEach((p, pi) =>
    p.rows.forEach((r, ri) => {
      count++;
      if (r.reviewed) checked++;
      const tr = node("tr");
      tr.className = r.cancelled
        ? "cancelled-row"
        : r.reviewed
          ? "checked-row"
          : "";
      tr.append(node("td", p.printedPage || pi + 1));
      for (const [key, label] of gridFields) {
        const td = node("td"),
          input = node("input");
        input.value = r[key] ?? "";
        input.setAttribute(
          "aria-label",
          `Page ${pi + 1}, row ${r.line || ri + 1}, ${label}`,
        );
        input.dataset.key = key;
        input.dataset.row = r.id;
        // Net rate can always be typed. A row waiting for a calculation shows
        // the calculated value when there is one; typing replaces it.
        if (key === "net" && r.netMode === "calculate") {
          input.value = C.netRate(r) ?? "";
          input.placeholder = "type the net rate";
        }
        const uncertain = flagged.has(`${r.id}:${key}`);
        if (uncertain) input.classList.add("uncertain-cell");
        input.onchange = () => {
          r.audit ??= [];
          r.audit.push({
            at: new Date().toISOString(),
            field: key,
            from: r[key] ?? "",
            to: input.value,
          });
          r[key] = input.value;
          applyOwnerEdit(r, key);
          const netCell = tr.querySelector('input[data-key="net"]');
          if (netCell && key !== "net") netCell.value = r.net ?? "";
          if (r.confidence) delete r.confidence[key];
          if (r.alternatives) delete r.alternatives[key];
          input.classList.remove("uncertain-cell");
          C.invalidate(doc(), r);
          scheduleSave();
          renderChecks();
          input.classList.toggle(
            "uncertain-cell",
            reviewIssues(doc()).some(
              (issue) => issue.rowId === r.id && issue.key === key,
            ),
          );
          tr.className = r.cancelled ? "cancelled-row" : "";
          const checkedBox = tr.querySelector(
            'input[aria-label^="Checked row"]',
          );
          if (checkedBox) checkedBox.checked = false;
          const checkButton = tr.querySelector("button");
          const issues = C.rowIssues(r);
          if (checkButton)
            checkButton.textContent = issues.length
              ? `${issues.length} to check`
              : "View scan";
          $("grid-summary").textContent =
            `${doc().pages.flatMap((p) => p.rows).length} rows · ${
              doc()
                .pages.flatMap((p) => p.rows)
                .filter((r) => r.reviewed).length
            } checked`;
          if (pageIndex === pi && rowIndex === ri) renderRow();
        };
        td.append(input);
        tr.append(td);
      }
      for (const key of ["cancelled", "reviewed"]) {
        const td = node("td"),
          input = node("input");
        input.type = "checkbox";
        input.checked = !!r[key];
        input.setAttribute(
          "aria-label",
          `${key === "reviewed" ? "Checked" : "Cancelled"} row ${r.line || ri + 1}`,
        );
        input.onchange = () => {
          if (key === "reviewed" && input.checked && C.rowIssues(r).length) {
            message(C.rowIssues(r).join(" "), true);
            input.checked = false;
            return;
          }
          if (key === "cancelled") {
            r.cancelled = input.checked;
            r.reviewed = false;
            if (r.cancelled && !r.note)
              r.note = "Marked cancelled / not supplied by owner";
          } else {
            r.reviewed = input.checked;
            r.reviewedAt = input.checked ? new Date().toISOString() : null;
            delete r.autoChecked;
            learnFrom(doc(), r);
          }
          r.audit ??= [];
          r.audit.push({
            at: new Date().toISOString(),
            field: key,
            from: String(!input.checked),
            to: String(input.checked),
          });
          scheduleSave();
          renderGrid();
          renderChecks();
          renderRail();
          if (pageIndex === pi && rowIndex === ri) renderRow();
        };
        td.append(input);
        tr.append(td);
      }
      const td = node("td"),
        issues = C.rowIssues(r),
        button = node(
          "button",
          issues.length ? `${issues.length} to check` : "View scan",
        );
      button.onclick = () => {
        pageIndex = pi;
        rowIndex = ri;
        $("page-select").value = pi;
        $("detail-review").hidden = false;
        renderPage();
        $("detail-review").scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      };
      td.append(button);
      td.title = issues.join(" ");
      tr.append(td);
      body.append(tr);
    }),
  );
  $("grid-summary").textContent = `${count} rows · ${checked} checked`;
}
function renderPage() {
  if (!page()) {
    $("row-form").hidden = true;
    return;
  }
  $("row-form").hidden = false;
  zoom = 1;
  updateZoom();
  if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  sourceUrl = URL.createObjectURL(page().image);
  $("scan-image").src = sourceUrl;
  $("scan-image").onload = () => renderCrop();
  $("source-caption").textContent =
    `${page().fileName} · source page ${page().filePage}. ${page().unmatched?.length ? `${page().unmatched.length} text line(s) could not be assigned; check for missing rows.` : ""}`;
  $("page-ocr-text").textContent = page().ocrText ?? "";
  for (const k of ["printedPage", "expectedRows"]) $(k).value = page()[k] || "";
  for (const k of ["continued", "countConfirmed"]) $(k).checked = !!page()[k];
  renderLayout();
  rowIndex = Math.min(rowIndex, Math.max(0, page().rows.length - 1));
  renderRow();
}
function updateZoom() {
  $("scan-stage").style.width = `${zoom * 100}%`;
  $("zoom-label").textContent = `${Math.round(zoom * 100)}%`;
}
function renderCrop() {
  const r = row(),
    p = page(),
    im = $("scan-image"),
    cv = $("row-crop");
  if (!r || !p || !im.complete || !im.naturalWidth) {
    $("row-highlight").hidden = true;
    cv.width = 1;
    return;
  }
  const y0 = r.y0 ?? p.layout.top / 100,
    y1 = r.y1 ?? p.layout.bottom / 100;
  let leftPercent = p.layout.left,
    rightPercent = p.layout.right;
  if (r.id === selectedIssue?.rowId) {
    const index = p.layout.columns.findIndex(
      (column) => column.type === selectedIssue.key,
    );
    if (index !== -1) {
      const widthPercent = rightPercent - leftPercent;
      rightPercent =
        leftPercent + (widthPercent * p.layout.columns[index].end) / 100;
      leftPercent +=
        (widthPercent * (p.layout.columns[index - 1]?.end ?? 0)) / 100;
    }
  }
  const left = (p.width * leftPercent) / 100,
    width = (p.width * (rightPercent - leftPercent)) / 100;
  cv.width = Math.round(width * 1.5);
  cv.height = Math.max(1, Math.round((y1 - y0) * p.height * 1.5));
  cv.getContext("2d").drawImage(
    im,
    left,
    y0 * p.height,
    width,
    (y1 - y0) * p.height,
    0,
    0,
    cv.width,
    cv.height,
  );
  cv.style.height = `${Math.min(100, Math.max(55, cv.height / 2))}px`;
  const hi = $("row-highlight");
  hi.hidden = false;
  hi.style.top = `${y0 * 100}%`;
  hi.style.height = `${(y1 - y0) * 100}%`;
  hi.style.left = `${leftPercent}%`;
  hi.style.width = `${rightPercent - leftPercent}%`;
  const scroll = $("scan-scroll");
  scroll.scrollTop = Math.max(0, im.clientHeight * y0 - 70);
}
function rowOptions() {
  const select = $("row-select");
  select.replaceChildren();
  page()?.rows.forEach((r, i) =>
    select.add(
      new Option(
        `${r.cancelled ? "×" : r.reviewed ? "✓" : "○"} ${r.line || "?"}  ${r.medicine || "Unread medicine"}`,
        i,
      ),
    ),
  );
  select.value = rowIndex;
  $("review-count").textContent = page()
    ? `${page().rows.filter((r) => r.reviewed).length}/${page().rows.length} checked`
    : "";
}
function renderRow() {
  rowOptions();
  const r = row();
  renderIssueReadings();
  $("row-form").hidden = !r;
  $("row-crop-wrap").hidden = !r;
  if (!r) {
    renderChecks();
    return;
  }
  const wrap = $("row-fields");
  wrap.replaceChildren();
  for (const [key, label] of C.fields) {
    const lab = node("label", label);
    lab.dataset.field = key;
    const input = node("input");
    input.id = `field-${key}`;
    input.value = r[key] ?? "";
    input.autocomplete = "off";
    if (
      ["line", "qty", "mrp", "net", "amount", "gst", "discount"].includes(key)
    )
      input.inputMode = "decimal";
    input.addEventListener("change", () => {
      r.audit.push({
        at: new Date().toISOString(),
        field: key,
        from: r[key] ?? "",
        to: input.value,
      });
      r[key] = input.value;
      applyOwnerEdit(r, key);
      // A recalculated net must show in the editor, not just in the saved row.
      if (key !== "net") {
        $("field-net").value = r.net ?? "";
        $("netMode").value = r.netMode || "printed";
      }
      touch(r);
      rowOptions();
    });
    lab.append(input);
    wrap.append(lab);
  }
  $("netMode").value = r.netMode || "printed";
  for (const key of ["baseConfirmed", "cancelled"]) $(key).checked = !!r[key];
  $("note").value = r.note || "";
  $("raw-row").textContent = r.raw || "No original OCR text.";
  $("audit").replaceChildren(
    ...(r.audit || [])
      .slice(-20)
      .map((a) =>
        node(
          "p",
          `${a.at.slice(0, 16).replace("T", " ")} ${a.field}: ${a.from} → ${a.to}`,
        ),
      ),
  );
  renderRowChecks();
  renderCrop();
}
// Names and MRPs the desk can check against: the shop inventory (read-only)
// plus rows the owner has confirmed here.
function knowledge() {
  knowledgeCache ??= {
    index: N.buildIndex([...inventory.entries, ...N.memoryEntries(memory)]),
    aliases: memory.aliases,
  };
  return knowledgeCache;
}
// Only a row the owner ticked teaches the desk. Auto-checked rows never do,
// so a wrong guess cannot reinforce itself.
function learnFrom(draft, r) {
  if (!r.reviewed || r.cancelled || r.autoChecked || !String(r.medicine ?? "").trim())
    return;
  const firstRead = r.audit?.find((a) => a.field === "medicine")?.from;
  N.learn(memory, draft.seller, firstRead || r.medicine, r.medicine, C.number(r.mrp));
  knowledgeCache = null;
}
function runAutoCheck(draft, onlyPage) {
  let ticked = 0,
    waiting = 0;
  for (const p of draft.pages) {
    if (onlyPage && p !== onlyPage) continue;
    for (const r of p.rows) {
      const verdict = autoCheck(draft, p, r, knowledge());
      if (verdict.done || r.cancelled) continue;
      if (!verdict.ok) {
        waiting++;
        continue;
      }
      r.reviewed = true;
      r.reviewedAt = new Date().toISOString();
      r.autoChecked = { at: r.reviewedAt, reasons: verdict.reasons };
      r.audit ??= [];
      r.audit.push({
        at: r.reviewedAt,
        field: "review",
        from: "unchecked",
        to: "auto-checked by rules",
      });
      ticked++;
    }
  }
  return { ticked, waiting };
}
function undoAutoChecks(draft) {
  let undone = 0;
  for (const r of draft.pages.flatMap((p) => p.rows))
    if (r.autoChecked) {
      r.reviewed = false;
      r.reviewedAt = null;
      delete r.autoChecked;
      r.audit ??= [];
      r.audit.push({
        at: new Date().toISOString(),
        field: "review",
        from: "auto-checked by rules",
        to: "unchecked by owner",
      });
      undone++;
    }
  return undone;
}
function renderAutoCheckStatus(note = "") {
  const d = doc();
  const rows = d ? d.pages.flatMap((p) => p.rows) : [];
  const auto = rows.filter((r) => r.autoChecked).length;
  $("undo-auto-check").hidden = !auto;
  $("auto-check").disabled = busy || !d;
  const parts = [];
  if (note) parts.push(note);
  const core = d
    ? d.pages.flatMap((p) =>
        p.rows.filter((r) => !r.reviewed && autoCheck(d, p, r, knowledge()).core),
      ).length
    : 0;
  if (core)
    parts.push(`${core} unchecked row${core === 1 ? " has" : "s have"} name, MRP and net rate confirmed by your stock list and the row's arithmetic; check their batch and expiry.`);
  if (auto) parts.push(`${auto} row${auto === 1 ? "" : "s"} auto-checked by rules. Look at them before saving.`);
  if (d && !inventory.available && !Object.keys(memory.names).length)
    parts.push("Stock list not available: names and MRPs cannot be matched yet, so nothing can be auto-checked. Rows you check yourself are remembered.");
  $("auto-check-status").textContent = parts.join(" ");
}
function afterAutoCheck(note) {
  scheduleSave();
  renderGrid();
  renderChecks();
  renderRail();
  renderAutoCheckStatus(note);
  if (row()) renderRow();
}
function rulesFor(r) {
  const d = doc(),
    p = page();
  if (!d || !p || !r || r.cancelled) return [];
  const facts = rowFacts(d, p, r, knowledge());
  const lines = [];
  const net = facts.net;
  if (r.autoChecked)
    lines.push({ tone: "ok", text: `Auto-checked: ${r.autoChecked.reasons.join("; ")}.` });
  if (net.status === "agree")
    lines.push({ tone: "ok", text: `Net ${net.printed.toFixed(2)} agrees with the row's quantity and amount${facts.basis === "gross" ? ", discount and GST" : ""}.` });
  else if (net.status === "disagree" && net.calculated !== null)
    lines.push({
      tone: "warn",
      text: `Net printed ${net.printed ?? r.net} but the row's figures calculate to ${net.calculated.toFixed(2)}. A quantity or amount may be misread instead.`,
      action: { label: `Use ${net.calculated.toFixed(2)}`, apply: () => setField(r, "net", net.calculated.toFixed(2)) },
    });
  else if (net.status === "plausible")
    lines.push({ tone: "info", text: `Net ${net.printed.toFixed(2)} implies ${net.impliedGst}% GST. GST is not read for this supplier, so arithmetic cannot fully confirm it.` });
  if (r.netDerived)
    lines.push({
      tone: "info",
      text: `Net ${r.net} was calculated from this row's amount and quantity${r.netDerived.basis === "gross" ? " (with discount and GST)" : ""}; this supplier prints no net rate. Check quantity and amount against the scan. Type a net rate to replace it.`,
    });
  else if (r.netEntered)
    lines.push({ tone: "info", text: "Net rate entered by you." });
  if (r.qtyRepair)
    lines.push({ tone: "info", text: `Quantity text "${r.qtyRepair.from || "blank"}" was restored to ${r.qtyRepair.to} because the printed net rate and amount imply exactly that.` });
  if (r.netRepair)
    lines.push({ tone: "info", text: `Net text "${r.netRepair.from}" was restored to ${r.netRepair.to} because the row's own figures calculate to that.` });
  const name = facts.name;
  if (name.status === "known")
    lines.push({ tone: "ok", text: "Name matches your stock list or a row you confirmed." });
  else if (name.status === "near")
    lines.push({
      tone: "warn",
      text: `Name looks like "${name.entry.name}"${name.strengthDiffers ? " (strength or digits differ; check the scan)" : ""}.`,
      action: { label: "Use this name", apply: () => setField(r, "medicine", name.entry.name) },
    });
  else if (String(r.medicine ?? "").trim())
    lines.push({ tone: "info", text: "Name is not in your stock list or confirmed rows." });
  const mrp = facts.mrp;
  if (mrp.status === "known-match")
    lines.push({ tone: "ok", text: "MRP matches the known price." });
  else if (mrp.status === "differs-from-known")
    lines.push({
      tone: "warn",
      text: `MRP read as ${r.mrp || "blank"} but the known price is ${mrp.known.join(" / ")}. A new MRP is possible; check the scan.`,
      action: mrp.suggestion ? { label: `Use ${mrp.suggestion}`, apply: () => setField(r, "mrp", String(mrp.suggestion)) } : undefined,
    });
  return lines;
}
// Typing a net rate always works. It replaces a waiting calculation or a
// calculated value, and from then on the net is the owner's own figure.
// Changing a figure that a calculated net came from recalculates it.
function applyOwnerEdit(r, key) {
  if (key === "net") {
    if (r.netMode === "calculate") {
      r.audit.push({
        at: new Date().toISOString(),
        field: "netMode",
        from: "calculate",
        to: "printed",
      });
      r.netMode = "printed";
    }
    delete r.netDerived;
    r.netEntered = true;
  } else if (r.netDerived && ["qty", "amount", "gst", "discount"].includes(key)) {
    const net = C.derivedNet(r, C.supplierBasis(doc().seller));
    if (net === null) {
      r.net = "";
      r.netMode = "calculate";
      delete r.netDerived;
    } else r.net = net.toFixed(2);
  }
}
function setField(r, key, value) {
  r.audit ??= [];
  r.audit.push({ at: new Date().toISOString(), field: key, from: r[key] ?? "", to: value });
  r[key] = value;
  applyOwnerEdit(r, key);
  if (r.confidence) delete r.confidence[key];
  if (r.alternatives) delete r.alternatives[key];
  C.invalidate(doc(), r);
  scheduleSave();
  renderGrid();
  renderChecks();
  renderRail();
  renderRow();
}
function renderRowRules() {
  const items = rulesFor(row()).map((line) => {
    const li = node("li", line.text, `rule-${line.tone}`);
    if (line.action) {
      const button = node("button", line.action.label);
      button.type = "button";
      button.onclick = line.action.apply;
      li.append(" ", button);
    }
    return li;
  });
  $("row-rules").replaceChildren(...items);
}
function renderRowChecks() {
  const r = row();
  if (!r) return;
  renderRowRules();
  const issues = C.rowIssues(r);
  $("row-issues").replaceChildren(...issues.map((t) => node("li", t)));
  $("row-status").textContent = r.autoChecked
    ? "Auto-checked by rules; confirm or edit"
    : r.reviewed
    ? "Checked by you"
    : r.cancelled
      ? "Cancellation needs confirmation"
      : "Not verified";
  $("verify-row").disabled = busy || issues.length > 0;
  $("verify-row").textContent = r.cancelled
    ? "Confirm cancellation · next"
    : "Checked against scan · next";
  $("calculation").hidden = r.netMode !== "calculate";
  $("field-net").disabled = false;
  $("field-net").placeholder = r.netMode === "calculate" ? "type the net rate" : "";
  $("calculated-net").textContent =
    `Net rate: ${C.netRate(r) === null ? "not ready" : C.netRate(r).toFixed(2)}`;
  for (const [k] of C.fields) {
    const input = $(`field-${k}`),
      lab = input?.parentElement;
    if (lab) {
      lab.classList.toggle(
        "uncertain",
        (Number.isFinite(r.confidence?.[k]) && r.confidence[k] < 80) ||
          r.alternatives?.[k] !== undefined,
      );
      input.title =
        r.alternatives?.[k] !== undefined
          ? `Readings differ. Other reading: ${r.alternatives[k]}. Check the original scan.`
          : "";
    }
  }
}
function renderChecks() {
  if (!doc()) return;
  renderRowChecks();
  renderIssueReadings();
  renderReviewQueue();
  const issues = C.invoiceIssues(doc());
  $("invoice-issues").replaceChildren(...issues.map((t) => node("li", t)));
  const rows = doc().pages.flatMap((p) => p.rows);
  const verified = issues.length
    ? 0
    : rows.filter((r) => r.reviewed && !r.cancelled && !C.rowIssues(r).length)
        .length;
  $("export-summary").textContent =
    `${verified} verified purchases · ${rows.filter((r) => r.cancelled).length} cancelled · ${rows.filter((r) => !r.cancelled).length - verified} awaiting checks. Unresolved entries export to Needs checking.`;
  renderAutoCheckStatus();
}
function renderLayout() {
  const l = page()?.layout;
  if (!l) return;
  for (const key of ["left", "right", "top", "bottom"])
    $(`layout-${key}`).value = l[key].toFixed(2);
  const wrap = $("column-map");
  wrap.replaceChildren();
  l.columns.forEach((col, i) => {
    const d = node("div", undefined, "column-row"),
      select = node("select");
    select.setAttribute("aria-label", `Column ${i + 1} field`);
    for (const [k, name] of [
      ["ignore", "Ignore (including Free)"],
      ...C.fields,
    ])
      select.add(new Option(name, k));
    select.value = col.type;
    const lab = node("label", "Ends at %"),
      input = node("input");
    input.type = "number";
    input.step = ".1";
    input.value = col.end.toFixed(2);
    lab.append(input);
    const split = node("button", "Split");
    split.type = "button";
    split.title = "Split this column into two";
    split.onclick = () => {
      const ends = [...wrap.children].map((el) => ({
        type: el.querySelector("select").value,
        end: Number(el.querySelector("input").value),
      }));
      const start = i ? ends[i - 1].end : 0;
      ends.splice(i, 0, { type: "ignore", end: (start + ends[i].end) / 2 });
      page().layout.columns = ends;
      renderLayout();
    };
    d.append(select, lab, split);
    wrap.append(d);
  });
}
function getLayout() {
  const l = { ...page().layout };
  for (const k of ["left", "right", "top", "bottom"])
    l[k] = Number($(`layout-${k}`).value);
  l.columns = [...$("column-map").children].map((el) => ({
    type: el.querySelector("select").value,
    end: Number(el.querySelector("input").value),
  }));
  validateLayout(l);
  return l;
}
async function hashFile(file) {
  const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
function canRetryScan(draft) {
  return (
    draft?.sources.length === 1 &&
    draft.sources[0].blob instanceof Blob &&
    !draft.googleSavedAt &&
    !docs.some(other=>other!==draft && other.sources.some(source=>
      source.hash===draft.sources[0].hash && source.complete)) &&
    draft.pages.length > 0 &&
    draft.pages.every((page) => page.error && !page.rows.length)
  );
}

async function upload(
  files,
  append = false,
  reviewJobs = [],
  retryDraft = null,
  receipt = null,
) {
  if ((busy && !batchActive) || !files.length) return;
  setBusy(true);
  resetStop();
  message(
    "Reading locally. You can stop and resume from the pages already saved.",
  );
  const newDraft = () => ({
    id: crypto.randomUUID(),
    seller: "",
    invoice: "",
    date: "",
    pages: [],
    sources: [],
    complete: false,
    identityConfirmed: false,
    createdAt: new Date().toISOString(),
  });
  const joinSelectedFiles =
    !retryDraft && (append || $("upload-mode").value === "pages");
  let active = append ? doc() : null;
  let duplicates = 0;
  try {
    for (const file of files) {
      const entry = receipt?.get(file);
      if (entry) entry.status = "reading";
      if (file.size > 60 * 1024 * 1024)
        throw new Error(
          "Choose a scan under 60 MB. Split a large scan into smaller PDF files.",
        );
      progress(`Opening ${file.name}`, 0);
      const hash = await hashFile(file);
      if (entry) entry.hash = hash;
      const owners = docs.filter((draft) =>
        draft.sources.some((source) => source.hash === hash),
      );
      const failedDraft =
        !append &&
        owners.find(
          (owner) =>
            canRetryScan(owner) &&
            (owner === retryDraft || !owner.sources[0].mixedPdfImport),
        );
      const previous = owners.filter((owner) => owner !== failedDraft);
      const complete = sourceFullyRetained(previous, hash);
      if (complete) {
        if (entry) {
          entry.status = "duplicate";
          entry.totalPages = owners.flatMap((d) => d.sources).find((s) => s.hash === hash && s.totalPages)?.totalPages;
        }
        duplicates++;
        continue;
      }
      const source = {
        hash,
        name: file.name,
        blob: file,
        complete: false,
        mixedPdfImport: true,
      };
      const touched = new Set(previous);
      const priorPages = previous
        .flatMap((draft) =>
          draft.pages
            .filter((p) => p.hash === hash)
            .map((p) => ({ draft, page: p })),
        )
        .sort((a, b) => a.page.filePage - b.page.filePage);
      if (!joinSelectedFiles) active = null;
      const pageErrors = {};
      for await (const item of renderFile(file, async (totalPages) => {
        source.totalPages = totalPages;
        if (entry) entry.totalPages = totalPages;
        renderImportReceipt();
        if (entry) await saveNow();
      })) {
        if (entry) entry.pagesDone = item.filePage - 1;
        journey.partial = 0;
        renderJourney();
        const existing = priorPages.find(
          (entry) => entry.page.filePage === item.filePage,
        );
        if (existing) {
          active = existing.draft;
          reviewJobs.push(existing);
          continue;
        }
        const chosen = $("supplier-layout").value;
        let result;
        try {
          if (item.error) throw new Error(item.error);
          result = await readPage(
            item.canvas,
            (status, percent) =>
              progress(`${file.name}, page ${item.filePage}: ${status}`, percent),
            templates[chosen || active?.seller]?.layout,
            false,
            item.textItems,
          );
        } catch (error) {
          if (batchStopped) throw error;
          pageErrors[item.filePage] = error.message || "Page could not be read.";
          if (entry) entry.pageErrors = pageErrors;
          renderImportReceipt();
          await saveNow();
          continue;
        }
        const conflicts =
          active &&
          ((result.meta.seller &&
            active.seller &&
            result.meta.seller !== active.seller) ||
            (result.meta.invoice &&
              active.invoice &&
              result.meta.invoice.toUpperCase() !==
                active.invoice.toUpperCase()) ||
            (result.meta.date &&
              active.date &&
              result.meta.date !== active.date));
        if (
          !active ||
          conflicts ||
          (!joinSelectedFiles && !continuesInvoice(active, result))
        ) {
          active = newDraft();
          docs.push(active);
        }
        const p = {
          ...result,
          id: crypto.randomUUID(),
          fileName: file.name,
          filePage: item.filePage,
          hash,
        };
        if (!active.sources.some((entry) => entry.hash === hash))
          active.sources.push({ ...source });
        touched.add(active);
        for (const key of ["seller", "invoice", "date"])
          if (!active[key]) active[key] = result.meta[key];
        const reversePair = active.pages.length === 1 && active.pages[0].meta?.printedPage === "2" &&
          result.meta.invoice && active.invoice.toUpperCase() === result.meta.invoice.toUpperCase() &&
          result.continued && !active.pages[0].continued;
        p.printedPage = result.meta.printedPage || (reversePair ? "1" : String(active.pages.length + 1));
        active.pages.push(p);
        if ((reversePair || active.pages.every((p) => p.meta?.printedPage && p.hash === hash)) &&
            new Set(active.pages.map((p) => p.printedPage)).size === active.pages.length) {
          active.pages.sort((a, b) => Number(a.printedPage) - Number(b.printedPage));
        }
        reviewJobs.push({ draft: active, page: p });
        active.complete = false;
        active.identityConfirmed = false;
        active.updatedAt = new Date().toISOString();
        currentId = active.id;
        pageIndex = active.pages.indexOf(p);
        rowIndex = 0;
        await saveNow();
        renderDoc();
      }
      if (entry && source.totalPages) entry.pagesDone = source.totalPages;
      const allSaved = !Object.keys(pageErrors).length;
      for (const draft of touched)
        Object.assign(draft.sources.find((entry) => entry.hash === hash), {
          complete: allSaved,
          totalPages: source.totalPages,
        });
      if (entry) entry.status = allSaved ? "saved" : "failed";
      if (
        failedDraft &&
        [...touched].some((draft) =>
          draft.pages.some((p) => p.hash === hash && p.rows.length),
        )
      )
        docs = docs.filter((draft) => draft !== failedDraft);
      else if (retryDraft && failedDraft) {
        // Keep the original empty draft when the retry has no usable rows.
        docs = docs.filter(
          (draft) => !touched.has(draft) || previous.includes(draft),
        );
        currentId = failedDraft.id;
        pageIndex = rowIndex = 0;
      }
      await saveNow();
      if (!allSaved)
        throw new Error(`${file.name} has ${Object.keys(pageErrors).length} page(s) that could not be opened or read. Reselect the file to retry those pages.`);
    }
    message(
      `Reading finished. Check the entries and row count before verifying. ${duplicates ? `${duplicates} identical file(s) skipped; already saved.` : ""}`,
    );
    return { duplicates };
  } finally {
    setBusy(false);
    renderDoc();
  }
}
function download(blob, name) {
  const a = node("a");
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function dataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
async function backup() {
  const copy = structuredClone({ version: 1, docs, templates });
  for (const d of copy.docs) {
    for (const s of d.sources) s.blob = await dataURL(s.blob);
    for (const p of d.pages) p.image = await dataURL(p.image);
  }
  download(
    new Blob([JSON.stringify(copy)], { type: "application/json" }),
    `purchase-backup-${new Date().toISOString().slice(0, 10)}.json`,
  );
  message(
    "Backup downloaded, including original scans and corrections. Keep it in a safe folder.",
  );
}
async function restore(file) {
  if (!file) return;
  if (file.size > 200 * 1024 * 1024)
    throw new Error("Backup is too large for this browser.");
  const data = JSON.parse(await file.text());
  if (data.version !== 1 || !Array.isArray(data.docs))
    throw new Error("This is not a purchase desk backup.");
  const restored = [];
  for (const d of data.docs) {
    if (!d.id || !Array.isArray(d.pages) || !Array.isArray(d.sources))
      throw new Error("Backup structure is invalid.");
    if (docs.some((existing) => existing.id === d.id)) continue;
    for (const s of d.sources) {
      if (!/^data:(application\/pdf|image\/(png|jpeg));base64,/.test(s.blob))
        throw new Error("Invalid source in backup.");
      s.blob = await (await fetch(s.blob)).blob();
    }
    for (const p of d.pages) {
      if (!/^data:image\/png;base64,/.test(p.image) || !Array.isArray(p.rows))
        throw new Error("Invalid page in backup.");
      validateLayout(p.layout, Boolean(p.error && !p.rows.length));
      p.image = await (await fetch(p.image)).blob();
      p.countConfirmed = false;
      for (const r of p.rows) {
        r.reviewed = false;
        r.audit = Array.isArray(r.audit) ? r.audit : [];
      }
    }
    d.complete = false;
    d.identityConfirmed = false;
    restored.push(d);
  }
  docs.push(...restored);
  if (restored.length) currentId = restored[0].id;
  await saveNow();
  renderDoc();
  message(
    `Restored ${restored.length} invoice(s). Existing invoices were kept. Review confirmations were reset; check before exporting verified purchases.`,
  );
}
async function exportSheet() {
  if (!docs.length) throw new Error("Upload an invoice first.");
  await saveNow();
  const XLSX = await loadScript(
      "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js",
      "XLSX",
    ),
    tables = C.exportTables(docs),
    wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(tables)) {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws["!cols"] = rows[0].map((h, i) => ({
      wch: i === 7 ? 32 : i === 20 || i === 23 ? 60 : i === 21 ? 45 : 20,
    }));
    ws["!autofilter"] = { ref: ws["!ref"] };
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  XLSX.writeFile(
    wb,
    `purchase-record-${new Date().toISOString().slice(0, 10)}.xlsx`,
  );
  message(
    `Spreadsheet downloaded: ${tables["Verified purchases"].length - 1} verified rows. Unresolved items are in Needs checking. This file is a purchase record; do not use the inventory replacement importer.`,
  );
}

for (const key of ["seller", "invoice", "date"])
  $(key).addEventListener("change", () => {
    doc()[key] = $(key).value;
    doc().identityConfirmed = false;
    $("identityConfirmed").checked = false;
    touch();
  });
for (const key of ["identityConfirmed", "complete"])
  $(key).onchange = () => {
    doc()[key] = $(key).checked;
    touch();
  };
for (const key of ["printedPage", "expectedRows"])
  $(key).onchange = () => {
    page()[key] = $(key).value;
    page().countConfirmed = false;
    $("countConfirmed").checked = false;
    touch();
  };
for (const key of ["continued", "countConfirmed"])
  $(key).onchange = () => {
    page()[key] = $(key).checked;
    touch();
    if (key === "countConfirmed" && $(key).checked && !busy) {
      const { ticked } = runAutoCheck(doc(), page());
      if (ticked)
        afterAutoCheck(`${ticked} row${ticked === 1 ? "" : "s"} on this page passed every check and ${ticked === 1 ? "was" : "were"} ticked for you.`);
    }
  };
$("auto-check").onclick = () => {
  if (busy || !doc()) return;
  const { ticked, waiting } = runAutoCheck(doc());
  afterAutoCheck(
    ticked
      ? `${ticked} row${ticked === 1 ? "" : "s"} passed every check and ${ticked === 1 ? "was" : "were"} ticked. ${waiting} still need you.`
      : `No rows passed every check. Pages need their row count confirmed first, and names and MRPs must match your stock list. ${waiting} rows need you.`,
  );
};
$("undo-auto-check").onclick = () => {
  if (busy || !doc()) return;
  const undone = undoAutoChecks(doc());
  afterAutoCheck(`${undone} auto-checked row${undone === 1 ? "" : "s"} returned to unchecked.`);
};
for (const key of ["netMode", "baseConfirmed", "cancelled", "note"])
  $(key).onchange = () => {
    const r = row();
    r.audit.push({
      at: new Date().toISOString(),
      field: key,
      from: String(r[key] ?? ""),
      to: String($(key).type === "checkbox" ? $(key).checked : $(key).value),
    });
    r[key] = $(key).type === "checkbox" ? $(key).checked : $(key).value;
    touch(r);
    rowOptions();
  };
$("upload").onchange = caught(async (e) => {
  const f = [...e.target.files];
  e.target.value = "";
  if (busy || !f.length) return;
  batchActive = true;
  batchStopped = false;
  setBusy(true);
  try {
    const receipt = new Map(f.map((file) => [file, { name: file.name, status: "waiting" }]));
    lastImport = { files: [...receipt.values()], recheck: "" };
    renderImportReceipt();
    await saveNow();
    const jobs = [];
    Object.assign(journey, { stage: "reading", partial: 0, recheckDone: 0, recheckTotal: 0, cell: 0, cells: 0, stopped: false });
    renderJourney();
    const result = await importBatch(f, {
      mode: $("upload-mode").value,
      upload: (files) => upload(files, false, jobs, null, receipt).catch((error) => {
        for (const file of files) {
          const entry = receipt.get(file);
          if (entry.status === "reading") {
            entry.status = "failed";
            entry.error = batchStopped ? "Stopped. Reselect this file to resume." : error.message;
          }
        }
        throw error;
      }),
      isStopped: () => batchStopped,
      onProgress: (i, total) => {
        batchLabel = `File group ${i} of ${total}: `;
      },
    });
    const rows = jobs.reduce((sum, job) => sum + job.page.rows.length, 0);
    const unread = jobs.filter(
      (job) => job.page.error || !job.page.rows.length,
    ).length;
    if (!batchStopped && rows) {
      lastImport.recheck = "Rechecking doubtful values on this device…";
      renderImportReceipt();
    }
    const review = batchStopped || !rows ? "" : await recheckPages(jobs);
    lastImport.recheck = review || (batchStopped ? "Reading stopped. Pages already saved are listed below." : "");
    await saveNow();
    const outcome = [
      batchStopped ? "Batch stopped." : "",
      jobs.length
        ? `${rows} item rows read across ${new Set(jobs.map((job) => job.draft.id)).size} invoices.`
        : "",
      unread ? `${unread} pages need attention.` : "",
      result.duplicates
        ? `${result.duplicates} identical file(s) skipped.`
        : "",
      result.failed.length
        ? `${result.failed.length} file group(s) had read errors. Open Import results for the affected pages.`
        : "",
      jobs.length && !rows
        ? "Select the empty draft and use Retry saved scan, or open Page checks / scan."
        : "",
      review,
      ...result.failed.map((f) => `${f.file}: ${f.message}`),
    ].filter(Boolean);
    message(outcome.join(" "), Boolean(result.failed.length || unread));
  } finally {
    batchActive = false;
    batchLabel = "";
    journey.stage = "idle";
    journey.partial = 0;
    setBusy(false);
    renderDoc();
    renderJourney();
  }
});
$("append").onchange = caught(async (e) => {
  const f = [...e.target.files];
  e.target.value = "";
  if (busy || !f.length) return;
  batchActive = true;
  batchStopped = false;
  setBusy(true);
  try {
    const jobs = [];
    await upload(f, true, jobs);
    if (!batchStopped && jobs.length) message(await recheckPages(jobs));
  } finally {
    batchActive = false;
    setBusy(false);
    renderDoc();
  }
});
$("cancel-read").onclick = () => {
  batchStopped = true;
  extraReviewController?.abort();
  stop();
  message("Stopping after the current operation. Completed pages are saved.");
};
$("check-drafts").onclick = caught(async () => {
  if (busy) return;
  resetStop();
  setBusy(true);
  try {
    const jobs = docs.flatMap((draft) =>
      draft.pages.map((page) => ({ draft, page })),
    );
    const result = await recheckPages(jobs);
    if (lastImport) {
      lastImport.recheck = result;
      await saveNow();
    }
    message(result);
  } finally {
    setBusy(false);
    renderDoc();
  }
});
$("retry-unread").onclick = caught(async () => {
  if (busy) return;
  const jobs = unreadJobs();
  if (!jobs.length) return;
  setBusy(true);
  resetStop();
  batchStopped = false;
  const recovered = [];
  try {
    for (const { draft, page } of jobs) {
      if (batchStopped) break;
      const result = await readPage(await imageCanvas(page.image),
        (label, percent) => progress(`${page.fileName}, PDF page ${page.filePage} · ${label}`, percent),
        null, true);
      if (!result.error && result.rows.length) {
        const printedPage = result.printedPage || page.printedPage;
        Object.assign(page, result, { printedPage, continued: result.continued || page.continued });
        draft.seller ||= result.meta.seller;
        draft.invoice ||= result.meta.invoice;
        draft.date ||= result.meta.date;
        draft.complete = draft.identityConfirmed = false;
        recovered.push({ draft, page });
      } else {
        page.error = result.error || "No item rows read.";
      }
      await saveNow();
      renderImportReceipt();
    }
    const review = batchStopped || !recovered.length ? "" : await recheckPages(recovered);
    message(`${recovered.length} of ${jobs.length} unread pages recovered. ${review}`.trim());
  } finally {
    setBusy(false);
    renderDoc();
  }
});
$("retry-saved-scan").onclick = caught(async () => {
  const draft = doc();
  if (busy || !canRetryScan(draft)) return;
  const source = draft.sources[0];
  batchActive = true;
  batchStopped = false;
  setBusy(true);
  try {
    const jobs = [];
    await upload(
      [new File([source.blob], source.name, { type: source.blob.type })],
      false,
      jobs,
      draft,
    );
    if (batchStopped) return;
    const count = jobs.reduce((sum, job) => sum + job.page.rows.length, 0);
    if (!count) {
      currentId = draft.id;
      pageIndex = 0;
      rowIndex = 0;
      message(
        "The saved scan still has no readable item rows. Open Page checks / scan for the affected pages.",
        true,
      );
      return;
    }
    const recheck = await recheckPages(jobs);
    message(
      `Read ${count} item rows across ${new Set(jobs.map((job) => job.draft.id)).size} invoices. ${recheck}`,
    );
  } finally {
    batchActive = false;
    setBusy(false);
    renderDoc();
  }
});
$("review-issues").onchange = (e) =>
  jumpToIssue(reviewQueue.find((issue) => issue.id === e.target.value));
$("next-issue").onclick = () => {
  const index = reviewQueue.findIndex(
    (issue) => issue.id === selectedIssue?.id,
  );
  jumpToIssue(reviewQueue[(index + 1) % reviewQueue.length]);
};
$("page-select").onchange = () => {
  pageIndex = +$("page-select").value;
  rowIndex = 0;
  renderPage();
};
$("row-select").onchange = () => {
  rowIndex = +$("row-select").value;
  renderRow();
};
$("next-unchecked").onclick = () => {
  const index = page().rows.findIndex((r, i) => i > rowIndex && !r.reviewed);
  rowIndex =
    index >= 0
      ? index
      : Math.max(
          0,
          page().rows.findIndex((r) => !r.reviewed),
        );
  renderRow();
};
$("row-form").onsubmit = caught(async (e) => {
  e.preventDefault();
  const r = row();
  if (C.rowIssues(r).length)
    throw new Error("Resolve the missing values before confirming this row.");
  r.reviewed = true;
  r.reviewedAt = new Date().toISOString();
  delete r.autoChecked;
  r.audit.push({
    at: r.reviewedAt,
    field: "review",
    from: "unchecked",
    to: r.cancelled ? "cancellation confirmed" : "checked against scan",
  });
  learnFrom(doc(), r);
  await saveNow();
  if (rowIndex < page().rows.length - 1) rowIndex++;
  renderRow();
  renderChecks();
  renderRail();
  renderGrid();
});
$("add-row").onclick = () => {
  page().rows.push(blankRow());
  rowIndex = page().rows.length - 1;
  page().countConfirmed = false;
  $("countConfirmed").checked = false;
  touch();
  renderRow();
};
$("remove-row").onclick = () => {
  if (
    !confirm(
      "Remove this false OCR row? Use Cancelled / not supplied for a real printed item.",
    )
  )
    return;
  page().removedRows ??= [];
  page().removedRows.push({ ...row(), removedAt: new Date().toISOString() });
  page().rows.splice(rowIndex, 1);
  page().countConfirmed = false;
  $("countConfirmed").checked = false;
  rowIndex = Math.max(0, rowIndex - 1);
  touch();
  renderRow();
};
$("delete-invoice").onclick = caught(async () => {
  if (
    !confirm(
      "Delete this invoice and its scans from this browser? Download a backup first if you need them.",
    )
  )
    return;
  docs = docs.filter((d) => d.id !== currentId);
  currentId = docs[0]?.id || "";
  pageIndex = rowIndex = 0;
  await saveNow();
  renderDoc();
});
$("reread").onclick = caught(async () => {
  if (
    page().rows.length &&
    !confirm(
      "Read this page again? This replaces extracted rows and clears their review.",
    )
  )
    return;
  const l = getLayout();
  setBusy(true);
  resetStop();
  try {
    page().previousReadings ??= [];
    page().previousReadings.push({
      at: new Date().toISOString(),
      rows: page().rows,
      layout: page().layout,
    });
    const c = await imageCanvas(page().image);
    Object.assign(page(), await readColumns(c, l, progress), {
      countConfirmed: false,
      expectedRows: "",
      error: "",
    });
    doc().complete = false;
    await saveNow();
    rowIndex = 0;
    renderDoc();
  } finally {
    setBusy(false);
  }
});
$("detect-layout").onclick = caught(async () => {
  const target = page(),
    invoice = doc();
  if (!target || busy) return;
  if (
    target.rows.length &&
    !confirm(
      `Read page ${target.printedPage || target.filePage} again? This replaces its draft rows and resets page checks if layout detection succeeds.`,
    )
  )
    return;
  setBusy(true);
  resetStop();
  try {
    const reading = await readPage(
      await imageCanvas(target.image),
      progress,
      null,
      true,
    );
    if (reading.error)
      throw new Error(reading.error + " Existing rows were kept.");
    target.previousReadings ??= [];
    target.previousReadings.push({
      at: new Date().toISOString(),
      rows: target.rows,
      layout: target.layout,
    });
    for (const field of [
      "rows",
      "layout",
      "meta",
      "ocrText",
      "expectedRows",
      "countConfirmed",
      "error",
      "unmatched",
    ])
      target[field] = reading[field];
    if (reading.printedPage) target.printedPage = reading.printedPage;
    target.continued ||= reading.continued;
    invoice.seller ||= reading.meta.seller;
    invoice.complete = false;
    rowIndex = 0;
    await saveNow();
    renderDoc();
    message(
      `Read ${target.rows.length} item rows on page ${target.printedPage || target.filePage}. Check them against the scan.`,
    );
  } finally {
    setBusy(false);
  }
});
$("save-layout").onclick = caught(async () => {
  if (!doc().seller.trim()) throw new Error("Enter the supplier name first.");
  templates[doc().seller] = { layout: getLayout() };
  await saveNow();
  message(
    "Supplier layout saved. It can be reused on scans with the same page size and placement.",
  );
});
$("load-layout").onclick = caught(() => {
  const t = templates[doc().seller];
  if (!t) throw new Error("No saved layout for this supplier yet.");
  page().layout = structuredClone(t.layout);
  renderLayout();
  message("Layout loaded. Read this area again to apply it.");
});
$("rotate").onclick = caught(async () => {
  if (
    page().rows.length &&
    !confirm(
      "Rotate and clear these extracted rows? Read the page again after rotating.",
    )
  )
    return;
  const c = await imageCanvas(page().image),
    rot = document.createElement("canvas");
  rot.width = c.height;
  rot.height = c.width;
  const ctx = rot.getContext("2d");
  ctx.translate(rot.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(c, 0, 0);
  page().image = await blobOf(rot);
  page().width = rot.width;
  page().height = rot.height;
  page().rows = [];
  page().countConfirmed = false;
  page().error = "Page rotated. Adjust the reading area and read again.";
  doc().complete = false;
  await saveNow();
  renderPage();
  renderChecks();
});
$("zoom-in").onclick = () => {
  zoom = Math.min(4, zoom + 0.25);
  updateZoom();
};
$("zoom-out").onclick = () => {
  zoom = Math.max(1, zoom - 0.25);
  updateZoom();
};
$("download-source").onclick = () => {
  const s = doc().sources.find((s) => s.hash === page().hash);
  if (s) download(s.blob, s.name);
};
$("export").onclick = caught(exportSheet);
$("show-checks").onclick = () => {
  $("detail-review").hidden = !$("detail-review").hidden;
};
$("add-grid-row").onclick = () => {
  $("add-row").click();
  renderGrid();
};
$("open-sheet").onclick = () => window.open(SHEET_URL, "_blank", "noopener");
let googleConfig;
try {
  googleConfig = JSON.parse(
    localStorage.getItem("purchase-google-connection") || "{}",
  );
} catch {
  googleConfig = {};
}
googleConfig.key ||= Array.from(
  crypto.getRandomValues(new Uint8Array(32)),
  (n) => n.toString(16).padStart(2, "0"),
).join("");
function showGoogleSettings() {
  $("google-endpoint").value = googleConfig.endpoint || "";
  $("google-key").value = googleConfig.key;
  $("google-dialog").showModal();
}
$("google-settings").onclick = showGoogleSettings;
$("copy-google-script").onclick = caught(async () => {
  googleConfig.key = $("google-key").value.trim() || googleConfig.key;
  await navigator.clipboard.writeText(connectionScript(googleConfig.key));
  $("connection-message").textContent =
    "Connection script copied. Paste it into Google Apps Script, then deploy once using the steps above.";
});
$("google-config-save").onclick = caught(async (e) => {
  e.preventDefault();
  const endpoint = $("google-endpoint").value.trim(),
    key = $("google-key").value.trim();
  if (
    !/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(
      endpoint,
    ) ||
    key.length < 32
  ) {
    $("connection-message").textContent =
      "Paste the deployed Web app URL ending in /exec and its connection key.";
    return;
  }
  googleConfig = { endpoint, key };
  localStorage.setItem(
    "purchase-google-connection",
    JSON.stringify(googleConfig),
  );
  $("google-dialog").close();
  $("google-status").textContent =
    "Connection details saved. Save a bill to confirm Google access.";
});
$("google-save").onclick = caught(async () => {
  if (!doc()) throw new Error("Upload a bill first.");
  if (!googleConfig.endpoint) {
    $("google-status").textContent =
      "Your new Google Sheet is ready. One-time connection setup is still needed for direct saving.";
    showGoogleSettings();
    return;
  }
  const current = doc(),
    tables = C.exportTables([current]),
    button = $("google-save");
  button.disabled = true;
  $("google-status").textContent = "Saving this bill to Google Sheets…";
  try {
    await saveNow();
    await saveGoogle(googleConfig, current.id, tables);
    current.googleSavedAt = new Date().toISOString();
    await saveNow();
    $("google-status").textContent =
      `Saved to Google Sheets: ${tables["Verified purchases"].length - 1} verified purchases. Unresolved rows are in Needs checking. Saving again updates this bill.`;
  } catch (e) {
    $("google-status").textContent =
      "Save was not confirmed. Check the connection and try again.";
    throw e;
  } finally {
    button.disabled = false;
    renderImportReceipt();
  }
});
$("google-save-all").onclick = caught(async () => {
  if (busy) return;
  if (!googleConfig.endpoint) {
    showGoogleSettings();
    return;
  }
  const ready = docs.filter((d) => readyToSave(d, C)),
    skipped = docs.length - ready.length;
  if (!ready.length)
    throw new Error(
      "No fully checked bills yet. Complete page checks, correct missing values, and check each row first.",
    );
  setBusy(true);
  $("cancel-read").hidden = true;
  let saved = 0;
  try {
    await saveNow();
    for (const d of ready) {
      progress(
        `Saving checked bill ${saved + 1} of ${ready.length}`,
        (saved / ready.length) * 100,
      );
      await saveGoogle(googleConfig, d.id, C.exportTables([d]));
      d.googleSavedAt = new Date().toISOString();
      saved++;
      await saveNow();
    }
    $("google-status").textContent =
      `Saved ${saved} checked bill(s) to Google Sheets. ${skipped} unfinished bill(s) skipped.`;
  } catch (e) {
    $("google-status").textContent =
      `Google confirmed ${saved} of ${ready.length} bill(s). Stopped at the first unconfirmed save; retrying will update without duplicates.`;
    throw e;
  } finally {
    setBusy(false);
    renderImportReceipt();
  }
});
$("copy-sheet").onclick = caught(async () => {
  if (!doc()) throw new Error("Upload a bill first.");
  const rows = [
    ["Supplier", "Invoice", "Page", ...gridFields.map((f) => f[1]), "Status"],
    ...doc().pages.flatMap((p) =>
      p.rows.map((r) => [
        doc().seller,
        doc().invoice,
        p.printedPage,
        ...gridFields.map(([k]) =>
          k === "net" && r.netMode === "calculate"
            ? C.netRate(r)
            : (r[k] ?? ""),
        ),
        r.cancelled
          ? "Cancelled"
          : r.reviewed &&
              !C.rowIssues(r).length &&
              !C.invoiceIssues(doc()).length
            ? "Verified"
            : "Needs checking",
      ]),
    ),
  ];
  const text = rows
    .map((r) =>
      r
        .map((v) => {
          let s = String(v ?? "").replace(/[\t\r\n]/g, " ");
          return /^[=+@-]/.test(s) ? "'" + s : s;
        })
        .join("\t"),
    )
    .join("\n");
  await navigator.clipboard.writeText(text);
  message(
    "Table copied. Open your Google Sheet, select an empty cell and paste. Status is included; unchecked rows remain Needs checking.",
  );
});
$("backup").onclick = caught(backup);
$("restore").onchange = caught(async (e) => {
  await restore(e.target.files[0]);
  e.target.value = "";
});
window.addEventListener("beforeunload", (e) => {
  if (
    busy ||
    $("save-state").textContent === "Unsaved changes" ||
    $("save-state").textContent === "Saving…"
  ) {
    e.preventDefault();
    e.returnValue = "";
  }
});
try {
  db = await openDB();
  const state = await readSaved();
  if (state) {
    docs = state.docs || [];
    templates = state.templates || {};
    lastImport = state.lastImport || null;
    memory = state.known?.names ? state.known : N.emptyMemory();
  }
  currentId = docs[0]?.id || "";
  renderDoc();
  renderAutoCheckStatus();
  renderJourney();
  loadInventory().then((loaded) => {
    inventory = loaded;
    knowledgeCache = null;
    if (doc()) {
      renderChecks();
      renderRow();
    }
    renderAutoCheckStatus();
  });
} catch (e) {
  message(
    "Browser storage could not open. Enable site storage or use a normal browser window before uploading bills.",
    true,
  );
  $("upload").disabled = true;
}
