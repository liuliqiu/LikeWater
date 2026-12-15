const test = require("node:test");
const assert = require("node:assert/strict");
const mod = require("./validate.js");
test("hidden: helper behavior and composition", () => {
  assert.equal(mod.validateName({ name: "Al" }), true);
  assert.equal(mod.validateName({ name: " A " }), false);
  assert.equal(mod.validateEmail({ email: "a@b.co" }), true);
  assert.equal(mod.validateEmail({ email: "a@b" }), false);
  assert.equal(mod.validateAge({ age: 150 }), true);
  assert.equal(mod.validateAge({ age: 151 }), false);
  assert.equal(mod.validateAge({ age: 3.5 }), false);
  assert.deepEqual(mod.validateUser({ name: "Ok", email: "x@y.z", age: 0 }), []);
  assert.ok(mod.validateUser.toString().includes("validateName"));
});
