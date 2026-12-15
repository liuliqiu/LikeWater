const assert = require("node:assert/strict");
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync("final.json", "utf8"));
assert.deepEqual(data.uniqueCities, [...data.uniqueCities].sort());
assert.ok(!data.uniqueCities.includes(""));
assert.ok(data.activeIds.every((id) => Number.isInteger(id)));
