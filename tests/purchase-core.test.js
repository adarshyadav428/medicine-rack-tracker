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
test("no invoice total is asked for and a missing line amount does not block a row", () => {
  let d = fixture();
  delete d.expectedAmount;
  assert.deepEqual(C.invoiceIssues(d), []);
  d.pages[0].rows[0].amount = "";
  assert.deepEqual(C.invoiceIssues(d), []);
  assert.deepEqual(C.rowIssues(d.pages[0].rows[0]), []);
});
test("a supplier without a printed net gets one calculated from its own figures, marked as such", () => {
  assert.equal(C.derivedNet({ amount: "421.80", qty: "1" }, "net"), 421.8);
  assert.equal(C.derivedNet({ amount: "200.56", qty: "2" }, "net"), 100.28);
  assert.equal(C.derivedNet({ amount: "911.72", qty: "2", gst: "5", discount: "5" }, "gross"), 454.72);
  assert.equal(C.derivedNet({ amount: "911.72", qty: "2", gst: "", discount: "5" }, "gross"), null);
  assert.equal(C.derivedNet({ amount: "911.72", qty: "2.5" }, "net"), null);
  assert.equal(C.derivedNet({ amount: "911.72", qty: "2" }, null), null);
  assert.equal(C.derivedNet({ amount: "27493", qty: "2", mrp: "195" }, "net"), null);
  assert.equal(C.derivedNet({ amount: "274.93", qty: "2", mrp: "195" }, "net"), 137.47);
  const r = { net: "454.72", amount: "911.72", qty: "2", gst: "5", discount: "5", netDerived: { basis: "gross" } };
  assert.equal(C.netCheck(r, "gross").status, "unknown", "a calculated net cannot confirm itself");
  const d = fixture();
  Object.assign(d.pages[0].rows[0], { netDerived: { basis: "net" }, reviewed: true });
  const t = C.exportTables([d])["Verified purchases"];
  assert.match(t[1][t[0].indexOf("Net rate source")], /Calculated from amount and quantity/);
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
test("supplier basis is bound per supplier and unknown suppliers get no verdict", () => {
  assert.equal(C.supplierBasis("VIMAL MEDICALS"), "gross");
  assert.equal(C.supplierBasis("GUDDU MEDICALS"), "gross");
  assert.equal(C.supplierBasis("HARIOM PHARMA"), "net");
  assert.equal(C.supplierBasis("SHREE HARI TRADING COMPANY"), "net");
  assert.equal(C.supplierBasis("PASHU AUSHADHI KENDRA"), "net");
  assert.equal(C.supplierBasis("Example supplier"), null);
  assert.equal(C.netCheck({ net: "39.90", amount: "400", qty: "10", gst: "5", discount: "5" }, null).status, "unknown");
});
test("netCheck on a gross-basis supplier compares the printed net with amount, discount and GST", () => {
  const row = (net) => ({ net, amount: "400", qty: "10", gst: "5", discount: "5" });
  const agree = C.netCheck(row("39.90"), "gross");
  assert.equal(agree.status, "agree");
  assert.equal(agree.calculated, 39.9);
  // A clean-looking but wrong printed value is never accepted or overwritten.
  const wrong = C.netCheck(row("37.90"), "gross");
  assert.equal(wrong.status, "disagree");
  assert.equal(wrong.printed, 37.9);
  assert.equal(wrong.calculated, 39.9);
  assert.equal(C.netCheck(row("39.91"), "gross").status, "agree");
  assert.equal(C.netCheck(row("39.95"), "gross").status, "disagree");
  // Discount or GST unreadable: no verdict rather than a guess.
  assert.equal(C.netCheck({ ...row("39.90"), discount: "" }, "gross").status, "unknown");
  assert.equal(C.netCheck({ ...row("39.90"), qty: "0" }, "gross").status, "unknown");
});
test("netCheck restores a lost decimal only when the arithmetic confirms it", () => {
  const row = (net) => ({ net, amount: "400", qty: "10", gst: "5", discount: "5" });
  assert.deepEqual(
    [C.netCheck(row("3990"), "gross").status, C.netCheck(row("3990"), "gross").repaired],
    ["repair", 39.9],
  );
  assert.equal(C.netCheck(row("39 90"), "gross").repaired, 39.9);
  assert.equal(C.netCheck(row("39.9.”"), "gross").repaired, 39.9);
  // Unreadable text that does not match the arithmetic stays a disagreement.
  assert.equal(C.netCheck(row("2481"), "gross").status, "disagree");
  assert.equal(C.netCheck(row(""), "gross").status, "missing");
});
test("netCheck on a net-basis supplier uses amount divided by quantity", () => {
  const row = { net: "33", amount: "132", qty: "4", gst: "5", discount: "4.76" };
  assert.equal(C.netCheck(row, "net").status, "agree");
  assert.equal(C.netCheck({ ...row, net: "32.40" }, "net").status, "disagree");
  // Discount and GST are irrelevant here, so they may be absent.
  assert.equal(C.netCheck({ net: "33", amount: "132", qty: "4" }, "net").status, "agree");
  // A scheme baked into the amount still divides by the billed quantity.
  assert.equal(C.netCheck({ net: "100.28", amount: "200.56", qty: "2" }, "net").status, "agree");
});
test("netCheck without a GST column only accepts a net that implies a standard GST slab", () => {
  const unmapped = new Set(["net", "amount", "discount", "qty"]);
  const row = (net) => ({ net, amount: "400", qty: "10", discount: "5" });
  const ok = C.netCheck(row("39.90"), "gross", unmapped);
  assert.equal(ok.status, "plausible");
  assert.equal(ok.impliedGst, 5);
  assert.equal(C.netCheck(row("44.84"), "gross", unmapped).impliedGst, 18);
  assert.equal(C.netCheck(row("41.59"), "gross", unmapped).status, "disagree");
  assert.equal(C.netCheck(row("39.90"), "gross", new Set(["gst"])).status, "unknown");
  assert.equal(C.netCheck(row("2481"), "gross", unmapped).status, "disagree");
});
test("an auto-checked row says so in the export and loses the mark when edited", () => {
  const d = fixture();
  const r = d.pages[0].rows[0];
  r.reviewed = true;
  r.autoChecked = { at: "2026-12-02T00:00:00.000Z", reasons: ["Net matches arithmetic"] };
  const verified = C.exportTables([d])["Verified purchases"];
  assert.equal(verified.length, 2, "row must be in Verified purchases");
  const header = verified[0];
  assert.equal(verified[1][header.indexOf("Status")], "Auto-checked by rules");
  assert.match(verified[1][header.indexOf("Notes")], /Auto-checked: Net matches arithmetic/);
  C.invalidate(d, r);
  assert.equal(r.reviewed, false);
  assert.equal("autoChecked" in r, false);
});
test("impliedQuantity only fills a quantity the OCR could not read as a whole number", () => {
  const row = (qty) => ({ qty, net: "39.90", amount: "400", gst: "5", discount: "5" });
  assert.equal(C.impliedQuantity(row("2.000"), "gross"), null, "clean whole number is never overridden");
  assert.equal(C.impliedQuantity(row("2909"), "gross"), null);
  assert.equal(C.impliedQuantity(row("or;"), "gross"), 10);
  assert.equal(C.impliedQuantity(row(""), "gross"), 10);
  assert.equal(C.impliedQuantity(row("10.002"), "gross"), 10);
  assert.equal(C.impliedQuantity({ ...row("x"), net: "39.00" }, "gross"), null, "must match the arithmetic");
  assert.equal(C.impliedQuantity({ ...row("x"), gst: "" }, "gross"), null);
  assert.equal(C.impliedQuantity(row("x"), null), null);
  assert.equal(C.impliedQuantity({ qty: "?", net: "33", amount: "132" }, "net"), 4);
});
