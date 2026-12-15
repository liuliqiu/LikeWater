const test = require("node:test");
const assert = require("node:assert/strict");
const mod = require("./validate.js");
test("validateUser keeps behavior", () => {
  assert.deepEqual(mod.validateUser({ name: "Ada", email: "ada@example.com", age: 36 }), []);
  assert.deepEqual(mod.validateUser({ name: "A", email: "bad", age: 200 }), [
    "name",
    "email",
    "age",
  ]);
});
test("new helper exports exist", () => {
  assert.equal(typeof mod.validateName, "function");
  assert.equal(typeof mod.validateEmail, "function");
  assert.equal(typeof mod.validateAge, "function");
});
