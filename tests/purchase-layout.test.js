const assert = require("node:assert/strict");
const fs = require("node:fs");
globalThis.PurchaseCore = require("../purchase-core");

async function main() {
  const source = fs.readFileSync(require.resolve("../purchase-ocr.js"), "utf8");
  const { inferLayout } = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
  );
  const width = 932,
    height = 652;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const y of [180, 204, 459, 475, 549]) {
    pixels.fill(0, (y * width + 34) * 4, (y * width + 925) * 4);
  }
  const canvas = {
    width,
    height,
    getContext: () => ({ getImageData: () => ({ data: pixels }) }),
  };
  const headers = [
    ["Sn.", 45],
    ["Qty.", 93],
    ["Free", 146],
    ["Item", 180],
    ["MRP", 443],
    ["Batch", 520],
    ["Exp.", 573],
    ["Net", 653],
    ["Amount", 880],
  ].map(([text, x]) => ({
    text,
    bbox: { x0: x - 5, x1: x + 5, y0: 185, y1: 199 },
  }));
  const recognize = (text, words) => ({
    text,
    blocks: [{ paragraphs: [{ lines: [{ words }] }] }],
  });
  const detected = inferLayout(canvas, recognize("GUDDU MEDICALS", headers));
  assert.equal(detected.layoutIssue, "");
  assert.equal(detected.combinedPack, true);
  assert.deepEqual(
    detected.columns.map((c) => c.type),
    [
      "line",
      "qty",
      "ignore",
      "medicine",
      "mrp",
      "batch",
      "expiry",
      "ignore",
      "net",
      "ignore",
      "discount",
      "ignore",
      "ignore",
      "amount",
    ],
  );
  assert.ok(Math.abs((detected.bottom * height) / 100 - 459) < 2);
  console.log(
    "PASS Guddu keeps Qty, Free, MRP, Batch, Net and Amount in their own columns and stops above totals",
  );

  const shifted = headers.map((w) =>
    w.text === "Batch" ? { ...w, bbox: { ...w.bbox, x0: 438, x1: 455 } } : w,
  );
  assert.match(
    inferLayout(canvas, recognize("GUDDU MEDICALS", shifted)).layoutIssue,
    /Could not confirm/,
  );
  assert.match(
    inferLayout(canvas, recognize("OTHER SUPPLIER", headers.slice(0, 2)))
      .layoutIssue,
    /Could not confirm/,
  );
  console.log(
    "PASS shifted or insufficient headings do not trigger a guessed layout",
  );
}
main().catch((error) => {
  console.error("FAIL purchase layout", error);
  process.exitCode = 1;
});
