const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateTotal } = require("./calculator.js");
test("calculates total with tax", () => {
  assert.equal(
    calculateTotal(
      [
        { price: 10, qty: 2 },
        { price: 5, qty: 1 },
      ],
      0.1,
    ),
    27.5,
  );
});
