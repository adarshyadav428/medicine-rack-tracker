const assert = require("node:assert/strict");
const fs = require("node:fs");
const N = require("../purchase-names");
const C = require("../purchase-core");
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log("PASS " + name))
    .catch((e) => {
      console.error("FAIL " + name, e);
      process.exitCode = 1;
    });
}
const shop = N.buildIndex([
  { name: "LEVOSIZ-5MG", mrps: [247.28], source: "inventory" },
  { name: "Liv 52 Tab", mrps: [120, 125], source: "inventory" },
  { name: "GLIMESTAR M2 TAB", mrps: [190], source: "inventory" },
  { name: "GLIMESTAR M1 TAB", mrps: [150], source: "inventory" },
]);

async function main() {
  await test("a name is known only on an exact match ignoring spacing, case and marks", () => {
    assert.equal(N.matchName("levosiz 5 mg", shop).status, "known");
    assert.equal(N.matchName("LIV-52 TAB <N/R>", shop).status, "known");
    assert.equal(N.matchName("", shop).status, "unknown");
    assert.equal(N.matchName("ZZZ UNSEEN SYRUP", shop).status, "unknown");
  });
  await test("a similar name is a suggestion, never known, and flags a strength change", () => {
    const m = N.matchName("LEVOSIZ-SMG", shop);
    assert.equal(m.status, "near");
    assert.equal(m.entry.name, "LEVOSIZ-5MG");
    assert.equal(m.strengthDiffers, true);
    const junk = N.matchName("GLIMESTAR M2 TAR”", shop);
    assert.equal(junk.status, "near");
    assert.equal(junk.entry.name, "GLIMESTAR M2 TAB");
    assert.equal(junk.strengthDiffers, false);
  });
  await test("the MRP is compared with what the shop already knows", () => {
    const known = shop.byKey.get(N.nameKey("Liv 52 Tab")).mrps;
    assert.equal(N.mrpStatus("125.00", known, C.number).status, "known-match");
    const differs = N.mrpStatus("130", known, C.number);
    assert.equal(differs.status, "differs-from-known");
    assert.deepEqual(differs.known, [120, 125]);
    assert.equal(N.mrpStatus("130", [], C.number).status, "unknown");
    const lost = N.mrpStatus("12500", known, C.number);
    assert.equal(lost.status, "differs-from-known");
    assert.equal(lost.suggestion, 125);
    assert.equal(N.mrpStatus("12.5.”", known, C.number).status, "differs-from-known");
  });
  await test("only the owner's confirmed rows teach the desk", () => {
    const memory = N.emptyMemory();
    N.learn(memory, "VIMAL MEDICALS", "OUTLET DROP JR", "OUTLET DROP", 95);
    const index = N.buildIndex([...shop.list, ...N.memoryEntries(memory)]);
    const again = N.matchName("OUTLET DROP JR", index, memory.aliases, "VIMAL MEDICALS");
    assert.equal(again.status, "known");
    assert.deepEqual(again.entry.mrps, [95]);
    // The same misread from another supplier is not trusted as an alias.
    assert.equal(N.matchName("OUTLET DROP JR", index, memory.aliases, "OTHER").status, "near");
  });
  const source = fs.readFileSync(require.resolve("../purchase-inventory.js"), "utf8");
  const load = async () =>
    import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}#${Math.random()}`);
  await test("inventory is read once with a GET and only names and MRPs are kept", async () => {
    const { loadInventory } = await load();
    const calls = [];
    const fake = async (url, options) => {
      calls.push([url, options]);
      return {
        ok: true,
        json: async () => ({
          items: [
            { medicineName: "Liv 52 Tab", mrp: 120, purchasePrice: 80 },
            { medicineName: "Liv 52 Tab", mrp: 125 },
            { medicineName: " ", mrp: 9 },
          ],
        }),
      };
    };
    const first = await loadInventory(fake);
    await loadInventory(fake);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "/api/medicines");
    assert.equal(calls[0][1].method, "GET");
    assert.deepEqual(first, {
      available: true,
      entries: [{ name: "Liv 52 Tab", mrps: [120, 125], source: "inventory" }],
    });
  });
  for (const [label, fake] of [
    ["signed out", async () => ({ ok: false, status: 401 })],
    ["offline", async () => Promise.reject(new TypeError("Failed to fetch"))],
    ["bad body", async () => ({ ok: true, json: async () => Promise.reject(new Error("x")) })],
  ])
    await test(`inventory unavailable (${label}) is silent and empty`, async () => {
      const { loadInventory } = await load();
      assert.deepEqual(await loadInventory(fake), { available: false, entries: [] });
    });
}
main();
