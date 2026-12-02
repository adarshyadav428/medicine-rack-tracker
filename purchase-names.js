/* Medicine name and MRP knowledge. Pure functions: no network, no storage.
 * A name is "known" only on an exact match with something the shop already
 * stocks or the owner already confirmed. A similar name is only ever a
 * suggestion, because strengths differ by one character (5MG / SMG / 50MG). */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PurchaseNames = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const NEAR_THRESHOLD = 0.8;
  const MRP_TOLERANCE = 0.005;

  // Letters and digits only; OCR spacing and punctuation never decide a match.
  function nameKey(text) {
    return String(text ?? "")
      .toLowerCase()
      .replace(/<[^>]*>/g, " ")
      .replace(/[^a-z0-9]+/g, "");
  }
  function bigrams(key) {
    const grams = new Map();
    for (let i = 0; i < key.length - 1; i++) {
      const gram = key.slice(i, i + 2);
      grams.set(gram, (grams.get(gram) || 0) + 1);
    }
    return grams;
  }
  function editRatio(a, b) {
    let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const current = [i];
      for (let j = 1; j <= b.length; j++)
        current[j] = Math.min(
          previous[j] + 1,
          current[j - 1] + 1,
          previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      previous = current;
    }
    return 1 - previous[b.length] / Math.max(a.length, b.length);
  }
  // Better of bigram overlap (long names with trailing junk) and edit
  // distance (short names with one misread character).
  function similarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const left = bigrams(a),
      right = bigrams(b);
    let shared = 0,
      total = 0;
    for (const n of left.values()) total += n;
    for (const n of right.values()) total += n;
    for (const [gram, n] of left) shared += Math.min(n, right.get(gram) || 0);
    return Math.max(total ? (2 * shared) / total : 0, editRatio(a, b));
  }
  // Digits are the strength; two names with different digits are different medicines.
  const digitsOf = (key) => key.replace(/\D/g, "");

  // entries: [{ name, mrps: [number], source }]; same-key entries are merged.
  function buildIndex(entries) {
    const byKey = new Map();
    for (const entry of entries) {
      const key = nameKey(entry.name);
      if (!key) continue;
      const found = byKey.get(key) ?? {
        key,
        name: String(entry.name).trim(),
        mrps: [],
        sources: new Set(),
      };
      for (const mrp of entry.mrps ?? [])
        if (Number.isFinite(mrp) && mrp > 0 && !found.mrps.includes(mrp))
          found.mrps.push(mrp);
      if (entry.source) found.sources.add(entry.source);
      byKey.set(key, found);
    }
    return { byKey, list: [...byKey.values()] };
  }

  // status: known (exact), near (suggestion only), unknown.
  function matchName(text, index, aliases = {}, supplier = "") {
    const key = nameKey(text);
    if (!key || !index) return { status: "unknown", candidates: [] };
    const alias = aliases[`${supplier}|${key}`];
    const aliased = alias && index.byKey.get(nameKey(alias));
    if (aliased) return { status: "known", entry: aliased, candidates: [aliased] };
    const exact = index.byKey.get(key);
    if (exact) return { status: "known", entry: exact, candidates: [exact] };
    const scored = index.list
      .map((entry) => ({ entry, score: similarity(key, entry.key) }))
      .filter((c) => c.score >= NEAR_THRESHOLD)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    if (!scored.length) return { status: "unknown", candidates: [] };
    return {
      status: "near",
      entry: scored[0].entry,
      score: scored[0].score,
      strengthDiffers: digitsOf(key) !== digitsOf(scored[0].entry.key),
      candidates: scored.map((c) => c.entry),
    };
  }

  // known-match: the read MRP is one the shop already has for this medicine.
  // differs-from-known: it is not; the known values are shown, never applied silently.
  function mrpStatus(readValue, knownMrps, parse) {
    const known = knownMrps ?? [];
    if (!known.length) return { status: "unknown", known };
    const value = parse(readValue);
    if (value !== null && known.some((m) => Math.abs(m - value) <= MRP_TOLERANCE))
      return { status: "known-match", known };
    // "4437" for 44.37: a lost decimal point that the known price confirms.
    const digits = String(readValue ?? "").replace(/\D/g, "");
    const restored = digits.length >= 3 ? Number(digits) / 100 : null;
    const suggestion =
      restored !== null && known.find((m) => Math.abs(m - restored) <= MRP_TOLERANCE);
    return suggestion
      ? { status: "differs-from-known", known, suggestion }
      : { status: "differs-from-known", known };
  }

  // The owner's confirmed rows are the only thing that teaches the desk.
  function emptyMemory() {
    return { names: {}, aliases: {} };
  }
  function learn(memory, supplier, readName, confirmedName, mrp) {
    const key = nameKey(confirmedName);
    if (!key) return memory;
    const entry = (memory.names[key] ??= { name: String(confirmedName).trim(), mrps: [] });
    if (Number.isFinite(mrp) && mrp > 0 && !entry.mrps.includes(mrp)) entry.mrps.push(mrp);
    const readKey = nameKey(readName);
    if (readKey && readKey !== key) memory.aliases[`${supplier}|${readKey}`] = entry.name;
    return memory;
  }
  function memoryEntries(memory) {
    return Object.values(memory?.names ?? {}).map((e) => ({ ...e, source: "confirmed" }));
  }

  return {
    nameKey,
    similarity,
    buildIndex,
    matchName,
    mrpStatus,
    emptyMemory,
    learn,
    memoryEntries,
    NEAR_THRESHOLD,
  };
});
