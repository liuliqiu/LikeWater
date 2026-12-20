const test = require("node:test");
const assert = require("node:assert/strict");
const { feeFor, tierFor } = require("./src/fees.js");
const { settleBatch } = require("./src/settle.js");

test("hidden: tier boundaries and caps", () => {
  assert.equal(tierFor(50000).name, "plus");
  assert.equal(tierFor(50001).name, "volume");
  // standard cap: 30 + round(4000 * 290 / 10000) = 30 + 116 = 146 (< 500)
  assert.equal(feeFor(4000), 146);
  // plus tier: 25 + round(20000 * 250 / 10000) = 25 + 500 = 525
  assert.equal(feeFor(20000), 525);
  // volume tier cap: 20 + round(200000 * 190 / 10000) = 20 + 3800 -> capped at 2000
  assert.equal(feeFor(200000), 2000);
  assert.equal(feeFor(1), 30); // 30 + round(0.029) = 30
  assert.equal(feeFor(0), 0);
});

test("hidden: refunds are free and duplicates are idempotent", () => {
  const result = settleBatch([
    { id: "r1", type: "refund", account: "acme", amountCents: 500 },
    { id: "r1", type: "refund", account: "acme", amountCents: 500 },
    { id: "c1", type: "charge", account: "beta", amountCents: 20000 },
    { id: "c2", type: "charge", account: "beta", amountCents: 1000 },
    { id: "c2", type: "charge", account: "beta", amountCents: 1000 },
  ]);
  assert.deepEqual(result.balances, { acme: -500, beta: 21000 });
  assert.equal(result.transactionCount, 3);
  assert.equal(result.totalFeesCents, 525 + 59);
  assert.deepEqual(result.feesByAccount, { beta: 584 });
});

test("hidden: invalid input throws and mixed accounts track fees", () => {
  assert.throws(() => settleBatch([{ id: "x", type: "charge", account: "a", amountCents: 0 }]));
  assert.throws(() => settleBatch([{ id: "y", type: "charge", account: "a", amountCents: 1.5 }]));
  assert.throws(() => settleBatch([{ id: "z", type: "transfer", account: "a", amountCents: 100 }]));
  const result = settleBatch([
    { id: "p1", type: "charge", account: "one", amountCents: 100 },
    { id: "p2", type: "charge", account: "two", amountCents: 100 },
    { id: "p3", type: "refund", account: "one", amountCents: 100 },
  ]);
  assert.equal(result.totalFeesCents, 66);
  assert.deepEqual(result.feesByAccount, { one: 33, two: 33 });
  assert.deepEqual(result.balances, { one: 0, two: 100 });
});
