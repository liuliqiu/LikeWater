const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parseOrderLines } = require("./src/orders.js");
const { buildReport } = require("./src/report.js");
const pricing = require("./src/pricing.js");

test("hidden: pricing rounding and empty inputs", () => {
  assert.equal(pricing.subtotalCents([]), 0);
  assert.equal(pricing.taxCents(0, 825), 0);
  assert.equal(pricing.taxCents(333, 825), 27);
  assert.equal(pricing.taxCents(334, 825), 28);
  assert.equal(pricing.grandTotalCents([], 2000), 0);
});

test("hidden: pricing works on multi-line orders", () => {
  const lines = parseOrderLines("# comment\nbook,3,12.99\npen,10,0.50\n");
  assert.deepEqual(
    lines.map((line) => pricing.lineTotalCents(line)),
    [3897, 500],
  );
  assert.equal(pricing.subtotalCents(lines), 4397);
  assert.equal(pricing.grandTotalCents(lines, 500), 4617);
  const report = buildReport(lines, 500);
  assert.ok(report.includes("Subtotal: $43.97"));
  assert.ok(report.includes("Tax (5.00%): $2.20"));
  assert.ok(report.includes("Total: $46.17"));
});

test("hidden: report.js imports and reuses src/pricing", () => {
  const source = fs.readFileSync(path.join("src", "report.js"), "utf8");
  assert.match(source, /require\(["']\.\/pricing(?:\.js)?["']\)/);
  assert.ok(source.includes("subtotalCents"));
  assert.ok(source.includes("taxCents"));
  assert.ok(!source.includes("line.qty * line.unitCents"));
});
