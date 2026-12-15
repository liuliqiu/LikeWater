const assert = require("node:assert/strict");
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync("final.json", "utf8"));
assert.deepEqual(data.uniqueErrorMessages, ["failed to connect db host=db1"]);
assert.equal(data.topLevel, "INFO");
assert.equal(data.infoCount + data.warnCount + data.errorCount, 7);
