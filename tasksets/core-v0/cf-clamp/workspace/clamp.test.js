const test = require("node:test");
const assert = require("node:assert/strict");
const { clamp } = require("./clamp.js");
test("returns min for low values", () => assert.equal(clamp(-5, 0, 10), 0));
test("returns max for high values", () => assert.equal(clamp(15, 0, 10), 10));
test("keeps in-range values", () => assert.equal(clamp(5, 0, 10), 5));
