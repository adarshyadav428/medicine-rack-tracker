// A garbled Product heading must not hide a whole page of rows (PDF page 10 of
// the 2 Dec 2026 trial read "produet"), but a band with few headings stays rejected.
const assert = require("node:assert/strict");
const fs = require("node:fs");
globalThis.PurchaseCore = require("../purchase-core");

async function main() {
  const source = fs.readFileSync(require.resolve("../purchase-ocr.js"), "utf8");
  const { headingsConfirmed } = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
  );
  const set = (...items) => new Set(items);
  assert.equal(headingsConfirmed(set("medicine", "qty", "mrp")), true);
  assert.equal(headingsConfirmed(set("medicine", "gst")), false);
  assert.equal(headingsConfirmed(set("medicine", "pack", "gst")), false);
  // Product heading misread: pack, qty, mrp, gst, amount, batch, expiry, net found.
  assert.equal(
    headingsConfirmed(set("pack", "qty", "mrp", "gst", "amount", "batch", "expiry", "net")),
    true,
  );
  assert.equal(headingsConfirmed(set("pack", "qty", "mrp", "gst")), false);
  assert.equal(headingsConfirmed(set("gst", "amount", "net", "qty")), false);
  assert.equal(headingsConfirmed(set()), false);
  console.log("PASS heading confirmation tolerates one garbled heading");
}
main().catch((e) => { console.error("FAIL", e); process.exit(1); });
