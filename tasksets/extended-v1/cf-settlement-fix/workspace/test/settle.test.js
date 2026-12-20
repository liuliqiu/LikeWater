const test = require("node:test");
const assert = require("node:assert/strict");
const { feeFor, tierFor } = require("../src/fees.js");
const { settleBatch } = require("../src/settle.js");

test("tier boundary at 5000 cents stays in standard", () => {
  assert.equal(tierFor(5000).name, "standard");
  assert.equal(tierFor(5001).name, "plus");
  assert.equal(feeFor(5000), 175); // 30 + round(5000 * 290 / 10000) = 30 + 145
});

test("fees round to nearest cent", () => {
  assert.equal(feeFor(334), 40); // 30 + round(9.686) = 40
  assert.equal(feeFor(100), 33); // 30 + round(2.9) = 33
});

test("zero charges and refunds are free", () => {
  assert.equal(feeFor(0), 0);
  const result = settleBatch([
    { id: "t1", type: "charge", account: "acme", amountCents: 1000 },
    { id: "t2", type: "refund", account: "acme", amountCents: 400 },
  ]);
  assert.deepEqual(result.balances, { acme: 600 });
  assert.equal(result.totalFeesCents, 59); // 30 + round(29) = 59, refund free
  assert.equal(result.feesByAccount.acme, 59);
  assert.equal(result.transactionCount, 2);
});

test("duplicate transaction ids are ignored", () => {
  const result = settleBatch([
    { id: "a", type: "charge", account: "acme", amountCents: 1000 },
    { id: "a", type: "charge", account: "acme", amountCents: 1000 },
  ]);
  assert.equal(result.balances.acme, 1000);
  assert.equal(result.transactionCount, 1);
});
