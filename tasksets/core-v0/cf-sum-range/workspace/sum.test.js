const test = require("node:test");
const assert = require("node:assert/strict");
const { sumRange } = require("./sum.js");
test("sums 1..5 inclusive", () => assert.equal(sumRange(1, 5), 15));
test("single element range", () => assert.equal(sumRange(3, 3), 3));
