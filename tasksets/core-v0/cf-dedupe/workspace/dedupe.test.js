const test = require("node:test");
const assert = require("node:assert/strict");
const { uniquePreserveOrder } = require("./dedupe.js");
test("dedupes and keeps first-seen order", () => {
  assert.deepEqual(uniquePreserveOrder([1, 2, 1, 3, 2]), [1, 2, 3]);
});
