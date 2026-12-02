/* Synthetic records only. Covers the stock-list lookup, rule chips and auto-check. */
const assert = require("node:assert/strict"),
  http = require("node:http"),
  fs = require("node:fs"),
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
  res.end(fs.readFileSync(file));
});

async function seed(page) {
  await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 1600;
    c.height = 800;
    c.getContext("2d").fillRect(0, 0, 1600, 800);
    const image = await new Promise((r) => c.toBlob(r));
    const row = (i, changes) => ({
      id: "r" + i,
      line: String(i),
      medicine: "Example medicine " + i,
      pack: "10 tablets",
      qty: "10",
      batch: "TEST-B" + i,
      expiry: "04/28",
      mrp: "150",
      net: "39.90",
      amount: "400",
      gst: "5",
      discount: "5",
      netMode: "printed",
      reviewed: false,
      cancelled: false,
      note: "",
      raw: "Synthetic OCR",
      audit: [],
      confidence: {},
      extraReadings: {},
      y0: 0.2 + i * 0.1,
      y1: 0.3 + i * 0.1,
      ...changes,
    });
    const types = ["line", "medicine", "qty", "mrp", "net", "amount", "gst", "discount", "batch", "expiry"];
    const state = {
      version: 1,
      templates: {},
      docs: [
        {
          id: "t",
          seller: "VIMAL MEDICALS",
          invoice: "TEST-1",
          date: "2026-11-12",
          complete: true,
          identityConfirmed: true,
          sources: [],
          pages: [
            {
              id: "p1",
              image,
              width: 1600,
              height: 800,
              hash: "x",
              fileName: "synthetic.png",
              filePage: 1,
              printedPage: "1",
              expectedRows: "3",
              countConfirmed: false,
              continued: false,
              rows: [
                row(1),
                row(2, { net: "37.90" }),
                row(3, { medicine: "Unstocked thing 3", netMode: "calculate", net: "" }),
              ],
              layout: {
                left: 0, right: 100, top: 10, bottom: 90,
                columns: types.map((type, i) => ({ type, end: (i + 1) * 10 })),
              },
            },
          ],
        },
      ],
    };
    await new Promise((resolve, reject) => {
      const req = indexedDB.open("adarsh-purchase-desk", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("work");
      req.onsuccess = () => {
        const tx = req.result.transaction("work", "readwrite");
        tx.objectStore("work").put(state, "state");
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      };
    });
  });
}

async function session(browser, stockStatus) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const errors = [], calls = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith("/api/")) calls.push(`${r.method()} ${pathname}`);
  });
  await page.route("**/api/medicines", (route) =>
    stockStatus === 200
      ? route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            items: [
              { medicineName: "Example medicine 1", mrp: 150, purchasePrice: null },
              { medicineName: "Example medicine 2", mrp: 150 },
            ],
          }),
        })
      : route.fulfill({ status: stockStatus, body: "{}" }),
  );
  await page.goto(`http://127.0.0.1:${server.address().port}/purchases.html`);
  await page.waitForFunction(() => document.getElementById("invoice-list"));
  await seed(page);
  await page.reload();
  await page.locator("#purchase-grid tbody tr").first().waitFor();
  return { context, page, errors, calls };
}

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}),
  });
  try {
    const { context, page, errors, calls } = await session(browser, 200);
    // One read-only stock-list request per page load (initial load and reload).
    assert.deepEqual(calls, ["GET /api/medicines", "GET /api/medicines"]);
    await page.locator("#show-checks").click();
    // Nothing is ticked until the owner confirms the page.
    assert.match(await page.locator("#review-count").textContent(), /0\/3/);
    await page.locator("#row-select").selectOption("1");
    assert.match(await page.locator("#row-rules").textContent(), /calculate to 39\.90/);
    await page.locator("#row-select").selectOption("0");
    assert.match(await page.locator("#row-rules").textContent(), /agrees with the row's quantity/);
    await page.locator("#countConfirmed").check();
    await page.waitForFunction(() =>
      document.getElementById("auto-check-status").textContent.includes("1 row on this page passed"),
    );
    assert.match(await page.locator("#review-count").textContent(), /1\/3/);
    assert.match(await page.locator("#row-status").textContent(), /Auto-checked by rules/);
    assert.match(await page.locator("#row-rules").textContent(), /Auto-checked:.*not independently verified/);
    // A misread net is offered a correction, never applied silently.
    await page.locator("#row-select").selectOption("1");
    assert.equal(await page.locator("#expectedAmount").count(), 0, "no invoice total is asked for");
    assert.equal(await page.locator("#field-net").inputValue(), "37.90");
    await page.locator("#row-rules button", { hasText: "Use 39.90" }).click();
    assert.equal(await page.locator("#field-net").inputValue(), "39.90");
    await page.locator("#auto-check").click();
    assert.match(await page.locator("#review-count").textContent(), /2\/3/);
    // An unstocked name stays with the owner.
    await page.locator("#row-select").selectOption("2");
    assert.match(await page.locator("#row-rules").textContent(), /not in your stock list/);
    // A row waiting for a calculation can always be given a net rate by typing.
    const netCell = page.locator('#purchase-grid input[data-key="net"]').nth(2);
    assert.equal(await netCell.isEditable(), true);
    await netCell.fill("12.50");
    await netCell.press("Tab");
    assert.match(await page.locator("#row-rules").textContent(), /Net rate entered by you/);
    assert.equal(await page.locator("#field-net").isEnabled(), true);
    // One bar covers the whole job: the machine's half is done, yours is 2 of 3 rows.
    assert.equal(await page.locator("#journey").isVisible(), true);
    assert.match(await page.locator("#journey-steps").textContent(), /Your checks.*2 of 3 rows checked/);
    assert.equal(await page.locator("#journey-bar").evaluate((el) => el.value), 83);
    // Editing an auto-checked row withdraws the tick.
    await page.locator('#purchase-grid input[data-key="batch"]').first().fill("TEST-B9");
    await page.locator('#purchase-grid input[data-key="batch"]').first().press("Tab");
    assert.match(await page.locator("#grid-summary").textContent(), /1 checked/);
    await page.locator("#undo-auto-check").click();
    assert.match(await page.locator("#review-count").textContent(), /0\/3/);
    assert.deepEqual(calls, ["GET /api/medicines", "GET /api/medicines"]);
    assert.deepEqual(errors, []);
    await context.close();

    // Signed out: the desk works as before and says so.
    for (const status of [401, 404]) {
      const signedOut = await session(browser, status);
      await signedOut.page.waitForFunction(() =>
        document.getElementById("auto-check-status").textContent.includes("Stock list not available"),
      );
      await signedOut.page.locator("#show-checks").click();
      await signedOut.page.locator("#countConfirmed").check();
      assert.match(await signedOut.page.locator("#review-count").textContent(), /0\/3/);
      assert.deepEqual(signedOut.errors, []);
      assert.deepEqual(signedOut.calls, ["GET /api/medicines", "GET /api/medicines"]);
      await signedOut.context.close();
    }
    console.log("PASS stock-list lookup, rule chips, auto-check, undo and signed-out fallback");
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  server.close();
  process.exitCode = 1;
});
