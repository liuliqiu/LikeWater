const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { parseQuery } = require("./src/parser.js");
const { matchesQuery } = require("./src/evaluate.js");

test("hidden: quoted values may contain AND/OR keywords and quotes", () => {
  const ast = parseQuery('customer = "Ada Lovelace" OR customer = "Grace AND Hopper"');
  assert.equal(ast.clauses.length, 2);
  assert.deepEqual(ast.clauses[0].conditions[0].value, "Ada Lovelace");
  assert.deepEqual(ast.clauses[1].conditions[0].value, "Grace AND Hopper");
  assert.equal(matchesQuery(ast, { customer: "Ada Lovelace" }), true);
  assert.equal(matchesQuery(ast, { customer: "Grace AND Hopper" }), true);
  assert.equal(matchesQuery(ast, { customer: "Grace Hopper" }), false);
});

test("hidden: numbers, decimals and booleans", () => {
  assert.equal(matchesQuery(parseQuery("total < 100"), { total: 95.5 }), true);
  assert.equal(matchesQuery(parseQuery("total < 100"), { total: 100 }), false);
  assert.equal(matchesQuery(parseQuery("total > 99.5"), { total: 100 }), true);
  assert.equal(matchesQuery(parseQuery("total = 100"), { total: 100 }), true);
  assert.equal(matchesQuery(parseQuery("total != 100"), { total: 100 }), false);
  assert.equal(matchesQuery(parseQuery("active = true"), { active: true }), true);
  assert.equal(matchesQuery(parseQuery("active = false"), { active: true }), false);
  assert.equal(matchesQuery(parseQuery("missing != 3"), {}), false);
});

test("hidden: CLI output (lines and --json-array) matches README", () => {
  const bin = path.join("bin", "qfilter.js");
  const lines = execFileSync(
    process.execPath,
    [bin, "--data", "data/orders.json", 'region = "eu" AND total > 100'],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).id);
  assert.deepEqual(lines, ["O-1"]);
  const arrayOut = execFileSync(
    process.execPath,
    [bin, "--data", "data/orders.json", "--json-array", 'status = "paid" OR priority > 3'],
    { encoding: "utf8" },
  );
  const records = JSON.parse(arrayOut);
  assert.deepEqual(
    records.map((r) => r.id),
    ["O-1", "O-3", "O-4", "O-5"],
  );
  // records preserve original field order
  assert.deepEqual(Object.keys(records[0]), [
    "id",
    "customer",
    "status",
    "total",
    "region",
    "priority",
  ]);
});
