const test = require("node:test");
const assert = require("node:assert/strict");
const mod = require("./calculator.js");
test("hidden: export rename and behavior", () => {
  assert.equal(typeof mod.calculateTotal, "function");
  assert.equal(mod.calc, undefined);
  assert.equal(mod.calculateTotal([{ price: 3.33, qty: 3 }], 0.05), 10.49);
  assert.equal(mod.calculateTotal([], 0.2), 0);
});
