const C = globalThis.PurchaseCore;
const TX = globalThis.PurchaseText;
const TESS =
  "https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js";
const PDF = "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/";
let worker,
  pdfjs,
  activeProgress,
  stopped = false,
  abortController = new AbortController();
export function loadScript(url, globalName) {
  if (globalThis[globalName]) return Promise.resolve(globalThis[globalName]);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = url;
    s.onload = () => resolve(globalThis[globalName]);
    s.onerror = () => {
      s.remove();
      reject(
        new Error(
          "The reader could not download. Check your internet connection and try again.",
        ),
      );
    };
    document.head.append(s);
  });
}
export function stop() {
  stopped = true;
  abortController.abort();
  if (worker) {
    worker.terminate();
    worker = null;
  }
}
export function resetStop() {
  stopped = false;
  abortController = new AbortController();
}
function cancellable(promise, signal = abortController.signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("Reading stopped."));
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) {
      abort();
    }
  });
}
function checkStop() {
  if (stopped)
    throw new Error("Reading stopped. Completed pages have been kept.");
}
async function getWorker(progress, signal = abortController.signal) {
  checkStop();
  activeProgress = progress;
  if (!worker) {
    const T = await cancellable(loadScript(TESS, "Tesseract"), signal);
    checkStop();
    const creating = T.createWorker("eng", 1, {
      logger: (m) =>
        activeProgress?.(m.status, Math.round((m.progress || 0) * 100)),
    });
    creating.then(
      (w) => {
        if (signal.aborted) w.terminate();
      },
      () => {},
    );
    const created = await cancellable(creating, signal);
    signal.throwIfAborted();
    worker = created;
    checkStop();
  }
  return worker;
}
function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.round(w);
  c.height = Math.round(h);
  return c;
}
export async function imageCanvas(blob) {
  const b = await createImageBitmap(blob);
  const c = canvas(b.width, b.height);
  c.getContext("2d").drawImage(b, 0, 0);
  b.close();
  return c;
}
export function blobOf(c) {
  return new Promise((r) => c.toBlob(r, "image/png"));
}
function fieldWhitelist(key) {
  if (key === "line") return "0123456789";
  if (key === "expiry") return "0123456789/-";
  return ["qty", "mrp", "amount", "net", "gst", "discount"].includes(key)
    ? "0123456789.,"
    : "";
}

// Reuse just one source canvas for the page. Both variants stay inside the
// same mapped cell so a retry cannot read Free or the neighboring row.
export function createReviewReader(progress) {
  let source;
  return async (page, row, key, method, pageSignal) => {
    const signal = AbortSignal.any([pageSignal, abortController.signal]);
    source ??= await cancellable(imageCanvas(page.image), signal);
    const { left, right, top, bottom, columns } = page.layout;
    const index = columns.findIndex((column) => column.type === key);
    if (index === -1) return { value: "", confidence: 0 };
    const width = (source.width * (right - left)) / 100;
    const x0 =
      (source.width * left) / 100 +
      (width * (columns[index - 1]?.end ?? 0)) / 100;
    const x1 = (source.width * left) / 100 + (width * columns[index].end) / 100;
    const y0 = source.height * Math.max(row.y0, top / 100);
    const y1 = source.height * Math.min(row.y1, bottom / 100);
    const tight = method === "tight";
    const insetX = Math.min(tight ? 5 : 2, (x1 - x0) * 0.06);
    const insetY = tight ? Math.min(2, (y1 - y0) * 0.07) : 0;
    const w = x1 - x0 - 2 * insetX,
      h = y1 - y0 - 2 * insetY;
    if (w < 2 || h < 2) return { value: "", confidence: 0 };
    const scale = Math.min(tight ? 4 : 3, 1600 / w, 512 / h);
    const cropped = canvas(w * scale + 24, h * scale + 24);
    const ctx = cropped.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, cropped.width, cropped.height);
    ctx.filter = tight ? "grayscale(1)" : "grayscale(1) contrast(1.65)";
    ctx.drawImage(
      source,
      x0 + insetX,
      y0 + insetY,
      w,
      h,
      12,
      12,
      w * scale,
      h * scale,
    );
    const reader = await getWorker(progress, signal);
    const terminate = () => {
      if (worker === reader) worker = null;
      void reader.terminate();
    };
    signal.addEventListener("abort", terminate, { once: true });
    try {
      signal.throwIfAborted();
      await cancellable(
        reader.setParameters({
          tessedit_pageseg_mode: tight && key === "batch" ? "8" : "7",
          tessedit_char_whitelist: fieldWhitelist(key),
          preserve_interword_spaces: "0",
        }),
        signal,
      );
      const { data } = await cancellable(
        reader.recognize(cropped, {}, { text: true }),
        signal,
      );
      return { value: data.text, confidence: data.confidence };
    } finally {
      signal.removeEventListener("abort", terminate);
    }
  };
}
export async function* renderFile(file, onOpen = () => {}) {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
    if (!pdfjs) {
      pdfjs = await import(PDF + "pdf.min.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = PDF + "pdf.worker.min.mjs";
    }
    const loading = pdfjs.getDocument({
      data: new Uint8Array(await file.arrayBuffer()),
      isEvalSupported: false,
      wasmUrl: new URL("../wasm/", PDF).href,
      stopAtErrors: true,
    });
    const doc = await loading.promise;
    try {
      await onOpen(doc.numPages);
      for (let i = 1; i <= doc.numPages; i++) {
        checkStop();
        let page;
        let item;
        try {
          page = await doc.getPage(i);
          const v = page.getViewport({ scale: 1 });
          let nativeScale = 300 / 72;
          const ops = await page.getOperatorList();
          const imageOps = ops.fnArray
            .map((fn, j) =>
              fn === pdfjs.OPS.paintImageXObject ? ops.argsArray[j][0] : null,
            )
            .filter(Boolean);
          // A page is a scan when a picture of the whole page sits under it. Any
          // text on a scan is a hidden OCR layer, which can be wrong, so it is
          // never trusted; only a page with no such picture is read as digital.
          let scanned = false;
          for (const id of imageOps.slice(0, 4)) {
            const img = await new Promise((resolve) => page.objs.get(id, resolve));
            if (
              img?.width &&
              Math.abs(img.width / img.height - v.width / v.height) < 0.1 &&
              img.width >= 0.8 * v.width
            )
              scanned = true;
          }
          let textItems = null;
          if (!scanned) {
            const content = await page.getTextContent();
            const items = content.items
              .filter((t) => typeof t.str === "string")
              .map((t) => ({
                str: t.str,
                x: t.transform[4],
                y: v.height - t.transform[5],
                w: t.width,
                h: t.height || Math.hypot(t.transform[2], t.transform[3]),
              }));
            if (items.length >= (TX?.MIN_ITEMS ?? 30))
              textItems = { items, width: v.width, height: v.height };
          }
          if (imageOps.length === 1) {
            const img = await new Promise((resolve) =>
              page.objs.get(imageOps[0], resolve),
            );
            if (
              img?.width &&
              Math.abs(img.width / img.height - v.width / v.height) < 0.05
            )
              nativeScale = img.width / v.width;
          }
          const scale = Math.min(
            nativeScale,
            3400 / Math.max(v.width, v.height),
            Math.sqrt(10000000 / (v.width * v.height)),
          );
          const vp = page.getViewport({ scale });
          const c = canvas(vp.width, vp.height);
          await page.render({ canvasContext: c.getContext("2d"), viewport: vp })
            .promise;
          item = { canvas: c, filePage: i, textItems };
        } catch (error) {
          checkStop();
          item = { filePage: i, error: error.message || "PDF page could not be opened." };
        } finally {
          page?.cleanup();
        }
        yield item;
      }
    } finally {
      await loading.destroy();
    }
  } else if (
    /^image\/(png|jpeg)$/.test(file.type) ||
    /\.(png|jpe?g)$/i.test(file.name)
  ) {
    const c = await imageCanvas(file);
    if (c.width * c.height > 24000000)
      throw new Error(
        "This image is too large. Scan at 300 dpi or choose a smaller image.",
      );
    await onOpen(1);
    yield { canvas: c, filePage: 1 };
  } else throw new Error("Choose a PDF, JPG or PNG file.");
}
export function deskew(source) {
  const small = canvas(
    Math.min(1000, source.width),
    (source.height * Math.min(1000, source.width)) / source.width,
  );
  small.getContext("2d").drawImage(source, 0, 0, small.width, small.height);
  const { data } = small
      .getContext("2d")
      .getImageData(0, 0, small.width, small.height),
    pts = [];
  for (let y = 0; y < small.height; y++)
    for (let x = 0; x < small.width; x += 2) {
      let i = (y * small.width + x) * 4;
      if (Math.max(data[i], data[i + 1], data[i + 2]) < 100) pts.push([x, y]);
    }
  let best = 0,
    bestScore = 0;
  const angles = Array.from({ length: 141 }, (_, i) => (i - 70) / 10);
  for (const angle of angles) {
    let slope = Math.tan((angle * Math.PI) / 180),
      hist = new Uint32Array(small.height + 160);
    for (const [x, y] of pts) {
      const k = Math.round(y + slope * (x - small.width / 2) + 80);
      if (k >= 0 && k < hist.length) hist[k]++;
    }
    let score = hist.reduce((s, n) => s + n * n, 0);
    if (score > bestScore) {
      bestScore = score;
      best = angle;
    }
  }
  if (Math.abs(best) < 0.15) best = 0;
  const c = canvas(source.width, source.height),
    ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((best * Math.PI) / 180);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  c.dataset.angle = best;
  return c;
}
function rules(c) {
  const { data } = c
      .getContext("2d", { willReadFrequently: true })
      .getImageData(0, 0, c.width, c.height),
    found = [];
  for (let y = 0; y < c.height; y++) {
    let start = 0,
      lastBlack = -20,
      bestLeft = 0,
      bestRight = 0;
    for (let x = 0; x < c.width; x += 2) {
      let i = (y * c.width + x) * 4;
      if (Math.max(data[i], data[i + 1], data[i + 2]) < 135) {
        if (x - lastBlack > 12) start = x;
        lastBlack = x;
        if (x - start > bestRight - bestLeft) {
          bestLeft = start;
          bestRight = x;
        }
      }
    }
    const length = bestRight - bestLeft;
    if (length > c.width * 0.35) {
      const last = found.at(-1);
      if (last && y - last.end < 7) {
        last.end = y;
        if (length > last.right - last.left) {
          last.left = bestLeft;
          last.right = bestRight;
        }
      } else found.push({ y, end: y, left: bestLeft, right: bestRight });
    }
  }
  return found.map((r) => ({ ...r, y: (r.y + r.end) / 2 }));
}
const vimalTypes = [
  "line",
  "ignore",
  "medicine",
  "pack",
  "qty",
  "ignore",
  "mrp",
  "discount",
  "gst",
  "ignore",
  "amount",
  "batch",
  "expiry",
  "net",
];
const vimalEdges = [
  0, 0.028, 0.083, 0.326, 0.384, 0.441, 0.493, 0.574, 0.623, 0.679, 0.75, 0.83,
  0.908, 0.947, 1,
];
const aliases = {
  line: /^(sn|sr|sno)$/,
  medicine: /^(product|description|medicine|item|particulars)$/,
  pack: /^pack$/,
  qty: /^(qty|quantity)$/,
  mrp: /^mrp$/,
  discount: /^(dis|disc|discount)$/,
  gst: /^gst$/,
  amount: /^(amount|amt)$/,
  batch: /^batch$/,
  expiry: /^(exp|expiry)$/,
  net: /^(net|nrate|netrate)$/,
  ignore: /^(free|hsn|rate|sgst|cgst|igst)$/,
};
const gudduTypes = [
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
];
// Relative positions within the ruled table, not within the scanned page.
const gudduEdges = [
  34, 59, 123, 165, 422, 477, 555, 590, 637, 687, 748, 786, 824, 856, 924,
].map((x) => (x - 34) / (924 - 34));
const requiredColumns = [
  "line",
  "medicine",
  "qty",
  "mrp",
  "batch",
  "expiry",
  "amount",
];
function columnAt(x, left, right, edges) {
  const position = (x - left) / (right - left);
  return edges.findIndex((edge, index) => index > 0 && position < edge) - 1;
}
function cleanLabel(s) {
  return s.toLowerCase().replace(/[^a-z]/g, "");
}
function sameGeometry(saved, detected) {
  return (
    ["left", "right", "top", "bottom"].every(
      (edge) => Math.abs(saved[edge] - detected[edge]) < 1,
    ) &&
    saved.columns.length === detected.columns.length &&
    saved.columns.every((column, index) => {
      const actual = detected.columns[index];
      return (
        column.type === actual.type && Math.abs(column.end - actual.end) < 1
      );
    })
  );
}
function validGudduCell(field, value) {
  if (field === "line") return /^[1-9]\d*$/.test(value);
  if (field === "qty") return C.number(value) > 0;
  if (field === "expiry") return !!C.expiry(value);
  if (["mrp", "net", "amount"].includes(field))
    return /^\d[\d,]*\.\d{2}$/.test(value) && C.number(value) !== null;
  return false;
}
const dotMatrixFormats = {
  "SHARMA AGENCIES": {
    headings: [["particulars", 234], ["qty", 423], ["amount", 705]],
    edges: [183, 313, 364, 406, 449, 499, 544, 636, 679, 737, 794, 852, 876],
    fields: ["medicine", "ignore", "pack", "qty", "ignore", "ignore",
      "ignore", "discount", "amount", "mrp", "batch", "expiry"],
    footer: /^(online|class)$/i,
  },
  "AGRAWAL MEDICAL STORE": {
    headings: [
      ["particulars", 272],
      ["pack", 389],
      ["qty", 423],
      ["amount", 635],
      ["rate", 677],
    ],
    edges: [
      230, 343, 376, 401, 435, 466, 503, 543, 574, 604, 658, 693, 736, 758,
    ],
    fields: [
      "medicine",
      "ignore",
      "pack",
      "qty",
      "ignore",
      "mrp",
      "ignore",
      "gst",
      "discount",
      "amount",
      "ignore",
      "batch",
      "expiry",
    ],
    footer: /^gst\s*[-=]>?/i,
  },
  "VINAYAK MEDICAL AGENCIES": {
    headings: [
      ["particulars", 272],
      ["pack", 389],
      ["qty", 423],
      ["amount", 635],
      ["rate", 677],
    ],
    edges: [
      230, 343, 376, 401, 435, 466, 503, 543, 574, 604, 658, 693, 736, 758,
    ],
    fields: [
      "medicine",
      "ignore",
      "pack",
      "qty",
      "ignore",
      "mrp",
      "ignore",
      "gst",
      "discount",
      "amount",
      "ignore",
      "batch",
      "expiry",
    ],
    footer: /^gst\s*[-=]>?/i,
  },
  "ANIL MEDICAL STORE": {
    headings: [
      ["item", 255],
      ["rate", 519],
      ["batch", 715],
    ],
    edges: [244, 356, 390, 440, 471, 508, 553, 583, 623, 669, 697, 731, 754],
    fields: [
      "medicine",
      "pack",
      "ignore",
      "qty",
      "ignore",
      "ignore",
      "gst",
      "discount",
      "amount",
      "mrp",
      "batch",
      "expiry",
    ],
    footer: /^discount$/i,
    footerInset: 8,
  },
};
function detectDotMatrix(c, words, format) {
  const centerX = (word) => (word.bbox.x0 + word.bbox.x1) / 2;
  const centerY = (word) => (word.bbox.y0 + word.bbox.y1) / 2;
  const [first, last] = [format.headings[0], format.headings.at(-1)];
  for (const start of words.filter(
    (word) => cleanLabel(word.text) === first[0],
  )) {
    const y = centerY(start);
    const sameLine = words.filter(
      (word) => Math.abs(centerY(word) - y) < c.width * 0.009,
    );
    for (const finish of sameLine.filter(
      (word) => cleanLabel(word.text) === last[0],
    )) {
      const scale = (centerX(finish) - centerX(start)) / (last[1] - first[1]);
      if (scale < c.width / 1500 || scale > c.width / 500) continue;
      const offset = centerX(start) - first[1] * scale;
      if (
        !format.headings.every(([label, x]) =>
          sameLine.some(
            (word) =>
              cleanLabel(word.text) === label &&
              Math.abs(centerX(word) - (offset + x * scale)) < 8 * scale,
          ),
        )
      )
        continue;
      const footer = words
        .filter(
          (word) =>
            centerY(word) > y + 30 * scale && format.footer.test(word.text),
        )
        .sort((a, b) => centerY(a) - centerY(b))[0];
      if (!footer) continue;
      const edges = format.edges.map((x) =>
        Math.max(0, Math.min(c.width, offset + x * scale)),
      );
      const left = edges[0],
        right = edges.at(-1);
      const top = y + 13 * scale,
        bottom = footer.bbox.y0 - (format.footerInset || 0) * scale;
      if (bottom <= top || edges.some((edge, i) => i && edge <= edges[i - 1]))
        continue;
      return {
        left: (left / c.width) * 100,
        right: (right / c.width) * 100,
        top: (top / c.height) * 100,
        bottom: (bottom / c.height) * 100,
        columns: format.fields.map((type, i) => ({
          type,
          end: ((edges[i + 1] - left) / (right - left)) * 100,
        })),
        layoutIssue: "",
        profile: "dotMatrix",
        unprintedLine: true,
        auto: true,
      };
    }
  }
  return null;
}
async function rereadDotMatrixHeadings(c, worker, data, format) {
  const words = C.words(data);
  const anchor = words.find(
    (word) => cleanLabel(word.text) === format.headings[0][0],
  );
  const rate = words.find(word=>/^[il]?rate$/.test(cleanLabel(word.text)));
  const reference = anchor || rate;
  if (!reference) return null;
  const left = Math.max(0, reference.bbox.x0 - c.width * (anchor ? .05 : .43));
  const top = Math.max(0, reference.bbox.y0 - c.width * .02);
  const width = c.width - left,
    height = Math.min(c.height - top, c.width * 0.115);
  const strip = canvas(width * 1.5, height * 1.5);
  const ctx = strip.getContext("2d");
  ctx.filter = "grayscale(1) contrast(1.4)";
  ctx.drawImage(c, left, top, width, height, 0, 0, strip.width, strip.height);
  await worker.setParameters({
    tessedit_pageseg_mode: "11",
    tessedit_char_whitelist: "",
  });
  const read = await cancellable(
    worker.recognize(strip, {}, { blocks: true, text: true }),
  );
  const localWords = C.words(read.data).map((word) => ({
    ...word,
    bbox: {
      x0: left + (word.bbox.x0 * width) / strip.width,
      x1: left + (word.bbox.x1 * width) / strip.width,
      y0: top + (word.bbox.y0 * height) / strip.height,
      y1: top + (word.bbox.y1 * height) / strip.height,
    },
  }));
  return detectDotMatrix(c, [...localWords, ...C.words(data)], format);
}
const tradingFormat = {
  profile: "trading",
  types: ["line", "ignore", "batch", "expiry", "ignore", "medicine", "pack", "qty", "ignore", "mrp", "discount", "ignore", "gst", "ignore", "amount", "net"],
  edges: [0, .027, .061, .134, .167, .209, .463, .511, .557, .61, .676, .717, .757, .796, .86, .931, 1],
};
const ruledFormats = {
  "VIMAL MEDICALS": { profile: "vimal", types: vimalTypes, edges: vimalEdges },
  "GUDDU MEDICALS": { profile: "guddu", types: gudduTypes, edges: gudduEdges, combinedPack: true },
  "MILAN DRUG HOUSE": {
    profile: "milan",
    types: ["line", "medicine", "pack", "qty", "ignore", "mrp", "ignore", "discount", "gst", "amount", "ignore", "batch", "expiry", "net", "ignore"],
    edges: [0, .03, .247, .3, .353, .409, .473, .54, .588, .63, .694, .75, .826, .864, .927, 1],
  },
  "SHREE HARI TRADING COMPANY": tradingFormat,
  "HARIOM PHARMA": tradingFormat,
  "PASHU AUSHADHI KENDRA": {
    profile: "pashu",
    types: ["line", "ignore", "batch", "expiry", "medicine", "pack", "qty", "ignore", "ignore", "ignore", "ignore", "gst", "amount", "mrp", "ignore"],
    edges: [0, .028, .063, .136, .169, .451, .504, .551, .611, .677, .717, .754, .791, .864, .925, 1],
  },
};
// `found` is the set of column types whose printed heading was read inside its
// own cell. A tilted or faint scan can garble the Product heading (for example
// "produet"). The ruled band and its closing rule already fit the table, so it
// is still accepted when most of the other column headings are found.
export function headingsConfirmed(found) {
  const has = (field) => found.has(field);
  if (has("medicine"))
    return found.size >= 3 && ["qty", "mrp", "batch"].some(has);
  return ["qty", "mrp", "batch", "amount", "net", "expiry", "pack"]
    .filter(has).length >= 5;
}
// Confirm the header in its own ruled band. The full-page reading often
// merges headings across cells and includes labels from the tax summary.
async function detectRuledBand(c, worker, data, format) {
  const lines = rules(c);
  const bands = [];
  for (const [index, top] of lines.entries()) {
    const above = lines[index - 1];
    if (!above) continue;
    const span = top.right - top.left;
    const height = top.y - above.y;
    if (height < span * 0.012 || height > span * 0.04) continue;
    if (Math.abs(above.right - top.right) > span * 0.03) continue;
    const closing = lines
      .slice(index + 1)
      .find(
        (rule) =>
          rule.y - top.y > span * 0.035 &&
          Math.abs(rule.left - top.left) < span * 0.05 &&
          Math.abs(rule.right - top.right) < span * 0.025,
      );
    if (closing) bands.push({ above, top, closing });
  }
  for (const { above, top, closing } of bands) {
    checkStop();
    // A folded corner may shorten the header rules. The item table's closing
    // rule gives the full width and the right edge guards against a second sheet.
    const left = Math.min(top.left, closing.left),
      right = Math.max(top.right, closing.right);
    const width = right - left,
      height = top.y - above.y - 4;
    if (height < 6) continue;
    const matchHeadings = (words, offset, span) => {
      const matches = new Set();
      for (const word of words) {
        const label = cleanLabel(word.text);
        const col = format.types[columnAt((word.bbox.x0 + word.bbox.x1) / 2, offset, offset + span, format.edges)];
        const match = {
          medicine: /^(product(?:name)?|particulars?|item(?:name)?|packing)$/,
          batch: /^batch(?:no(?:exp)?)?$/,
          mrp: /^d?mrp(?:dis)?$/,
        }[col] || aliases[col];
        if (col !== "ignore" && match?.test(label)) matches.add(col);
      }
      return headingsConfirmed(matches);
    };
    const wholePageWords = C.words(data).filter((word) => {
      const y = (word.bbox.y0 + word.bbox.y1) / 2;
      return y > above.y && y < top.y;
    });
    let confirmed = matchHeadings(wholePageWords, left, width);
    if (!confirmed) {
      const scale = 2;
      const strip = canvas(width * scale, height * scale);
      strip
        .getContext("2d")
        .drawImage(
          c,
          left,
          above.y + 2,
          width,
          height,
          0,
          0,
          strip.width,
          strip.height,
        );
      const { data } = await cancellable(
        worker.recognize(strip, {}, { blocks: true, text: true }),
      );
      confirmed = matchHeadings(C.words(data), 0, strip.width);
    }
    if (!confirmed) continue;
    return {
      left: (left / c.width) * 100,
      right: (right / c.width) * 100,
      top: (top.y / c.height) * 100,
      bottom: (closing.y / c.height) * 100,
      columns: format.types.map((type, index) => ({
        type,
        end: format.edges[index + 1] * 100,
      })),
      layoutIssue: "",
      combinedPack: Boolean(format.combinedPack),
      profile: format.profile,
      auto: true,
    };
  }
  return null;
}
export function inferLayout(c, data) {
  const ws = C.words(data),
    lines = rules(c),
    seller = C.metadata(data.text).seller,
    isVimal = seller === "VIMAL MEDICALS",
    isGuddu = seller === "GUDDU MEDICALS";
  if (Object.hasOwn(dotMatrixFormats, seller)) {
    const detected = detectDotMatrix(c, ws, dotMatrixFormats[seller]);
    if (detected) return detected;
  }
  const headers = ws.filter((w) =>
    Object.values(aliases).some((rx) => rx.test(cleanLabel(w.text))),
  );
  let headerY = c.height * 0.49,
    score = 0;
  const headerTolerance = Math.max(7, c.width * 0.009);
  for (const w of headers) {
    const y = (w.bbox.y0 + w.bbox.y1) / 2;
    const n = headers.filter(
      (t) => Math.abs((t.bbox.y0 + t.bbox.y1) / 2 - y) < headerTolerance,
    ).length;
    if (n > score) {
      score = n;
      headerY = y;
    }
  }
  const headerEdge = isVimal ? headerY + 10 : headerY;
  const above = lines.filter((l) => l.y < headerEdge).at(-1),
    below = lines.find((l) => l.y > headerEdge);
  const left = (below || above)?.left ?? c.width * 0.02,
    right = (below || above)?.right ?? c.width * 0.98;
  const top = below?.y ?? headerY + 22;
  const footer = ws
    .filter(
      (w) =>
        w.bbox.y0 > top + 60 &&
        /^(continued|subtotal|grand|class|total|terms)$/i.test(
          w.text.replace(/[^a-z]/gi, ""),
        ),
    )
    .sort((a, b) => a.bbox.y0 - b.bbox.y0)[0];
  const closingRules = lines.filter(
    (l) =>
      l.y > top + c.width * 0.035 &&
      Math.abs(l.left - left) < (right - left) * 0.04 &&
      Math.abs(l.right - right) < (right - left) * 0.04,
  );
  const closing = isGuddu
    ? closingRules[0]
    : closingRules.filter((l) => footer && l.y < footer.bbox.y0).at(-1);
  const bottom = isVimal
    ? lines.find((l) => l.y > top + 90)?.y ||
      footer?.bbox.y0 - 20 ||
      c.height * 0.8
    : (closing?.y ?? c.height * 0.85);
  const heads = headers
    .filter(
      (w) => Math.abs((w.bbox.y0 + w.bbox.y1) / 2 - headerY) < headerTolerance,
    )
    .sort((a, b) => a.bbox.x0 - b.bbox.x0);
  const headerType = (word) =>
    Object.keys(aliases).find((key) =>
      aliases[key].test(cleanLabel(word.text)),
    );
  const mappedGuddu = new Set(
    heads.map((w) => {
      const type = headerType(w);
      return gudduTypes[
        columnAt((w.bbox.x0 + w.bbox.x1) / 2, left, right, gudduEdges)
      ] === type
        ? type
        : null;
    }),
  );
  let columns;
  let layoutIssue = "";
  let combinedPack = isGuddu;
  if (isVimal)
    columns = vimalTypes.map((type, i) => ({
      type,
      end: vimalEdges[i + 1] * 100,
    }));
  else if (isGuddu) {
    columns = gudduTypes.map((type, i) => ({
      type,
      end: gudduEdges[i + 1] * 100,
    }));
    if (
      !below ||
      !closing ||
      !["qty", "medicine", "mrp", "batch", "net", "amount"].every((type) =>
        mappedGuddu.has(type),
      )
    )
      layoutIssue =
        "Could not confirm the Guddu column headings and last item boundary.";
  } else {
    // Prefer real grid boundaries; text-centre midpoints truncate long product names.
    const pixels = c
        .getContext("2d")
        .getImageData(0, 0, c.width, c.height).data,
      vertical = [];
    for (let x = Math.ceil(left); x <= right; x++) {
      let dark = 0;
      for (let y = Math.ceil(top + 5); y < bottom - 5; y += 2) {
        const j = (y * c.width + x) * 4;
        if (Math.max(pixels[j], pixels[j + 1], pixels[j + 2]) < 130) dark += 2;
      }
      if (dark > (bottom - top) * 0.55) {
        if (vertical.length && x - vertical.at(-1) < 7)
          vertical[vertical.length - 1] = x;
        else vertical.push(x);
      }
    }
    if (vertical.length >= 5) {
      const edges = [
        left,
        ...vertical.filter((x) => x > left + 10 && x < right - 10),
        right,
      ];
      columns = edges.slice(1).map((end, i) => {
        const cellWords = ws
          .filter(
            (w) =>
              Math.abs((w.bbox.y0 + w.bbox.y1) / 2 - headerY) <
                headerTolerance &&
              (w.bbox.x0 + w.bbox.x1) / 2 >= edges[i] &&
              (w.bbox.x0 + w.bbox.x1) / 2 < end,
          )
          .sort((a, b) => a.bbox.x0 - b.bbox.x0);
        const label = cleanLabel(cellWords.map((w) => w.text).join(" "));
        const types = new Set(cellWords.map(headerType).filter(Boolean));
        let type = types.size === 1 ? [...types][0] : "ignore";
        if (aliases.net.test(label)) type = "net";
        if (type === "medicine" && /packing/.test(label)) combinedPack = true;
        return {
          type,
          end: ((end - left) / (right - left)) * 100,
        };
      });
    } else columns = [];
    if (
      !above ||
      !below ||
      !closing ||
      vertical.length < 5 ||
      !requiredColumns.every((type) => columns.some((c) => c.type === type))
    )
      layoutIssue =
        "Could not confirm the printed column headings and table boundaries.";
  }
  return {
    left: (left / c.width) * 100,
    right: (right / c.width) * 100,
    top: (top / c.height) * 100,
    bottom: (bottom / c.height) * 100,
    columns: columns.length ? columns : [{ type: "ignore", end: 100 }],
    layoutIssue,
    combinedPack,
    profile: isGuddu ? "guddu" : isVimal ? "vimal" : "ruled",
    auto: score >= 3,
    isVimal,
  };
}
function textLines(data) {
  return (data.blocks || [])
    .flatMap((b) => (b.paragraphs || []).flatMap((p) => p.lines || []))
    .filter((l) => l.text.trim())
    .map((l) => ({
      text: l.text.trim(),
      y: (l.bbox.y0 + l.bbox.y1) / 2,
      confidence:
        l.confidence ?? Math.min(...(l.words || []).map((w) => w.confidence)),
    }));
}
export function validateLayout(l, allowUnmapped = false) {
  if (
    ![l.left, l.right, l.top, l.bottom].every(Number.isFinite) ||
    l.left < 0 ||
    l.right > 100 ||
    l.top < 0 ||
    l.bottom > 100 ||
    l.left >= l.right ||
    l.top >= l.bottom
  )
    throw new Error(
      "Reading area must be inside the page, with right after left and bottom after top.",
    );
  let previous = 0;
  const seen = new Set();
  for (const col of l.columns) {
    if (!Number.isFinite(col.end) || col.end <= previous || col.end > 100)
      throw new Error(
        "Column ends must increase from left to right, up to 100%.",
      );
    if (col.type !== "ignore" && seen.has(col.type))
      throw new Error("Map each field to only one column.");
    seen.add(col.type);
    previous = col.end;
  }
  if (
    !allowUnmapped &&
    (!seen.has("medicine") ||
      !seen.has("qty") ||
      (!seen.has("line") && !l.unprintedLine))
  )
    throw new Error("Map the printed row, medicine and quantity columns.");
}
export async function readColumns(c, layout, progress) {
  validateLayout(layout);
  let quantityImage = c;
  if (layout.profile !== "dotMatrix") {
    // Blue pen ticks overlap Qty. Leave other columns and the original intact.
    const clean = canvas(c.width, c.height);
    const ctx = clean.getContext("2d");
    ctx.drawImage(c, 0, 0);
    const pixels = ctx.getImageData(0, 0, c.width, c.height);
    for (let i = 0; i < pixels.data.length; i += 4) {
      const [r, g, b] = [
        pixels.data[i],
        pixels.data[i + 1],
        pixels.data[i + 2],
      ];
      if (b - r > 22 && b - g > 13) pixels.data.fill(255, i, i + 3);
    }
    ctx.putImageData(pixels, 0, 0);
    quantityImage = clean;
  }
  const w = await getWorker(progress);
  await w.setParameters({
    tessedit_pageseg_mode: "6",
    preserve_interword_spaces: "1",
    tessedit_char_whitelist: "",
  });
  const left = (c.width * layout.left) / 100,
    width = (c.width * (layout.right - layout.left)) / 100,
    top = (c.height * layout.top) / 100,
    height = (c.height * (layout.bottom - layout.top)) / 100;
  const extracted = {};
  let start = 0;
  for (const col of layout.columns) {
    checkStop();
    if (col.type === "ignore") {
      start = col.end;
      continue;
    }
    progress?.(
      `Reading ${C.fields.find((f) => f[0] === col.type)?.[1] || col.type}`,
      0,
    );
    const x = left + (width * start) / 100,
      cw = (width * (col.end - start)) / 100,
      pad = Math.min(4, cw * 0.025),
      scale = Math.min(3, 1600 / height);
    const crop = canvas((cw - pad * 2) * scale + 24, height * scale + 24),
      ctx = crop.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, crop.width, crop.height);
    ctx.drawImage(
      col.type === "qty" ? quantityImage : c,
      x + pad,
      top + 2,
      cw - pad * 2,
      height - 4,
      12,
      12,
      (cw - pad * 2) * scale,
      (height - 4) * scale,
    );
    const result = await cancellable(
      w.recognize(crop, {}, { blocks: true, text: true }),
    );
    extracted[col.type] = textLines(result.data).map((l) => ({
      ...l,
      y: top + (l.y - 12) / scale,
    }));
    start = col.end;
  }
  const confirmedBands = ["guddu", "vimal", "milan", "trading", "pashu"];
  const useTableRows = confirmedBands.includes(layout.profile);
  const rowHeight = width * 0.018;
  const serialPattern = /^\d{1,3}[.,)|]*$/;
  const names = (extracted.medicine || []).filter((l) => /[A-Z]{3,}/i.test(l.text));
  // Anchor by quantity lines, corroborated by row numbers. Missing serials stay blank, not invented.
  const anchors = layout.unprintedLine ? [...names] : [];
  const qty = (extracted.qty || []).filter((l) => /\d/.test(l.text));
  const serials = (extracted.line || []).filter((l) => serialPattern.test(l.text));
  if (useTableRows) {
    const nearby = (points, candidate) => points.some((p) => Math.abs(p.y - candidate.y) < rowHeight * 0.55);
    const money = (extracted.mrp || []).concat(extracted.amount || [])
      .filter((l) => /\d[\d,.]*\.\d{2}/.test(l.text));
    // Require evidence in two item columns to exclude carried-forward totals,
    // footer advertising and pen marks. Quantity OCR alone can miss a line.
    const milan = layout.profile === "milan";
    const groups = milan
      ? [[serials, [...names, ...qty, ...money]], [names, [...qty, ...money]]]
      : [[names, [...serials, ...qty, ...money]], [serials, [...qty, ...money]]];
    const minimumSeparation = rowHeight * (milan ? 0.55 : 0.74);
    for (const [points, evidence] of [...groups, [qty, money]]) {
      for (const point of points)
        if (nearby(evidence, point) && !anchors.some((a) => Math.abs(a.y - point.y) < minimumSeparation))
          anchors.push(point);
    }
  } else if (!layout.unprintedLine) {
    anchors.push(...qty);
  }
  if (!anchors.length)
    throw new Error(
      "No quantity rows were found. Adjust the reading area and columns, then read again.",
    );
  const gaps = anchors
    .slice(1)
    .map((l, i) => l.y - anchors[i].y)
    .sort((a, b) => a - b);
  const spacing = useTableRows ? rowHeight :
    gaps[Math.floor(gaps.length / 2)] ||
    (layout.profile === "guddu" || layout.unprintedLine
      ? Math.min(height, width * 0.023)
      : height);
  for (const serial of useTableRows ? [] : serials)
    if (
      /^\d{1,3}[.,)|]*$/.test(serial.text) &&
      anchors.every((a) => Math.abs(a.y - serial.y) > spacing * 0.6)
    )
      anchors.push(serial);
  anchors.sort((a, b) => a.y - b.y);
  const used = new Map();
  const rows = anchors.map((a) => {
    const row = {
      id: crypto.randomUUID(),
      reviewed: false,
      cancelled: false,
      netMode: extracted.net ? "printed" : "calculate",
      combinedPack: !!layout.combinedPack,
      baseConfirmed: false,
      note: "",
      raw: "",
      confidence: {},
      audit: [],
      y0: Math.max(top, a.y - spacing * 0.5) / c.height,
      y1: Math.min(top + height, a.y + spacing * 0.5) / c.height,
    };
    for (const [key, ls] of Object.entries(extracted)) {
      const matches = ls.filter((l) => Math.abs(l.y - a.y) < spacing * 0.42);
      const match = matches.sort((a, b) => a.y - b.y);
      row[key] = match.map((l) => l.text).join(" ");
      row.confidence[key] = Math.min(...match.map((l) => l.confidence));
      for (const m of match) used.set(m, true);
      // Trim only detached table punctuation. Never alter batch characters or infer decimal positions.
      if (key === "line") row[key] = row[key].replace(/[.)|]+$/, "").trim();
      else row[key] = row[key].replace(/^\|\s*|\s*\|$/g, "").trim();
      row.raw += `${key}: ${match.map((l) => l.text).join(" ")}\n`;
    }
    if (layout.unprintedLine) {
      row.line = String(anchors.indexOf(a) + 1);
      row.raw +=
        "Row reference is the position in the scan. This form has no printed row numbers.\n";
    }
    return row;
  });
  const missed = Object.entries(extracted)
    .filter(([k]) => ["line", "medicine"].includes(k))
    .flatMap(([key, ls]) =>
      ls.filter((l) => !used.has(l)).map((l) => `${key}: ${l.text}`),
    );
  // A second, tightly cropped reading avoids neighbouring grid lines and check marks.
  // Both readings remain in the audit text; agreement is never treated as verification.
  await w.setParameters({
    tessedit_pageseg_mode: "7",
    preserve_interword_spaces: "0",
  });
  const bounds = new Map();
  start = 0;
  for (const col of layout.columns) {
    bounds.set(col.type, {
      x: left + (width * start) / 100,
      width: (width * (col.end - start)) / 100,
    });
    start = col.end;
  }
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index],
      a = anchors[index];
    progress?.(
      `Checking individual cells, row ${index + 1} of ${rows.length}`,
      Math.round((index / rows.length) * 100),
    );
    for (const key of [
      "line",
      "medicine",
      "pack",
      "qty",
      "mrp",
      "amount",
      "batch",
      "expiry",
      "net",
    ]) {
      checkStop();
      const b = bounds.get(key);
      if (!b) continue;
      const inset = Math.min(5, b.width * 0.04),
        y = Math.max(top, a.y - spacing * 0.46),
        h = Math.min(spacing * 0.92, top + height - y),
        scale = 3;
      const crop = canvas((b.width - inset * 2) * scale + 24, h * scale + 24),
        ctx = crop.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, crop.width, crop.height);
      ctx.drawImage(
        key === "qty" ? quantityImage : c,
        b.x + inset,
        y,
        b.width - inset * 2,
        h,
        12,
        12,
        (b.width - inset * 2) * scale,
        h * scale,
      );
      await w.setParameters({ tessedit_char_whitelist: fieldWhitelist(key) });
      const { data } = await cancellable(
        w.recognize(crop, {}, { blocks: true, text: true }),
      );
      const value = data.text.trim();
      row.raw += `Cell reading ${key}: ${value}\n`;
      const shapeWins =
        (useTableRows || layout.profile === "dotMatrix") &&
        validGudduCell(key, value) &&
        !validGudduCell(key, row[key]);
      const shapeLoses =
        (useTableRows || layout.profile === "dotMatrix") &&
        validGudduCell(key, row[key]) &&
        !validGudduCell(key, value);
      if (value && !shapeLoses && (shapeWins || data.confidence >= 35)) {
        if (value !== row[key]) {
          row.alternatives ??= {};
          row.alternatives[key] = row[key];
        }
        row[key] = value;
        row.confidence[key] = Math.max(0, data.confidence);
      }
    }
  }
  if (layout.profile === "guddu") {
    for (const row of rows)
      for (const key of ["mrp", "net", "amount"]) {
        if (row[key] && !validGudduCell(key, row[key])) {
          row.alternatives ??= {};
          row.alternatives[key] = row[key];
          row[key] = "";
        }
      }
    // A stray digit in Qty must have evidence from at least one other item
    // column. Keep unassigned text available for the printed row-count check.
    const supported = rows.filter(
      (row) =>
        /[\p{L}\p{N}]/u.test(row.medicine ?? "") ||
        [row.line, row.mrp, row.amount, row.net].some(
          (value) => C.number(value) !== null,
        ) ||
        /[\p{L}\p{N}]/u.test(row.batch ?? "") ||
        C.expiry(row.expiry),
    );
    if (supported.length && supported.length < rows.length) {
      const extras = rows.filter((row) => !supported.includes(row));
      missed.push(
        ...extras.map(
          (row) => `Unassigned quantity: ${row.qty || "unreadable"}`,
        ),
      );
      rows.splice(0, rows.length, ...supported);
    }
  }
  await w.setParameters({ tessedit_char_whitelist: "" });
  return { rows, unmatched: missed, layout };
}
export async function readPage(
  source,
  progress,
  savedLayout,
  alreadyStraightened = false,
  digital = null,
) {
  const fromText = digital && TX ? TX.readTextTable(digital.items, digital) : null;
  if (fromText) {
    // A digital invoice: the values come straight from the PDF's text, so no
    // OCR runs and every cell is exact. The same arithmetic checks still apply.
    progress?.("Reading digital invoice text", 100);
    return {
      image: await blobOf(source),
      width: source.width,
      height: source.height,
      layout: fromText.layout,
      meta: C.metadata(fromText.text),
      ocrText: fromText.text,
      continued: C.metadata(fromText.text).continued,
      printedPage: C.metadata(fromText.text).printedPage,
      expectedRows: "",
      countConfirmed: false,
      rows: fromText.rows,
      error: "",
      unmatched: fromText.unmatched,
      source: "text",
    };
  }
  const c = alreadyStraightened ? source : deskew(source),
    w = await getWorker(progress);
  progress?.("Reading invoice headings", 0);
  await w.setParameters({
    tessedit_pageseg_mode: "11",
    tessedit_char_whitelist: "",
  });
  const { data } = await cancellable(
    w.recognize(c, {}, { blocks: true, text: true }),
  );
  const meta = C.metadata(data.text);
  const format = ruledFormats[meta.seller];
  if (format) await w.setParameters({ tessedit_pageseg_mode: "7" });
  const confirmed = format && await detectRuledBand(c, w, data, format);
  let detected = confirmed || inferLayout(c, data);
  if (!confirmed && detected.isVimal)
    detected.layoutIssue = "Could not confirm the Vimal column headings and table boundaries.";
  if (detected.layoutIssue && Object.hasOwn(dotMatrixFormats, meta.seller))
    detected =
      (await rereadDotMatrixHeadings(
        c,
        w,
        data,
        dotMatrixFormats[meta.seller],
      )) || detected;
  const layout =
    savedLayout && !detected.layoutIssue && sameGeometry(savedLayout, detected)
      ? { ...detected, columns: savedLayout.columns }
      : detected;
  if (!meta.invoice && format === tradingFormat && !detected.layoutIssue) {
    // The invoice number has a larger font than the adjacent "Serial No".
    // Read that short line by itself so the financial year cannot become its ID.
    const width = c.width * (layout.right - layout.left) / 100;
    const x = c.width * layout.left / 100 + width * .72;
    const y = c.height * layout.top / 100 - width * .069;
    const height = width * .028;
    const strip = canvas(width * .32, height * 2);
    strip.getContext("2d").drawImage(c, x, y, width * .16, height, 0, 0, strip.width, strip.height);
    const { data: identity } = await cancellable(w.recognize(strip));
    meta.invoice = identity.text.match(/\b[A-Z]\d{6}\b/)?.[0] || "";
  }
  const page = {
    image: await blobOf(c),
    width: c.width,
    height: c.height,
    layout,
    meta,
    ocrText: data.text,
    continued: meta.continued,
    printedPage: meta.printedPage,
    expectedRows: "",
    countConfirmed: false,
    rows: [],
    error: "",
    unmatched: [],
  };
  try {
    if (layout.layoutIssue)
      throw new Error(
        `${layout.layoutIssue} Check the original scan and adjust the columns before reading.`,
      );
    const result = await readColumns(c, layout, progress);
    Object.assign(page, result);
  } catch (e) {
    checkStop();
    page.error = e.message;
  }
  return page;
}
