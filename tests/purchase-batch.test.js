const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  C = require("../purchase-core");
(async () => {
  const B = await import(
    "data:text/javascript;base64," +
      Buffer.from(
        fs.readFileSync(require.resolve("../purchase-batch.js")),
      ).toString("base64")
  );
  const files = [
      { name: "first.pdf" },
      { name: "second.pdf" },
      { name: "third.pdf" },
    ],
    calls = [];
  let result = await B.importBatch(files, {
    upload: async (group) => calls.push(group.map((f) => f.name)),
  });
  assert.deepEqual(calls, [["first.pdf"], ["second.pdf"], ["third.pdf"]]);
  assert.equal(result.processed, 3);
  console.log("PASS multiple bill files stay separate and retain input order");
  calls.length = 0;
  await B.importBatch(files, {
    mode: "pages",
    upload: async (group) => calls.push(group),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 3);
  console.log("PASS explicit one-bill mode groups all selected pages");
  result = await B.importBatch(files, {
    upload: async (group) => {
      if (group[0].name === "second.pdf") throw new Error("Unreadable file");
    },
  });
  assert.equal(result.processed, 2);
  assert.equal(result.failed[0].file, "second.pdf");
  console.log(
    "PASS a failed bill is reported without discarding the other bills",
  );
  let stopped = false;
  result = await B.importBatch(files, {
    upload: async () => (stopped = true),
    isStopped: () => stopped,
  });
  assert.equal(result.processed, 1);
  assert.equal(result.stopped, true);
  console.log("PASS stopping a batch prevents subsequent bills from starting");
  const continuation = {
    seller: "Supplier A",
    invoice: "INV10",
    date: "2026-11-21",
    pages: [{ printedPage: "1", continued: true }],
  };
  const meta = { seller: "Supplier A", invoice: "INV10", date: "2026-11-21" };
  assert.equal(B.continuesInvoice(continuation, { meta }), true);
  assert.equal(
    B.continuesInvoice(continuation, { meta: { ...meta, invoice: "INV11" } }),
    false,
  );
  assert.equal(
    B.continuesInvoice(continuation, {
      meta: { ...meta, seller: "Supplier B" },
    }),
    false,
  );
  assert.equal(
    B.continuesInvoice(continuation, {
      meta: { ...meta, invoice: "", printedPage: "2" },
    }),
    true,
  );
  assert.equal(
    B.continuesInvoice(continuation, {
      meta: { ...meta, invoice: "" },
      ocrText: "ITEMS 4",
    }),
    false,
  );
  console.log(
    "PASS mixed PDFs split on supplier or invoice changes and retain identified continuation pages",
  );
  const d = {
    seller: "Supplier",
    invoice: "1",
    date: "2026-11-12",
    identityConfirmed: true,
    complete: true,
    expectedAmount: "100",
    pages: [
      {
        printedPage: "1",
        expectedRows: "1",
        countConfirmed: true,
        rows: [
          {
            line: "1",
            medicine: "Example",
            pack: "10 TAB",
            qty: "1",
            batch: "AB01",
            expiry: "04/28",
            mrp: "150",
            net: "100",
            amount: "100",
            reviewed: true,
          },
        ],
      },
    ],
  };
  assert.equal(B.readyToSave(d, C), true);
  d.pages[0].rows[0].reviewed = false;
  assert.equal(B.readyToSave(d, C), false);
  d.pages[0].rows[0].reviewed = true;
  d.complete = false;
  assert.equal(B.readyToSave(d, C), false);
  console.log(
    "PASS save-all accepts only complete invoices with every row checked",
  );
  const draftOf = (pages, totalPages = 4, complete = true) => ({
    sources: [{ hash: "h", complete, totalPages }],
    pages: pages.map((filePage) => ({ hash: "h", filePage })),
  });
  // Two invoices from one 4-page PDF: pages 1-2 and 3-4.
  assert.equal(B.sourceFullyRetained([draftOf([1, 2]), draftOf([3, 4])], "h"), true);
  // One invoice deleted: the remaining draft is still marked complete, but the
  // file must be read again so pages 3-4 come back.
  assert.equal(B.sourceFullyRetained([draftOf([1, 2])], "h"), false);
  assert.equal(B.sourceFullyRetained([draftOf([1, 2]), draftOf([4])], "h"), false);
  assert.equal(B.sourceFullyRetained([draftOf([1, 2, 3, 4], 4, false)], "h"), false);
  assert.equal(B.sourceFullyRetained([], "h"), false);
  assert.equal(B.sourceFullyRetained([draftOf([1], null)], "h"), true);
  assert.equal(B.sourceFullyRetained([draftOf([1, 2])], "other"), false);
  console.log(
    "PASS a PDF is skipped as a duplicate only while all of its pages are still in drafts",
  );
})().catch((e) => {
  console.error("FAIL batch", e);
  process.exitCode = 1;
});
