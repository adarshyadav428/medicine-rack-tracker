// Read-only view of the shop inventory: names and MRPs only, fetched once per
// page load. Purchases never write to inventory from here. If the owner is not
// signed in, or the request fails for any reason, the desk works as it did
// before and simply knows fewer names.
let pending;

function entriesFrom(items) {
  const byName = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const name = String(item?.medicineName ?? "").trim();
    if (!name) continue;
    const entry = byName.get(name) ?? { name, mrps: [], source: "inventory" };
    const mrp = Number(item.mrp);
    if (Number.isFinite(mrp) && mrp > 0 && !entry.mrps.includes(mrp))
      entry.mrps.push(mrp);
    byName.set(name, entry);
  }
  return [...byName.values()];
}

export function loadInventory(fetchImpl = globalThis.fetch) {
  pending ??= (async () => {
    try {
      const response = await fetchImpl("/api/medicines", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) return { available: false, entries: [] };
      const payload = await response.json();
      return { available: true, entries: entriesFrom(payload?.items) };
    } catch {
      return { available: false, entries: [] };
    }
  })();
  return pending;
}

export function resetInventoryForTests() {
  pending = undefined;
}
export { entriesFrom };
