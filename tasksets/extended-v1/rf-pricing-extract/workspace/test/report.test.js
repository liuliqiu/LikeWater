const test = require("node:test");
const assert = require("node:assert/strict");
const { parseOrderLines } = require("../src/orders.js");
const { buildReport } = require("../src/report.js");

test("buildReport renders existing invoice format", () => {
  const lines = parseOrderLines("widget,2,3.50\nbolt,1,0.75\n");
  assert.equal(
    buildReport(lines, 825),
    [
      "widget x2 @ $3.50 = $7.00",
      "bolt x1 @ $0.75 = $0.75",
      "Subtotal: $7.75",
      "Tax (8.25%): $0.64",
      "Total: $8.39",
    ].join("\n"),
  );
});
