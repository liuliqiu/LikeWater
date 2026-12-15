const test = require("node:test");
const assert = require("node:assert/strict");
const { clamp } = require("./clamp.js");
test("hidden: boundaries and negative bounds", () => {
  assert.equal(clamp(0, 0, 10), 0);
  assert.equal(clamp(10, 0, 10), 10);
  assert.equal(clamp(-7, -5, -1), -5);
  assert.equal(clamp(0, -5, -1), -1);
});
