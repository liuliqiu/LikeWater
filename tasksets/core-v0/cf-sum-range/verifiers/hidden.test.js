const test = require("node:test");
const assert = require("node:assert/strict");
const { sumRange } = require("./sum.js");
test("hidden: negative and zero ranges", () => {
  assert.equal(sumRange(-2, 2), 0);
  assert.equal(sumRange(0, 0), 0);
  assert.equal(sumRange(10, 12), 33);
});
