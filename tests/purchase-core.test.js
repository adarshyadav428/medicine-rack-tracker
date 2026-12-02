const assert = require("node:assert/strict");
const C = require("../purchase-core");
function test(name, fn) {
  try {
    fn();
    console.log("PASS " + name);
  } catch (e) {
    console.error("FAIL " + name, e);
    process.exitCode = 1;
  }
}
function fixture() {
  return {
    seller: "Example supplier",
    invoice: "TEST-1",
    date: "2026-11-12",
    identityConfirmed: true,
    complete: true,
    expectedAmount: "200",
    pages: [
      {
        fileName: "test.pdf",
        filePage: 1,
        printedPage: "1",
        expectedRows: "1",
        countConfirmed: true,
        continued: false,
        rows: [
          {
            line: "1",
            medicine: "Example 10 mg",
            pack: "10 tablets",
            qty: "2",
            batch: "B012O",
            expiry: "04/28",
            mrp: "150",
            net: "98.70",
            amount: "200",
            gst: "5",
            discount: "6",
            netMode: "printed",
            reviewed: true,
          },
        ],
      },
    ],
  };
}
test("never repairs an OCR decimal or a batch character", () => {
  assert.equal(C.number("77435"), 77435);
  assert.equal(C.number("7O.00"), null);
  assert.equal(C.number("67,03"), null);
  assert.equal(C.number("1,23,456.78"), 123456.78);
  assert.equal(
    C.exportTables([fixture()])["Verified purchases"][1][10],
    "B012O",
  );
});
test("expiry preserves month precision and rejects impossible month", () => {
  assert.equal(C.expiry("4/28"), "2028-04");
  assert.equal(C.expiry("14/28"), null);
  assert.equal(C.expiry("04/2028"), "2028-04");
});
test("printed net rate wins; free quantity never enters calculation", () => {
  let r = fixture().pages[0].rows[0];
  r.free = "100";
  assert.equal(C.netRate(r), 98.7);
  r.netMode = "calculate";
  r.baseConfirmed = true;
  assert.equal(C.netRate(r), 98.7);
  r.free = "5+1";
  assert.equal(C.netRate(r), 98.7);
  r.baseConfirmed = false;
  assert.equal(C.netRate(r), null);
});
test("complete checked row exports to verified; unreviewed does not", () => {
  const d = fixture();
  assert.equal(C.exportTables([d])["Verified purchases"].length, 2);
  d.pages[0].rows[0].reviewed = false;
  assert.equal(C.exportTables([d])["Verified purchases"].length, 1);
});
test("missing expiry or batch can never be marked verified", () => {
  for (const key of ["batch", "expiry"]) {
    let d = fixture();
    d.pages[0].rows[0][key] = "";
    assert.equal(C.exportTables([d])["Verified purchases"].length, 1);
    assert.equal(C.exportTables([d])["Needs checking"].length, 2);
  }
});
test("cancellation excluded from received goods but retained in printed reconciliation", () => {
  let d = fixture(),
    r = d.pages[0].rows[0];
  r.cancelled = true;
  r.note = "Not supplied";
  assert.deepEqual(C.invoiceIssues(d), []);
  let t = C.exportTables([d]);
  assert.equal(t["Verified purchases"].length, 1);
  assert.equal(t["Invoice record"][1][9], 0);
  assert.equal(t["Invoice record"][1][16], 200);
});
test("continuation and missing page/row checks block entire invoice", () => {
  for (const change of [
    (d) => (d.complete = false),
    (d) => (d.pages[0].continued = true),
    (d) => (d.pages[0].printedPage = "2"),
    (d) => (d.pages[0].rows[0].line = "2"),
    (d) => (d.pages[0].expectedRows = "2"),
    (d) => (d.pages[0].countConfirmed = false),
    (d) => (d.identityConfirmed = false),
  ]) {
    let d = fixture();
    change(d);
    assert.equal(C.exportTables([d])["Verified purchases"].length, 1);
    assert.ok(C.invoiceIssues(d).length);
  }
});
test("printed reconciliation detects wrong decimal and includes cancelled lines", () => {
  let d = fixture();
  d.pages[0].rows[0].amount = "20000";
  assert.ok(C.invoiceIssues(d).some((x) => x.includes("do not match")));
});
test("editing clears review", () => {
  let d = fixture();
  C.invalidate(d, d.pages[0].rows[0]);
  assert.equal(d.pages[0].rows[0].reviewed, false);
});
test("zero GST is valid; empty GST is not zero", () => {
  let r = fixture().pages[0].rows[0];
  Object.assign(r, {
    netMode: "calculate",
    baseConfirmed: true,
    gst: "0",
    discount: "0",
  });
  assert.equal(C.netRate(r), 100);
  r.gst = "";
  assert.equal(C.netRate(r), null);
});
test("incomplete export contains invoice-level question and all raw rows", () => {
  const d = fixture();
  d.complete = false;
  const t = C.exportTables([d]);
  assert.equal(t["Needs checking"][0].length, t["Needs checking"][1].length);
  assert.equal(t["Invoice record"].length, 2);
  assert.match(t["Needs checking"][1].at(-1), /all invoice pages/);
});
test("source metadata identifies supplier and date without guessing buyer", () => {
  const m = C.metadata(
    "VIMAL MEDICALS\nInvoice No.: A12345\nDate 12-11-2026\nPage No...2 Continued...",
  );
  assert.equal(m.seller, "VIMAL MEDICALS");
  assert.equal(m.invoice, "A12345");
  assert.equal(m.printedPage, "2");
  assert.equal(m.date, "2026-11-12");
  assert.equal(m.continued, true);
});
test("mixed PDF supplier headers preserve invoice series and carry-forward markers", () => {
  assert.equal(C.metadata("GUDDU MEDICALS\nInvoice No. U001635").invoice, "U001635");
  assert.equal(C.metadata("For HARIOM PHARMA\nSerial No: 24/25 / S015642").invoice, "S015642");
  const milan = C.metadata("MILAN DRUG HOUSE\nInvoice No. © MDH38126\nTOTAL C/F");
  assert.equal(milan.invoice, "MDH38126");
  assert.ok(milan.continued);
});
