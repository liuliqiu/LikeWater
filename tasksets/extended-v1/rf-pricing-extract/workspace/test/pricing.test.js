const test = require("node:test");
const assert = require("node:assert/strict");
const pricing = require("../src/pricing.js");

test("pricing module exposes the extracted helpers", () => {
  assert.equal(typeof pricing.lineTotalCents, "function");
  assert.equal(typeof pricing.subtotalCents, "function");
  assert.equal(typeof pricing.taxCents, "function");
  assert.equal(typeof pricing.grandTotalCents, "function");
});

test("pricing computes totals from parsed lines", () => {
  const lines = [
    { sku: "a", qty: 2, unitCents: 350 },
    { sku: "b", qty: 1, unitCents: 75 },
  ];
  assert.equal(pricing.lineTotalCents(lines[0]), 700);
  assert.equal(pricing.subtotalCents(lines), 775);
  assert.equal(pricing.taxCents(775, 825), 64);
  assert.equal(pricing.grandTotalCents(lines, 825), 839);
});
