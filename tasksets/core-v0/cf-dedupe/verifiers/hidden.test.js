const test = require("node:test");
const assert = require("node:assert/strict");
const { uniquePreserveOrder } = require("./dedupe.js");
test("hidden: strings and empty input", () => {
  assert.deepEqual(uniquePreserveOrder(["b", "a", "b", "c", "a"]), ["b", "a", "c"]);
  assert.deepEqual(uniquePreserveOrder([]), []);
  assert.deepEqual(uniquePreserveOrder(["x"]), ["x"]);
});
