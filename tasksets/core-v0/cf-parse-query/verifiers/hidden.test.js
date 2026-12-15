const test = require("node:test");
const assert = require("node:assert/strict");
const { parseQuery } = require("./query.js");
test("hidden: plus signs, flags, empty input", () => {
  assert.deepEqual(parseQuery("q=hello+world&flag"), { q: "hello world", flag: "" });
  assert.deepEqual(parseQuery("a=1&b=%2Fpath%3Fx%3D1"), { a: "1", b: "/path?x=1" });
  assert.deepEqual(parseQuery(""), {});
});
