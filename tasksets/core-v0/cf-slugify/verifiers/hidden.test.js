const test = require("node:test");
const assert = require("node:assert/strict");
const { slugify } = require("./slugify.js");
test("hidden: punctuation and edges", () => {
  assert.equal(slugify("Hello, World!!"), "hello-world");
  assert.equal(slugify("  --Already  Sluggish-- "), "already-sluggish");
  assert.equal(slugify("A_B C"), "a-b-c");
});
