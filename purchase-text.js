/* Reads a digital invoice (a PDF with a real text layer) straight from its text,
   with no OCR. Pure: it takes positioned text items and returns rows in the same
   shape the scan reader produces. A scan that carries a hidden OCR text layer is
   NOT treated as digital by the caller, because that text can be wrong. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PurchaseText = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const MIN_ITEMS = 30;

  // What one header cell means. Order matters: "net rate" before plain "rate".
  function classify(text) {
    const t = String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9% ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!t) return null;
    if (/\b(free|scheme|sch)\b/.test(t)) return null;
    if (/^(sr|sr no|s no|sno|sl|sl no|slno|serial|no|sn)$/.test(t)) return "line";
    if (/\b(product|item|description|particulars|medicine|drug)\b/.test(t) || t === "name") return "medicine";
    if (/^(pack|packing|pk|unit|pack size)$/.test(t)) return "pack";
    if (/\b(qty|quantity)\b/.test(t)) return "qty";
    if (/\bbatch\b/.test(t)) return "batch";
    if (/^exp/.test(t)) return "expiry";
    if (/^mrp\b/.test(t)) return "mrp";
    if (/^(net rate|n rate|nrate|net)\b/.test(t)) return "net";
    if (/\bcgst\b/.test(t)) return "cgst";
    if (/\b(sgst|utgst)\b/.test(t)) return "sgst";
    if (/\b(gst|tax|igst)\b/.test(t)) return "gst";
    if (/^(dis|disc|discount)\b/.test(t)) return "discount";
    if (/^(amount|amt|value|net amount|line amount)\b/.test(t)) return "amount";
    return null;
  }

  function median(values) {
    const s = values.filter((v) => v > 0).sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 8;
  }

  // Items on the same visual line, left to right.
  function toLines(items) {
    const clean = items
      .filter((i) => String(i.str ?? "").trim() !== "")
      .map((i) => ({ str: String(i.str).trim(), x0: i.x, x1: i.x + (i.w || 0), y: i.y, h: i.h || 8 }))
      .sort((a, b) => a.y - b.y || a.x0 - b.x0);
    const lines = [];
    for (const item of clean) {
      const last = lines.at(-1);
      if (last && Math.abs(item.y - last.y) <= Math.max(2, 0.45 * Math.min(item.h, last.h))) {
        last.items.push(item);
        last.y = (last.y * (last.items.length - 1) + item.y) / last.items.length;
        last.h = Math.max(last.h, item.h);
      } else lines.push({ y: item.y, h: item.h, items: [item] });
    }
    for (const line of lines) line.items.sort((a, b) => a.x0 - b.x0);
    return lines;
  }

  // Header cells of one block of 1-2 lines: items that overlap in x are one cell
  // ("Net" above "Rate", "GST" beside "%").
  function headerCells(lines) {
    const items = lines.flatMap((l) => l.items).sort((a, b) => a.x0 - b.x0);
    const cells = [];
    const gap = median(items.map((i) => i.h)) * 0.6;
    for (const item of items) {
      const last = cells.at(-1);
      if (last && item.x0 <= last.x1 + gap) {
        last.parts.push(item);
        last.x1 = Math.max(last.x1, item.x1);
      } else cells.push({ x0: item.x0, x1: item.x1, parts: [item] });
    }
    return cells.map((c) => ({
      x0: c.x0,
      x1: c.x1,
      text: c.parts.sort((a, b) => a.y - b.y || a.x0 - b.x0).map((p) => p.str).join(" "),
    }));
  }

  function findHeader(lines) {
    const limit = Math.min(lines.length, 60);
    for (let i = 0; i < limit; i++) {
      for (const span of [1, 2]) {
        const block = lines.slice(i, i + span);
        if (block.length < span) continue;
        if (span === 2 && block[1].y - block[0].y > 2.2 * block[0].h) continue;
        const cells = headerCells(block);
        const seen = new Map();
        for (const cell of cells) {
          const type = classify(cell.text);
          if (!type) continue;
          if (type === "amount") seen.set(type, cell);
          else if (!seen.has(type)) seen.set(type, cell);
        }
        if (seen.has("medicine") && seen.has("qty") && seen.size >= 4)
          return {
            index: i + span,
            bottom: block.at(-1).y + block.at(-1).h,
            columns: seen,
            // Columns we do not store (Rate, Free, HSN) still claim their own text.
            others: cells.filter((c) => ![...seen.values()].includes(c)),
          };
      }
    }
    return null;
  }

  const STOP = /^(sub\s*total|grand\s*total|total\b|c\s*\/\s*f|carried|continued|amount in words|rupees)/i;

  function normalizeExpiry(value) {
    const s = String(value || "").trim();
    const m = s.match(/^(\d{1,2})\s*[/-]\s*(\d{2}|\d{4})$/);
    if (!m) return s;
    return `${m[1].padStart(2, "0")}/${m[2].slice(-2)}`;
  }

  // items: [{str, x, y, w, h}] with y measured down from the top of the page.
  function readTextTable(items, page) {
    if (!Array.isArray(items) || items.length < MIN_ITEMS) return null;
    const lines = toLines(items);
    const header = findHeader(lines);
    if (!header) return null;
    const entries = [
      ...[...header.columns.entries()].map(([type, c]) => ({ type, x0: c.x0, x1: c.x1 })),
      ...header.others.map((c) => ({ type: "ignore", x0: c.x0, x1: c.x1 })),
    ]
      .map((e) => ({ ...e, mid: (e.x0 + e.x1) / 2 }))
      .sort((a, b) => a.mid - b.mid);
    entries.forEach((e, i) => {
      e.lo = i === 0 ? -Infinity : (entries[i - 1].mid + e.mid) / 2;
      e.hi = i === entries.length - 1 ? Infinity : (e.mid + entries[i + 1].mid) / 2;
    });
    const columnOf = (item) => {
      let best = null,
        bestOverlap = 0;
      for (const e of entries) {
        const overlap = Math.min(item.x1, e.hi) - Math.max(item.x0, e.lo);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          best = e;
        }
      }
      return best;
    };
    const rows = [];
    const unmatched = [];
    let current = null;
    for (const line of lines.slice(header.index)) {
      const cells = {};
      for (const item of line.items) {
        const column = columnOf(item);
        if (!column) continue;
        cells[column.type] = cells[column.type] ? `${cells[column.type]} ${item.str}` : item.str;
      }
      const lineText = line.items.map((i) => i.str).join(" ");
      if (!Object.keys(cells).length) continue;
      if (STOP.test(lineText) && !(cells.qty && cells.mrp)) {
        if (current) break;
        continue;
      }
      const dataKeys = Object.keys(cells).filter((k) => k !== "medicine" && k !== "pack" && k !== "line");
      const startsRow = dataKeys.length >= 2 || (cells.line && /^\d+$/.test(cells.line) && cells.medicine);
      if (startsRow) {
        current = { cells: { ...cells }, y0: line.y - line.h, y1: line.y + line.h * 0.4, parts: [lineText] };
        rows.push(current);
      } else if (current && cells.medicine && dataKeys.length === 0) {
        // A wrapped medicine name continues the row above.
        current.cells.medicine = `${current.cells.medicine} ${cells.medicine}`;
        if (cells.pack) current.cells.pack = `${current.cells.pack ?? ""} ${cells.pack}`.trim();
        current.y1 = line.y + line.h * 0.4;
        current.parts.push(lineText);
      } else unmatched.push(lineText);
    }
    if (!rows.length) return null;

    const present = new Set(entries.map((e) => e.type));
    present.delete("ignore");
    const left = Math.min(...entries.map((e) => e.x0)) - 4;
    const right = Math.max(...entries.map((e) => e.x1)) + 4;
    const width = page.width,
      height = page.height;
    const outRows = rows.map((r) => {
      const row = {
        id: globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `t${Math.random().toString(16).slice(2)}`,
        reviewed: false,
        cancelled: false,
        netMode: present.has("net") ? "printed" : "calculate",
        combinedPack: false,
        baseConfirmed: false,
        note: "",
        raw: `Digital text: ${r.parts.join(" / ")}`,
        confidence: {},
        audit: [],
        y0: Math.max(0, (r.y0 - 1) / height),
        y1: Math.min(1, (r.y1 + 1) / height),
      };
      for (const key of ["line", "medicine", "pack", "qty", "batch", "expiry", "mrp", "net", "amount", "discount"]) {
        if (!present.has(key)) continue;
        let value = (r.cells[key] ?? "").trim();
        if (key === "expiry") value = normalizeExpiry(value);
        if (key === "line") value = value.replace(/[.)|]+$/, "");
        row[key] = value;
        row.confidence[key] = 100;
      }
      if (present.has("gst")) {
        row.gst = (r.cells.gst ?? "").replace(/%/g, "").trim();
        row.confidence.gst = 100;
      } else if (present.has("cgst") && present.has("sgst")) {
        const c = Number((r.cells.cgst ?? "").replace(/[%,]/g, "")),
          s = Number((r.cells.sgst ?? "").replace(/[%,]/g, ""));
        if (Number.isFinite(c) && Number.isFinite(s) && (r.cells.cgst || r.cells.sgst)) {
          row.gst = String(c + s);
          row.confidence.gst = 100;
        }
      }
      if (row.discount) row.discount = row.discount.replace(/%/g, "");
      return row;
    });
    const span = right - left;
    const columns = entries.map((e, i) => {
      const end = i === entries.length - 1 ? 100 : Math.round((((e.hi - left) / span) * 100) * 100) / 100;
      // The layout editor knows only the fields the desk stores; split tax columns are summed into GST.
      return { type: e.type === "cgst" || e.type === "sgst" ? "ignore" : e.type, end };
    });
    const layout = {
      left: (left / width) * 100,
      right: (right / width) * 100,
      top: Math.max(0, (header.bottom / height) * 100),
      bottom: Math.min(100, (Math.max(...rows.map((r) => r.y1)) / height) * 100 + 1),
      columns,
      profile: "text",
      unprintedLine: !present.has("line"),
    };
    if (!present.has("line")) outRows.forEach((row, i) => {
      row.line = String(i + 1);
      row.raw += "\nRow reference is the position on the page. This invoice has no printed row numbers.";
    });
    return {
      rows: outRows,
      layout,
      unmatched,
      text: lines.map((l) => l.items.map((i) => i.str).join(" ")).join("\n"),
      mappedColumns: [...present],
    };
  }

  return { MIN_ITEMS, classify, toLines, findHeader, readTextTable };
});
