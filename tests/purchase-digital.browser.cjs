/* Synthetic invoice only. A digital PDF (real text layer, no scan) must be read from
   its text, with no OCR, and still go through the same checks. Needs network for PDF.js. */
const assert = require("node:assert/strict"),
  http = require("node:http"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(__dirname, ".."),
  mime = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css" };
const server = http.createServer((req, res) => {
  const file = path.resolve(root, "." + new URL(req.url, "http://localhost").pathname);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    return res.end();
  }
  res.setHeader("Content-Type", mime[path.extname(file)] || "application/octet-stream");
  res.setHeader("Cache-Control", "no-store");
  res.end(fs.readFileSync(file));
});

const rows = [
  ["LEVOSIZ-5MG TAB", "10TAB", 10, "AB1234", "04/28", "247.28", "150.00", "5", "157.50"],
  ["GLIMESTAR M2 TAB", "15TAB", 20, "ZX99", "11/27", "190.00", "120.00", "12", "134.40"],
  ["LIV 52 TAB", "100TAB", 5, "L52", "09/29", "125.00", "80.00", "5", "84.00"],
];
const invoice = `<!doctype html><meta charset="utf-8"><style>
body{font:12px Arial;margin:30px}table{border-collapse:collapse;width:100%}td,th{padding:4px 6px;text-align:left}
td.n,th.n{text-align:right}</style>
<h2>VIMAL MEDICALS</h2><p>Inv No: V12345 &nbsp; Date: 12-11-2026</p>
<table><thead><tr><th>Sr</th><th>Product Name</th><th>Pack</th><th class="n">Qty</th><th>Batch</th><th>Exp</th><th class="n">MRP</th><th class="n">Rate</th><th class="n">GST %</th><th class="n">Net Rate</th><th class="n">Amount</th></tr></thead><tbody>
${rows
  .map(
    (r, i) =>
      `<tr><td>${i + 1}</td><td>${r[0]}</td><td>${r[1]}</td><td class="n">${r[2]}</td><td>${r[3]}</td><td>${r[4]}</td><td class="n">${r[5]}</td><td class="n">${r[6]}</td><td class="n">${r[7]}</td><td class="n">${r[8]}</td><td class="n">${(r[2] * Number(r[8])).toFixed(2)}</td></tr>`,
  )
  .join("")}
</tbody></table>
${"<p>Terms and conditions apply to every sale made under this invoice.</p>".repeat(6)}`;

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digital-invoice-"));
  const pdf = path.join(dir, "digital-invoice.pdf");
  try {
    const maker = await browser.newPage();
    await maker.setContent(invoice);
    await maker.pdf({ path: pdf, format: "A4" });
    const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/**", (route) => route.fulfill({ status: 401, body: "{}" }));
    await page.goto(`http://127.0.0.1:${server.address().port}/purchases.html`);
    await page.waitForSelector("#upload", { state: "attached" });
    await page.setInputFiles("#upload", pdf);
    await page.waitForFunction(() => /Reading finished|Ready for your checks|All rows checked/i.test(document.body.innerText), null, { timeout: 90000 });
    await page.waitForTimeout(1500);
    const dump = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open("adarsh-purchase-desk", 1);
          open.onsuccess = () => {
            const get = open.result.transaction("work").objectStore("work").get("state");
            get.onsuccess = () => resolve(get.result);
            get.onerror = () => reject(get.error);
          };
        }),
    );
    const doc = dump.docs[0];
    assert.equal(doc.seller, "VIMAL MEDICALS");
    assert.equal(doc.invoice, "V12345");
    const p = doc.pages[0];
    assert.equal(p.source, "text", "read from the text layer, not by OCR");
    assert.equal(p.rows.length, 3);
    p.rows.forEach((r, i) => {
      assert.equal(r.medicine, rows[i][0]);
      assert.equal(r.qty, String(rows[i][2]));
      assert.equal(r.batch, rows[i][3]);
      assert.equal(r.expiry, rows[i][4]);
      assert.equal(r.mrp, rows[i][5]);
      assert.equal(r.net, rows[i][8]);
      assert.equal(r.gst, rows[i][7]);
    });
    assert.deepEqual(errors, []);
    console.log("PASS digital invoice read from its text layer with exact values");
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
