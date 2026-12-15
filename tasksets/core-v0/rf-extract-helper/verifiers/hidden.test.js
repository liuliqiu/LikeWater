const test = require("node:test");
const assert = require("node:assert/strict");
const mod = require("./report.js");
test("hidden: formatRow helper and reuse", () => {
  assert.equal(mod.formatRow({ name: "Cy", score: 7 }), "Cy         |   7");
  assert.ok(mod.formatReport.toString().includes("formatRow"));
  assert.equal(mod.formatReport([]), "");
});
