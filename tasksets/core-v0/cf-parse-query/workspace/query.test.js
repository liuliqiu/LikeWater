const test = require("node:test");
const assert = require("node:assert/strict");
const { parseQuery } = require("./query.js");
test("parses leading question mark and decodes values", () => {
  assert.deepEqual(parseQuery("?name=Ada%20Lovelace&year=1842"), {
    name: "Ada Lovelace",
    year: "1842",
  });
});
