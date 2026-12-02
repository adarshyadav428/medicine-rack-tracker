const assert = require("node:assert/strict");
const fs = require("node:fs");
const C = require("../purchase-core");
globalThis.PurchaseCore = C;

function fixture(changes = {}) {
  const row = {
    id: "r1",
    line: "1",
    medicine: "Example 10 mg",
    pack: "10 tablets",
    qty: "2",
    batch: "B018",
    expiry: "04/28",
    mrp: "150",
    net: "90",
    amount: "180",
    gst: "5",
    discount: "6",
    netMode: "printed",
    y0: 0.2,
    y1: 0.25,
    ...changes,
  };
  const page = {
    id: "p1",
    printedPage: "1",
    countConfirmed: true,
    expectedRows: "1",
    rows: [row],
    image: {},
    layout: { columns: C.fields.map(([type]) => ({ type })) },
  };
  const draft = {
    seller: "Example",
    invoice: "S1",
    date: "2026-11-21",
    complete: true,
    identityConfirmed: true,
    expectedAmount: "180",
    pages: [page],
  };
  return { draft, page, row };
}

async function main() {
  const source = fs.readFileSync(
    require.resolve("../purchase-review.js"),
    "utf8",
  );
  const { reviewPageFields, reviewIssues } = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
  );
  let { draft, page, row } = fixture({ expiry: "428" });
  const result = await reviewPageFields(draft, page, {
    read: async (_page, _row, key, variant) => {
      assert.equal(key, "expiry");
      return {
        value: variant === "contrast" ? "4/28" : "04/2028",
        confidence: 93,
      };
    },
  });
  assert.equal(result.recovered, 1);
  assert.equal(result.attempts, 2);
  assert.equal(row.expiry, "4/28");
  assert.equal(
    reviewIssues(draft).some((issue) => issue.key === "expiry"),
    false,
  );
  assert.equal(C.exportTables([draft])["Verified purchases"].length, 1);
  console.log(
    "PASS agreeing retry variants can recover an invalid expiry without verifying the row",
  );

  ({ draft, page, row } = fixture({
    batch: "B018",
    alternatives: { batch: "8018" },
  }));
  await reviewPageFields(draft, page, {
    read: async () => ({ value: "8018", confidence: 99 }),
  });
  assert.equal(row.batch, "B018");
  assert.equal(row.extraReadings.batch.length, 2);
  assert.equal(
    reviewIssues(draft).find((issue) => issue.key === "batch").rowId,
    row.id,
  );
  const repeated = await reviewPageFields(draft, page, {
    read: () => assert.fail("A third retry ran"),
  });
  assert.equal(repeated.attempts, 0);
  console.log(
    "PASS valid-looking conflicting batch characters remain visible with at most two retries",
  );

  ({ draft, page, row } = fixture({
    expiry: "",
    audit: [{ field: "expiry", at: "owner-edit" }],
  }));
  await reviewPageFields(draft, page, {
    read: () => assert.fail("Edited cell was reread"),
  });
  row.reviewed = true;
  row.qty = "";
  await reviewPageFields(draft, page, {
    read: () => assert.fail("Checked row was reread"),
  });
  console.log("PASS manual edits and checked rows are protected");

  ({ draft, page, row } = fixture({ amount: "" }));
  await reviewPageFields(draft, page, {
    read: async () => ({ value: "181.00", confidence: 95 }),
  });
  assert.equal(row.amount, "");
  console.log(
    "PASS agreeing OCR cannot add an amount that conflicts with the entered total",
  );

  ({ draft, page, row } = fixture({ expiry: "", batch: "" }));
  const signal = new AbortController();
  const cancelled = await reviewPageFields(draft, page, {
    signal: signal.signal,
    read: async () => {
      if (row.extraReadings.batch.length === 1) signal.abort();
      return { value: "B018", confidence: 95 };
    },
  });
  assert.equal(cancelled.stopped, true);
  assert.equal(row.extraReadings.batch.length, 1);
  assert.equal(row.batch, "");
  let resumeReads = 0;
  await reviewPageFields(draft, page, {
    read: async (_page, _row, key) => {
      if (key === "batch") resumeReads++;
      return { value: key === "batch" ? "B018" : "4/28", confidence: 95 };
    },
  });
  assert.equal(resumeReads, 1);
  assert.equal(row.batch, "B018");
  console.log(
    "PASS stopping keeps completed readings and resuming only runs missing attempts",
  );

  ({ draft, page } = fixture({ expiry: "" }));
  const watchdog = setTimeout(() => {}, 1000);
  try {
    const timed = await reviewPageFields(draft, page, {
      budgetMs: 5,
      read: (_page, _row, _key, _variant, abort) =>
        new Promise((resolve, reject) =>
          abort.addEventListener("abort", () => reject(abort.reason), {
            once: true,
          }),
        ),
    });
    assert.equal(timed.limited, true);
    assert.equal(timed.attempts, 0);
  } finally {
    clearTimeout(watchdog);
  }
  console.log("PASS a slow retry is cancelled at the page deadline");

  ({ draft, page } = fixture({ expiry: "" }));
  page.printedPage = "12";
  page.error = "Unconfirmed layout";
  assert.equal(reviewIssues(draft)[0].key, "printedPage");
  assert.equal(reviewIssues(draft).at(-1).key, "expiry");
  await reviewPageFields(draft, page, {
    read: () => assert.fail("Unconfirmed layout was reread"),
  });
  console.log(
    "PASS structure issues precede cell issues and uncertain layouts skip cell retries",
  );

  const { applyNetRepairs } = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
  );
  const gross = (net, seller = "VIMAL MEDICALS") => {
    const made = fixture({ net, qty: "10", amount: "400", mrp: "150", gst: "5", discount: "5" });
    made.draft.seller = seller;
    made.draft.expectedAmount = "400";
    return made;
  };
  const netFlag = (made) =>
    reviewIssues(made.draft).find((issue) => issue.key === "net");
  assert.equal(netFlag(gross("39.90")), undefined);
  // A clean-looking misread is flagged with both numbers, never overwritten.
  const misread = gross("37.90");
  assert.match(netFlag(misread).reason, /37\.9.*39\.90/);
  assert.equal(applyNetRepairs(misread.draft), 0);
  assert.equal(misread.row.net, "37.90");
  // An unknown supplier gets no arithmetic verdict.
  assert.equal(netFlag(gross("37.90", "Example")), undefined);
  // A lost decimal is restored only because the arithmetic confirms it.
  const lost = gross("3990");
  assert.equal(applyNetRepairs(lost.draft), 1);
  assert.equal(lost.row.net, "39.90");
  assert.equal(lost.row.alternatives.net, "3990");
  assert.deepEqual(lost.row.netRepair, { from: "3990", to: "39.90" });
  assert.equal(netFlag(lost), undefined);
  const unmatched = gross("2481");
  unmatched.row.mrp = "5000";
  assert.equal(applyNetRepairs(unmatched.draft), 0);
  assert.match(netFlag(unmatched).reason, /calculate to 39\.90/);
  // An owner's edit or tick is never second-guessed.
  const owned = gross("3990");
  owned.row.reviewed = true;
  assert.equal(applyNetRepairs(owned.draft), 0);
  console.log("PASS net rate is checked against the row's own arithmetic");
}
main().catch((error) => {
  console.error("FAIL local purchase recheck", error);
  process.exitCode = 1;
});
