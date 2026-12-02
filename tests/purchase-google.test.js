const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  vm = require("node:vm");
(async () => {
  const module = await import(
    "data:text/javascript;base64," +
      Buffer.from(
        fs.readFileSync(require.resolve("../purchase-google.js")),
      ).toString("base64")
  );
  const sheets = new Map();
  function sheet() {
    const s = {
      rows: [],
      getLastRow: () => s.rows.length,
      getDataRange: () => ({ getValues: () => s.rows.map((r) => [...r]) }),
      getMaxRows: () => 1000,
      getMaxColumns: () => 40,
      setFrozenRows() {},
      hideColumns() {},
      getRange: (r, c, h, w) => {
        const range = {
          setNumberFormat: () => range,
          setBackground: () => range,
          setFontWeight: () => range,
          clearContent: () => s.rows.splice(r - 1, h),
          setValues: (values) => {
            values.forEach((row, i) => (s.rows[r - 1 + i] = [...row]));
            return range;
          },
        };
        return range;
      },
    };
    return s;
  }
  const context = {
    ContentService: {
      MimeType: { JSON: "json" },
      createTextOutput: (text) => ({
        text,
        setMimeType() {
          return this;
        },
      }),
    },
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName: (n) => sheets.get(n),
        insertSheet: (n) => {
          const s = sheet();
          sheets.set(n, s);
          return s;
        },
      }),
      flush() {},
    },
    LockService: {
      getScriptLock: () => ({
        waitLock() {},
        hasLock: () => true,
        releaseLock() {},
      }),
    },
  };
  vm.createContext(context);
  vm.runInContext(module.connectionScript("test-key"), context);
  const tables = Object.fromEntries(
    ["Verified purchases", "Needs checking", "Invoice record"].map((n) => [
      n,
      [
        ["Name", "Batch"],
        ["=UNTRUSTED()", "00123"],
      ],
    ]),
  );
  const send = (id, key = "test-key") =>
    JSON.parse(
      context.doPost({
        postData: { contents: JSON.stringify({ key, invoiceId: id, tables }) },
      }).text,
    );
  assert.equal(send("one", "wrong").ok, false);
  assert.equal(sheets.size, 0);
  assert.equal(send("one").ok, true);
  assert.equal(send("two").ok, true);
  assert.equal(send("one").ok, true);
  for (const s of sheets.values()) {
    assert.equal(s.rows.length, 3);
    assert.equal(s.rows.filter((r) => r[0] === "one").length, 1);
    assert.equal(s.rows[1][1], "'=UNTRUSTED()");
    assert.equal(s.rows[1][2], "00123");
  }
  console.log(
    "PASS Google connection rejects wrong key, retains other invoices, updates without duplicate bills, preserves batch strings, prevents formula injection",
  );
  const original = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ ok: true, invoiceId: "one" }),
  });
  await module.saveGoogle(
    {
      endpoint: "https://script.google.com/macros/s/test/exec",
      key: "test-key",
    },
    "one",
    tables,
  );
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ ok: false, error: "Permission denied" }),
  });
  await assert.rejects(
    () =>
      module.saveGoogle(
        {
          endpoint: "https://script.google.com/macros/s/test/exec",
          key: "test-key",
        },
        "one",
        tables,
      ),
    /Permission denied/,
  );
  global.fetch = original;
  console.log(
    "PASS Google save requires an explicit matching confirmation; failure is never reported as saved",
  );
})().catch((e) => {
  console.error("FAIL Google integration", e);
  process.exitCode = 1;
});
