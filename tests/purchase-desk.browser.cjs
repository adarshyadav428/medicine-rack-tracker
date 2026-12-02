/* Synthetic records only. OCR on real supplier scans is a separate local trial. */
const assert = require("node:assert/strict"),
  http = require("node:http"),
  fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(__dirname, ".."),
  mime = {
    ".html": "text/html",
    ".js": "application/javascript",
    ".css": "text/css",
  };
const server = http.createServer((req, res) => {
  const file = path.resolve(
    root,
    "." + new URL(req.url, "http://localhost").pathname,
  );
  if (
    !file.startsWith(root + path.sep) ||
    !fs.existsSync(file) ||
    !fs.statSync(file).isFile()
  ) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader(
    "Content-Type",
    mime[path.extname(file)] || "application/octet-stream",
  );
  res.end(fs.readFileSync(file));
});
(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {}),
  });
  try {
    const page = await browser.newPage({
        viewport: { width: 1500, height: 1000 },
        acceptDownloads: true,
      }),
      errors = [],
      writes = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      // The only server call allowed is the read-only stock list (GET).
      const { pathname } = new URL(r.url());
      if (pathname.startsWith("/api/") && !(r.method() === "GET" && pathname === "/api/medicines"))
        writes.push(`${r.method()} ${r.url()}`);
    });
    const url = `http://127.0.0.1:${server.address().port}/purchases.html`;
    await page.goto(url);
    await page.waitForFunction(() =>
      document
        .getElementById("invoice-list")
        .textContent.includes("No invoices"),
    );
    const png = await page.evaluate(async () => {
      const c = document.createElement("canvas");
      c.width = 1600;
      c.height = 800;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, 1600, 800);
      ctx.fillStyle = "black";
      ctx.font = "25px sans-serif";
      ctx.fillText("Synthetic invoice for browser tests", 50, 100);
      const image = await new Promise((r) => c.toBlob(r));
      const bytes = new Uint8Array(await image.arrayBuffer()),
        hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
          .map((n) => n.toString(16).padStart(2, "0"))
          .join("");
      const row = (i) => ({
        id: "r" + i,
        line: String(i),
        medicine: "Example medicine " + i,
        pack: "10 tablets",
        qty: "1",
        batch: "TEST-B" + i,
        expiry: i === 2 ? "" : "04/28",
        mrp: "150",
        net: "100",
        amount: "100",
        gst: "0",
        discount: "0",
        netMode: "printed",
        reviewed: i !== 1,
        cancelled: i === 3,
        note: i === 3 ? "Not supplied" : "",
        raw: "Synthetic OCR",
        audit: [],
        confidence: {},
        extraReadings:
          i === 1 ? { batch: [{ value: "TEST-81", confidence: 91 }] } : {},
        y0: 0.2 + i * 0.1,
        y1: 0.3 + i * 0.1,
      });
      const state = {
        version: 1,
        templates: {},
        docs: [
          {
            id: "test",
            seller: "Example supplier",
            invoice: "TEST-1",
            date: "2026-11-12",
            complete: false,
            identityConfirmed: true,
            expectedAmount: "300",
            sources: [
              { hash, name: "synthetic.png", blob: image, complete: true, totalPages: 1 },
            ],
            pages: [
              {
                id: "p1",
                image,
                width: 1600,
                height: 800,
                hash,
                fileName: "synthetic.png",
                filePage: 1,
                printedPage: "1",
                expectedRows: "3",
                countConfirmed: true,
                continued: false,
                rows: [row(1), row(2), row(3)],
                layout: {
                  left: 0,
                  right: 100,
                  top: 10,
                  bottom: 90,
                  columns: [
                    { type: "line", end: 5 },
                    { type: "medicine", end: 35 },
                    { type: "qty", end: 50 },
                    { type: "mrp", end: 70 },
                    { type: "net", end: 100 },
                  ],
                },
              },
            ],
          },
        ],
      };
      await new Promise((resolve, reject) => {
        const req = indexedDB.open("adarsh-purchase-desk", 1);
        req.onsuccess = () => {
          const tx = req.result.transaction("work", "readwrite");
          tx.objectStore("work").put(state, "state");
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        };
      });
      return [...bytes];
    });
    await page.reload();
    await page.locator("#purchase-grid tbody tr").first().waitFor();
    assert.equal(await page.locator("#purchase-grid tbody tr").count(), 3);
    assert.equal(await page.locator("#detail-review").isHidden(), true);
    await page.locator("#next-issue").click();
    assert.equal(
      await page
        .locator("#complete")
        .evaluate((el) => el === document.activeElement),
      true,
    );
    const batchIssue = await page
      .locator("#review-issues option")
      .filter({ hasText: "Row 1, Batch" })
      .getAttribute("value");
    await page.locator("#review-issues").selectOption(batchIssue);
    assert.equal(
      await page
        .locator("#field-batch")
        .evaluate((el) => el === document.activeElement),
      true,
    );
    assert.match(
      await page.locator("#review-readings").textContent(),
      /TEST-B1 \/ TEST-81/,
    );
    await page.locator("#show-checks").click();
    const batchCell = page
      .locator('#purchase-grid input[data-key="batch"]')
      .first();
    await batchCell.fill("00123-TEST");
    await batchCell.press("Tab");
    assert.equal(
      await page
        .locator('#purchase-grid input[data-key="expiry"]')
        .first()
        .evaluate((el) => el === document.activeElement),
      true,
    );
    await page.locator("#google-save").click();
    assert.equal(await page.locator("#google-dialog").isVisible(), true);
    await page.locator('#google-dialog button[value="cancel"]').click();
    await page.locator("#show-checks").click();
    await page.locator("#field-batch").waitFor();
    assert.match(
      await page.locator("#export-summary").textContent(),
      /0 verified/,
    );
    await page.locator("#complete").check();
    assert.match(
      await page.locator("#export-summary").textContent(),
      /0 verified/,
    );
    // Missing expiry prevents verification even if a restored/saved reviewed bit was true.
    await page.locator("#row-select").selectOption("1");
    assert.equal(await page.locator("#verify-row").isDisabled(), true);
    await page.locator("#row-select").selectOption("0");
    await page.locator("#verify-row").click();
    await page.waitForFunction(() =>
      document
        .getElementById("export-summary")
        .textContent.startsWith("1 verified"),
    );
    assert.match(
      await page.locator("#export-summary").textContent(),
      /1 verified/,
    );
    const downloadPromise = page.waitForEvent("download");
    await page.locator("#export").click();
    const file = await downloadPromise,
      buffer = fs.readFileSync(await file.path());
    const sheets = await page.evaluate(
      (bytes) => {
        const wb = XLSX.read(new Uint8Array(bytes), { type: "array" });
        return Object.fromEntries(
          wb.SheetNames.map((name) => [
            name,
            XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1 }),
          ]),
        );
      },
      [...buffer],
    );
    assert.deepEqual(Object.keys(sheets), [
      "Verified purchases",
      "Needs checking",
      "Invoice record",
    ]);
    assert.equal(sheets["Verified purchases"].length, 2);
    assert.equal(sheets["Invoice record"].length, 4);
    assert.equal(sheets["Invoice record"][3][9], 0);
    assert.equal(sheets["Invoice record"][3][19], "Cancelled / not supplied");
    assert.ok(
      sheets["Needs checking"].some((r) => r.at(-1)?.includes("Expiry")),
    );
    // Editing a checked field invalidates review and survives reload.
    await page.locator("#row-select").selectOption("0");
    await page.locator("#field-net").fill("99");
    await page.locator("#field-net").blur();
    await page.waitForFunction(
      () =>
        document.getElementById("save-state").textContent ===
        "Saved on this browser",
    );
    await page.reload();
    assert.match(
      await page.locator("#row-status").textContent(),
      /Not verified/,
    );
    await page.locator("#upload").setInputFiles({
      name: "synthetic.png",
      mimeType: "image/png",
      buffer: Buffer.from(png),
    });
    await page.waitForFunction(() =>
      document.getElementById("message").textContent.includes("identical file"),
    );
    assert.equal(await page.locator(".invoice-choice").count(), 1);
    assert.match(await page.locator("#import-summary").textContent(), /1 of 1 pages in drafts/);
    assert.match(await page.locator("#import-summary").textContent(), /1 with rows · 0 with no rows/);
    await page.reload();
    await page.locator("#import-receipt summary").click();
    await page.getByRole("button", { name: /PDF page 1.*3 rows/ }).click();
    assert.equal(await page.locator("#detail-review").isVisible(), true);
    const bp = page.waitForEvent("download");
    await page.locator("#backup").click();
    const b = await bp;
    const backup = fs.readFileSync(await b.path());
    assert.ok(
      JSON.parse(backup).docs[0].sources[0].blob.startsWith(
        "data:image/png;base64,",
      ),
    );
    page.once("dialog", (d) => d.accept());
    await page.locator("#delete-invoice").click();
    await page.locator("#empty").waitFor();
    await page.locator("#restore").setInputFiles({
      name: "backup.json",
      mimeType: "application/json",
      buffer: backup,
    });
    await page.waitForFunction(() =>
      document.getElementById("message").textContent.includes("Restored 1"),
    );
    assert.equal(await page.locator("#complete").isChecked(), false);
    assert.match(await page.locator("#review-count").textContent(), /0\/3/);
    await page.route(
      "https://script.google.com/macros/s/test/exec",
      async (route) => {
        const data = route.request().postDataJSON();
        assert.equal(data.invoiceId, "test");
        assert.ok(data.tables["Verified purchases"].length >= 1);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, invoiceId: "test" }),
          headers: { "access-control-allow-origin": "*" },
        });
      },
    );
    await page.locator("#google-settings").click();
    await page
      .locator("#google-endpoint")
      .fill("https://script.google.com/macros/s/test/exec");
    await page.locator("#google-key").fill("a".repeat(64));
    await page.locator("#google-config-save").click();
    await page.locator("#google-save").click();
    await page.waitForFunction(() =>
      document
        .getElementById("google-status")
        .textContent.startsWith("Saved to Google Sheets:"),
    );
    await page.locator("#google-save-all").click();
    await page.waitForFunction(() =>
      document
        .getElementById("message")
        .textContent.includes("No fully checked bills"),
    );
    await page.locator("#identityConfirmed").check();
    await page.locator("#complete").check();
    if (!(await page.locator("#detail-review").isVisible()))
      await page.locator("#show-checks").click();
    await page.locator("#countConfirmed").check();
    const expiryCell = page
      .locator('#purchase-grid input[data-key="expiry"]')
      .nth(1);
    await expiryCell.fill("04/28");
    await expiryCell.press("Tab");
    for (const name of ["Checked row 1", "Checked row 2", "Checked row 3"])
      await page.getByRole("checkbox", { name, exact: true }).check();
    await page.locator("#google-save-all").click();
    await page.waitForFunction(() =>
      document
        .getElementById("google-status")
        .textContent.startsWith("Saved 1 checked bill"),
    );
    await page.screenshot({
      path: path.join(os.tmpdir(), "purchase-table-preview.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    console.log(
      "PASS browser review, export, cancellation, persistence, duplicate files, backup/restore, mobile width, no inventory writes",
    );
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  server.close();
  process.exitCode = 1;
});
