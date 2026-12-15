const assert = require("node:assert/strict");
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync("final.json", "utf8"));
assert.equal(data.date, "2026-11-03");
assert.equal(data.currency, "USD");
assert.equal(typeof data.total, "number");
assert.deepEqual(Object.keys(data).sort(), [
  "currency",
  "date",
  "invoiceNumber",
  "total",
  "vendor",
]);
