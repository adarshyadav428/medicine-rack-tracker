/*
 * Local scorecard for the Purchase bills reader. Uses real supplier scans, so
 * neither the PDFs nor the hand-checked truth files are in the repository.
 *
 *   node scripts/score-purchases.cjs run   <file.pdf> [out.json]   read a PDF in a real browser, dump every row
 *   node scripts/score-purchases.cjs score <dump.json> [truthDir]   compare a dump with private/truth/page*.json
 *
 * `run` needs Playwright: set PLAYWRIGHT_MODULE (path to playwright or playwright-core)
 * and, if the default browser cannot start, PLAYWRIGHT_CHROMIUM_EXECUTABLE.
 */
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const root = path.resolve(__dirname, "..");
const C = require("../purchase-core");

async function run(pdf, out) {
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
  const mime = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css" };
  const server = http.createServer((req, res) => {
    const file = path.resolve(root, "." + new URL(req.url, "http://x").pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      return res.end();
    }
    res.setHeader("Content-Type", mime[path.extname(file)] || "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}),
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/purchases.html`);
    await page.waitForSelector("#upload", { state: "attached" });
    const started = Date.now();
    await page.setInputFiles("#upload", pdf);
    for (let i = 0; i < 180; i++) {
      await page.waitForTimeout(5000);
      const recheck = (await page.textContent("#import-recheck-status")) || "";
      const summary = (await page.textContent("#import-summary")) || "";
      if (i > 6 && /draft values recovered|recheck stopped/i.test(recheck)) {
        console.log(`finished after ${Math.round((Date.now() - started) / 1000)}s: ${summary}`);
        break;
      }
    }
    await page.waitForTimeout(1500);
    const dump = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open("adarsh-purchase-desk", 1);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const get = open.result.transaction("work").objectStore("work").get("state");
            get.onerror = () => reject(get.error);
            get.onsuccess = () => {
              const state = get.result || { docs: [] };
              resolve({
                docs: state.docs.map((d) => ({
                  id: d.id, seller: d.seller, invoice: d.invoice, date: d.date,
                  pages: d.pages.map((p) => ({
                    filePage: p.filePage, printedPage: p.printedPage, expectedRows: p.expectedRows,
                    countConfirmed: p.countConfirmed, error: p.error, profile: p.layout?.profile,
                    mappedColumns: (p.layout?.columns || []).map((c) => c.type),
                    rows: p.rows.map((r) => {
                      const { raw, ...rest } = r; // eslint-disable-line no-unused-vars
                      return rest;
                    }),
                  })),
                })),
              });
            };
          };
        }),
    );
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(dump, null, 1));
    console.log("dump written:", out);
  } finally {
    await browser.close();
    server.close();
  }
}

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
function distance(a, b) {
  const m = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return m[a.length][b.length];
}
const similarity = (a, b) => (a || b ? 1 - distance(a, b) / Math.max(a.length, b.length) : 1);

function loadTruth(dir) {
  const truth = {};
  for (const f of fs.readdirSync(dir).filter((n) => /^page\d+\.json$/.test(n)))
    truth[JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).page] = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  return truth;
}

// Pair each read row with a truth row: by printed row number when every line parses and is unique, else by position.
function pair(readRows, truthRows) {
  const lines = readRows.map((r) => C.number(r.line));
  const unique = lines.every((n) => Number.isInteger(n)) && new Set(lines).size === lines.length;
  const byLine = new Map(truthRows.map((t) => [t.ln, t]));
  const pairs = readRows.map((r, i) => ({ read: r, truth: unique && byLine.has(lines[i]) ? byLine.get(lines[i]) : truthRows[i] }));
  const used = new Set(pairs.map((p) => p.truth).filter(Boolean));
  return { pairs, missed: truthRows.filter((t) => !used.has(t)) };
}

async function loadReview() {
  globalThis.PurchaseCore = C;
  globalThis.PurchaseNames = require("../purchase-names");
  const source = fs.readFileSync(path.join(root, "purchase-review.js"), "utf8");
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

// By default the desk's own repairs (lost decimal in Net, quantity implied by
// net and amount) are applied first, as they are in the app. --raw skips them.
async function score(dumpFile, truthDir = path.join(root, "private", "truth")) {
  const dump = JSON.parse(fs.readFileSync(dumpFile, "utf8"));
  if (!process.argv.includes("--raw")) {
    const { applyNetRepairs, applyQtyRepairs } = await loadReview();
    let repaired = 0;
    for (const d of dump.docs) {
      for (const p of d.pages) p.layout = { columns: p.mappedColumns.map((type) => ({ type })) };
      repaired += applyNetRepairs(d) + applyQtyRepairs(d);
    }
    console.log(`(after the desk's own repairs: ${repaired} values restored by arithmetic; use --raw for the reader's output alone)`);
  }
  const truth = loadTruth(truthDir);
  const byPage = new Map();
  for (const d of dump.docs) for (const p of d.pages) byPage.set(p.filePage, { page: p, doc: d });
  const stats = {}, misses = [];
  const bump = (supplier, field, kind) => {
    const s = ((stats[supplier] ??= {})[field] ??= { ok: 0, wrong: 0, blank: 0 });
    s[kind]++;
  };
  let expectedRows = 0, readRows = 0, missedRows = 0;
  // How the arithmetic cross-check on Net behaves: it must never "agree" with a wrong net.
  const verdicts = {};
  const tally = (status, right) => {
    const k = `${status} / net ${right ? "right" : "WRONG"}`;
    verdicts[k] = (verdicts[k] || 0) + 1;
  };
  for (const n of Object.keys(truth).map(Number).sort((a, b) => a - b)) {
    const t = truth[n], supplier = t.meta.seller;
    expectedRows += t.rows.length;
    const got = byPage.get(n);
    if (!got) { missedRows += t.rows.length; misses.push(`page ${n}: not read at all`); continue; }
    const { pairs, missed } = pair(got.page.rows, t.rows);
    readRows += got.page.rows.length;
    missedRows += missed.length;
    for (const m of missed) misses.push(`page ${n} row ${m.ln}: missing from the read (${m.name})`);
    for (const { read, truth: tr } of pairs) {
      if (!tr) { misses.push(`page ${n}: extra row read (${read.medicine})`); continue; }
      const tag = `p${n} r${tr.ln}`;
      const amb = new Set(tr.ambiguous || []);
      const text = String(read.medicine ?? "").trim();
      if (!amb.has("name")) {
        if (!text) { bump(supplier, "name", "blank"); misses.push(`${tag} NAME blank, truth "${tr.name}"`); }
        else if (norm(text) === norm(tr.name)) bump(supplier, "name", "ok");
        else { bump(supplier, "name", "wrong"); misses.push(`${tag} NAME "${text}" vs "${tr.name}" (sim ${similarity(norm(text), norm(tr.name)).toFixed(2)})`); }
      }
      const numeric = (field, readValue, truthValue, tol) => {
        if (amb.has(field) || truthValue === null || truthValue === undefined) return;
        const raw = String(readValue ?? "").trim();
        if (!raw) { bump(supplier, field, "blank"); misses.push(`${tag} ${field.toUpperCase()} blank, truth ${truthValue}`); return; }
        const v = C.number(raw);
        if (v !== null && Math.abs(v - truthValue) <= tol) bump(supplier, field, "ok");
        else { bump(supplier, field, "wrong"); misses.push(`${tag} ${field.toUpperCase()} "${raw}" vs ${truthValue}`); }
      };
      numeric("mrp", read.mrp, tr.mrp, 0.005);
      if (tr.netPrinted) numeric("net", read.net, tr.net, 0.005);
      if (tr.netPrinted && !tr.cancelled) {
        const check = C.netCheck(read, C.supplierBasis(supplier), new Set(got.page.mappedColumns));
        const v = C.number(read.net);
        const right = v !== null && Math.abs(v - tr.net) <= 0.005;
        const repairedRight = check.status === "repair" && Math.abs(check.repaired - tr.net) <= 0.005;
        tally(check.status, check.status === "repair" ? repairedRight : right);
        if (check.status === "agree" && !right) misses.push(`${tag} !!! netCheck AGREED with a wrong net "${read.net}" (truth ${tr.net})`);
      }
      numeric("qty", read.qty, tr.qty, 0.0005);
      numeric("amount", read.amount, tr.amount, 0.005);
    }
  }
  const order = ["name", "mrp", "net", "qty", "amount"];
  const total = {};
  console.log(`\nRows: expected ${expectedRows}, read ${readRows}, missing from read ${missedRows}\n`);
  console.log("Per supplier (ok/total; wrong, blank in brackets)");
  for (const [supplier, fields] of Object.entries(stats)) {
    const cells = order.filter((f) => fields[f]).map((f) => {
      const s = fields[f], n = s.ok + s.wrong + s.blank;
      (total[f] ??= { ok: 0, wrong: 0, blank: 0 });
      for (const k of ["ok", "wrong", "blank"]) total[f][k] += s[k];
      return `${f} ${s.ok}/${n}${s.wrong || s.blank ? ` (w${s.wrong} b${s.blank})` : ""}`;
    });
    console.log(`  ${supplier.padEnd(28)} ${cells.join("   ")}`);
  }
  console.log("\nOVERALL");
  for (const f of order) {
    const s = total[f]; if (!s) continue;
    const n = s.ok + s.wrong + s.blank;
    console.log(`  ${f.padEnd(7)} ${s.ok}/${n} = ${((100 * s.ok) / n).toFixed(1)}%   wrong ${s.wrong}, blank ${s.blank}`);
  }
  console.log("\nNet cross-check verdicts (rows with a printed net, cancelled excluded)");
  for (const [k, n] of Object.entries(verdicts).sort()) console.log(`  ${k.padEnd(28)} ${n}`);
  console.log(`\nMisses (${misses.length})`);
  for (const m of misses) console.log("  " + m);
}

// If the shop already stocked every medicine on these bills under the supplier's
// spelling, how would the name rules behave on what the reader produced?
function names(dumpFile, truthDir = path.join(root, "private", "truth")) {
  const N = require("../purchase-names");
  const dump = JSON.parse(fs.readFileSync(dumpFile, "utf8"));
  const truth = loadTruth(truthDir);
  const index = N.buildIndex(Object.values(truth).flatMap((t) => t.rows.filter((r) => !r.cancelled).map((r) => ({ name: r.name, mrps: [r.mrp] }))));
  const byPage = new Map();
  for (const d of dump.docs) for (const p of d.pages) byPage.set(p.filePage, p);
  const tally = {}, notes = [];
  for (const n of Object.keys(truth).map(Number)) {
    const got = byPage.get(n);
    if (!got) continue;
    const { pairs } = pair(got.rows, truth[n].rows);
    for (const { read, truth: tr } of pairs) {
      if (!tr || tr.cancelled) continue;
      const m = N.matchName(read.medicine, index);
      const right = m.entry && N.nameKey(m.entry.name) === N.nameKey(tr.name);
      const k = `${m.status} / ${m.status === "unknown" ? "-" : right ? "right" : "WRONG"}`;
      tally[k] = (tally[k] || 0) + 1;
      if (m.status !== "known" || !right) notes.push(`p${n} r${tr.ln} ${m.status}${m.strengthDiffers ? " (strength differs)" : ""}: "${read.medicine}" -> ${m.entry ? `"${m.entry.name}" ${m.score?.toFixed(2) ?? ""}` : "none"}  [truth "${tr.name}"]`);
      const mp = N.mrpStatus(read.mrp, m.status === "known" ? m.entry.mrps : [], C.number);
      if (mp.status === "known-match" && Math.abs(C.number(read.mrp) - tr.mrp) > 0.005) notes.push(`!!! p${n} r${tr.ln} MRP known-match but wrong`);
    }
  }
  console.log("Name rules vs reader output (index = every name on these bills)");
  for (const [k, v] of Object.entries(tally).sort()) console.log(`  ${k.padEnd(20)} ${v}`);
  console.log("\nNot known-right:");
  for (const n of notes) console.log("  " + n);
}

// Best case for auto-check: the shop already stocks every medicine on these bills,
// with the right MRP, and the owner has confirmed every page's row count.
// The number that matters is how many auto-checked rows have a WRONG Name, MRP, Net, Qty or Amount.
async function autotick(dumpFile, truthDir = path.join(root, "private", "truth")) {
  globalThis.PurchaseCore = C;
  const N = require("../purchase-names");
  globalThis.PurchaseNames = N;
  const source = fs.readFileSync(path.join(root, "purchase-review.js"), "utf8");
  const { autoCheck, applyNetRepairs, applyQtyRepairs } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const dump = JSON.parse(fs.readFileSync(dumpFile, "utf8"));
  const truth = loadTruth(truthDir);
  const index = N.buildIndex(Object.values(truth).flatMap((t) => t.rows.filter((r) => !r.cancelled).map((r) => ({ name: r.name, mrps: [r.mrp] }))));
  const knowledge = { index, aliases: {} };
  let ticked = 0, total = 0, coreCount = 0;
  const bySupplier = {}, wrong = [], coreWrong = [], blockedBy = {};
  for (const d of dump.docs) {
    for (const p of d.pages) {
      p.countConfirmed = true;
      p.layout = { columns: p.mappedColumns.map((type) => ({ type })) };
      p.id ??= "p" + p.filePage;
    }
    applyNetRepairs(d);
    applyQtyRepairs(d);
    for (const p of d.pages) {
      const t = truth[p.filePage];
      if (!t) continue;
      const { pairs } = pair(p.rows, t.rows);
      for (const { read, truth: tr } of pairs) {
        if (!tr || tr.cancelled) continue;
        total++;
        const supplier = t.meta.seller;
        const v = autoCheck(d, p, read, knowledge);
        (bySupplier[supplier] ??= { ticked: 0, rows: 0, core: 0 }).rows++;
        if (v.core) {
          coreCount++;
          bySupplier[supplier].core++;
          const off = [];
          if (norm(read.medicine) !== norm(tr.name)) off.push("name");
          if (Math.abs((C.number(read.mrp) ?? -1) - tr.mrp) > 0.005) off.push("mrp");
          if (Math.abs((C.number(read.net) ?? -1) - tr.net) > 0.005) off.push("net");
          if (Math.abs((C.number(read.qty) ?? -1) - tr.qty) > 0.0005) off.push("qty");
          if (Math.abs((C.number(read.amount) ?? -1) - tr.amount) > 0.005) off.push("amount");
          if (off.length) coreWrong.push(`p${p.filePage} r${tr.ln}: ${off.join(", ")}`);
        }
        if (!v.ok) {
          for (const b of new Set(v.blockers.map((x) => x.split(/[:.]/)[0].replace(/[0-9]+/g, "#").slice(0, 60))))
            blockedBy[b] = (blockedBy[b] || 0) + 1;
          continue;
        }
        ticked++;
        bySupplier[supplier].ticked++;
        const bad = [];
        if (norm(read.medicine) !== norm(tr.name)) bad.push(`name "${read.medicine}" vs "${tr.name}"`);
        if (Math.abs((C.number(read.mrp) ?? -1) - tr.mrp) > 0.005) bad.push(`mrp ${read.mrp} vs ${tr.mrp}`);
        if (Math.abs((C.number(read.net) ?? -1) - tr.net) > 0.005) bad.push(`net ${read.net} vs ${tr.net}`);
        if (Math.abs((C.number(read.qty) ?? -1) - tr.qty) > 0.0005) bad.push(`qty ${read.qty} vs ${tr.qty}`);
        if (Math.abs((C.number(read.amount) ?? -1) - tr.amount) > 0.005) bad.push(`amount ${read.amount} vs ${tr.amount}`);
        if (bad.length) wrong.push(`p${p.filePage} r${tr.ln}: ${bad.join("; ")}`);
      }
    }
  }
  console.log(`Auto-checked ${ticked} of ${total} rows (best case: every name and MRP already known)`);
  console.log(`Name, MRP and Net all confirmed independently of the OCR (core): ${coreCount} of ${total}; of those, wrong in any of name/MRP/net/qty/amount: ${coreWrong.length}`);
  for (const w of coreWrong) console.log("  !!! core " + w);
  for (const [k, v] of Object.entries(bySupplier)) console.log(`  ${k.padEnd(28)} core ${v.core}/${v.rows}   fully auto-checked ${v.ticked}/${v.rows}`);
  console.log(`
AUTO-CHECKED ROWS WITH A WRONG VALUE: ${wrong.length}`);
  for (const w of wrong) console.log("  !!! " + w);
  console.log("\nWhat held rows back (a row can have several reasons):");
  for (const [k, v] of Object.entries(blockedBy).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(3)}  ${k}`);
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "run" && a) run(path.resolve(a), path.resolve(b || path.join(root, "private", "runs", "latest.json"))).catch((e) => { console.error(e); process.exit(1); });
else if (cmd === "autotick" && a) autotick(path.resolve(a)).catch((e) => { console.error(e); process.exit(1); });
else if (cmd === "names" && a) names(path.resolve(a));
else if (cmd === "score" && a) score(path.resolve(a), b && !b.startsWith("--") ? path.resolve(b) : undefined).catch((e) => { console.error(e); process.exit(1); });
else console.log("usage: node scripts/score-purchases.cjs run <file.pdf> [out.json]\n       node scripts/score-purchases.cjs score <dump.json> [truthDir]");
