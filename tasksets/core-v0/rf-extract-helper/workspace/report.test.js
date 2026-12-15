const test = require("node:test");
const assert = require("node:assert/strict");
const mod = require("./report.js");
test("formatReport keeps output", () => {
  assert.equal(
    mod.formatReport([
      { name: "Ada", score: 95 },
      { name: "Ben", score: 80 },
    ]),
    "Ada        |  95\nBen        |  80",
  );
});
test("formatRow is exported", () => {
  assert.equal(typeof mod.formatRow, "function");
});
