#!/usr/bin/env node
const { run } = require("../src/cli.js");

try {
  run(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
