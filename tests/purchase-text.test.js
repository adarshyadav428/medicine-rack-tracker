const assert = require("node:assert/strict");
const T = require("../purchase-text");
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

// A synthetic digital invoice: positions are in points, y measured down the page.
const page = { width: 600, height: 800 };
const cols = { sr: 30, item: 60, pack: 220, qty: 270, batch: 310, exp: 370, mrp: 420, rate: 470, gst: 520, net: 555 };
let y = 100;
const items = [];
const put = (str, x, yy = y, w = str.length * 5) => items.push({ str, x, y: yy, w, h: 8 });
put("VIMAL MEDICALS", 200, 40);
put("Inv No: V12345", 30, 60);
put("Date: 12-11-2026", 300, 60);
for (const [str, x] of [["Sr", cols.sr], ["Product Name", cols.item], ["Pack", cols.pack], ["Qty", cols.qty], ["Batch", cols.batch], ["Exp", cols.exp], ["MRP", cols.mrp], ["Rate", cols.rate], ["GST %", cols.gst], ["Net Rate", cols.net]]) put(str, x);
const body = (n, name, pack, qty, batch, exp, mrp, rate, gst, net) => {
  y += 14;
  put(String(n), cols.sr);
  put(name, cols.item);
  put(pack, cols.pack);
  put(qty, cols.qty + 8);
  put(batch, cols.batch);
  put(exp, cols.exp);
  put(mrp, cols.mrp);
  put(rate, cols.rate);
  put(gst, cols.gst);
  put(net, cols.net);
};
body(1, "LEVOSIZ-5MG TAB", "10TAB", "10", "AB1234", "04/28", "247.28", "150.00", "5", "157.50");
body(2, "GLIMESTAR M2", "15TAB", "20", "ZX99", "11-2027", "190.00", "120.00", "12", "134.40");
y += 14;
put("EXTRA STRENGTH SYRUP", cols.item);
y += 10;
put("100ML", cols.item);
body(3, "LIV 52 TAB", "100TAB", "5", "L52", "09/29", "125.00", "80.00", "5", "84.00");
y += 20;
put("Total", cols.item);
put("999", cols.qty);

test("a digital invoice's table is read straight from its text with exact columns", () => {
  const result = T.readTextTable(items, page);
  assert.ok(result, "table found");
  assert.equal(result.rows.length, 3);
  const [a, b, c] = result.rows;
  assert.equal(a.medicine, "LEVOSIZ-5MG TAB");
  assert.equal(a.qty, "10");
  assert.equal(a.mrp, "247.28");
  assert.equal(a.net, "157.50");
  assert.equal(a.gst, "5");
  assert.equal(a.batch, "AB1234");
  assert.equal(a.expiry, "04/28");
  assert.equal(b.expiry, "11/27", "expiry written MM-YYYY becomes MM/YY");
  assert.equal(c.medicine, "LIV 52 TAB");
  assert.equal(a.confidence.net, 100);
  assert.equal(a.netMode, "printed");
  assert.ok(a.y0 >= 0 && a.y1 <= 1 && a.y0 < a.y1);
  assert.equal(result.layout.profile, "text");
  assert.ok(result.layout.columns.every((col, i, all) => i === 0 || col.end > all[i - 1].end));
  assert.equal(result.layout.columns.at(-1).end, 100);
  assert.ok(!result.rows.some((r) => r.medicine.toLowerCase() === "total"), "the total line is not a row");
});

test("the plain Rate column is not taken as the net rate and the Net Rate column is", () => {
  assert.equal(T.classify("Rate"), null);
  assert.equal(T.classify("Net Rate"), "net");
  assert.equal(T.classify("Free Qty"), null);
  assert.equal(T.classify("CGST %"), "cgst");
  assert.equal(T.classify("Dis %"), "discount");
});

test("rows read from text pass the same arithmetic checks as scanned rows", () => {
  const [a] = T.readTextTable(items, page).rows;
  const check = C.netCheck({ ...a, amount: "1575.00", discount: "" }, "gross", null);
  assert.ok(check, "netCheck runs on a text row");
});

test("a page without a table, or with too little text, is left to the scan reader", () => {
  assert.equal(T.readTextTable([], page), null);
  assert.equal(T.readTextTable(items.slice(0, 5), page), null);
  const noise = Array.from({ length: 40 }, (_, i) => ({ str: "word" + i, x: 10 + (i % 8) * 60, y: 20 + Math.floor(i / 8) * 14, w: 30, h: 8 }));
  assert.equal(T.readTextTable(noise, page), null);
});

test("an invoice with no printed row numbers gets row references from position", () => {
  const without = items.filter((i) => i.x !== cols.sr && i.str !== "Sr");
  const result = T.readTextTable(without, page);
  assert.ok(result);
  assert.equal(result.layout.unprintedLine, true);
  assert.deepEqual(result.rows.map((r) => r.line), ["1", "2", "3"]);
});
