const test = require("node:test");
const assert = require("node:assert/strict");
const { slugify } = require("./slugify.js");
test("basic slug", () => assert.equal(slugify("Hello World"), "hello-world"));
test("collapses whitespace", () => assert.equal(slugify("  Hello   World  "), "hello-world"));
