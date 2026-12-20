const test = require("node:test");
const assert = require("node:assert/strict");
const { parseQuery } = require("../src/parser.js");
const { matchesQuery } = require("../src/evaluate.js");
const { run } = require("../src/cli.js");
const { Writable } = require("node:stream");

test("parses quoted string with spaces", () => {
  const ast = parseQuery('customer = "Ada Lovelace"');
  assert.equal(ast.clauses.length, 1);
  assert.equal(ast.clauses[0].conditions.length, 1);
  const condition = ast.clauses[0].conditions[0];
  assert.deepEqual(condition, { field: "customer", op: "=", value: "Ada Lovelace" });
});

test("AND binds tighter than OR", () => {
  const ast = parseQuery('region = "eu" OR status = "paid" AND priority >= 3');
  assert.equal(ast.clauses.length, 2);
  assert.equal(ast.clauses[0].conditions.length, 1);
  assert.equal(ast.clauses[1].conditions.length, 2);
});

test("numeric comparisons are numeric, not lexicographic", () => {
  const ast = parseQuery("total >= 100");
  assert.equal(matchesQuery(ast, { total: 40 }), false);
  assert.equal(matchesQuery(ast, { total: 100 }), true);
  assert.equal(matchesQuery(ast, { total: 1000 }), true);
});

test("CLI filters orders", () => {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  run(["--data", "data/orders.json", 'status = "paid" AND total >= 100'], stream);
  const ids = chunks
    .join("")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).id);
  assert.deepEqual(ids, ["O-1", "O-4"]);
});
