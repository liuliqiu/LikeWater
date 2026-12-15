const assert = require("node:assert/strict");
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync("final.json", "utf8"));
assert.equal(data.actionItems.length, 3);
assert.deepEqual(data.actionItems, [
  { task: "Finalize API contract", owner: "Priya" },
  { task: "Write migration script", owner: "Marco" },
  { task: "Draft launch email", owner: "Mei" },
]);
