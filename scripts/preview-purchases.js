// Local-only preview. Does not serve repository secrets or connect to shop APIs.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const allowed = new Set([
  "purchases.html",
  "purchase-core.js",
  "purchase-ocr.js",
  "purchase-import.js",
  "purchase-import.css",
  "purchase-google.js",
  "purchase-batch.js",
  "purchase-review.js",
]);
const port = Number(process.env.PURCHASE_PREVIEW_PORT || 4321);
http
  .createServer((req, res) => {
    const name =
      new URL(req.url, "http://localhost").pathname.slice(1) ||
      "purchases.html";
    if (!allowed.has(name)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end(
        "This preview serves Purchase bills only. Open the full app for inventory and billing.",
      );
      return;
    }
    res.writeHead(200, {
      "Content-Type": name.endsWith(".js")
        ? "application/javascript"
        : name.endsWith(".css")
          ? "text/css"
          : "text/html",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(path.join(__dirname, "..", name)).pipe(res);
  })
  .listen(port, "127.0.0.1", () =>
    console.log(`Purchase desk: http://127.0.0.1:${port}/purchases.html`),
  );
