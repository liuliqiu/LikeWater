const fs = require("node:fs");
const { parseQuery } = require("./parser.js");
const { matchesQuery } = require("./evaluate.js");

function parseArgs(argv) {
  const options = { data: null, jsonArray: false, query: null };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data") {
      options.data = argv[i + 1];
      i += 1;
    } else if (arg === "--json-array") {
      options.jsonArray = true;
    } else {
      rest.push(arg);
    }
  }
  options.query = rest.join(" ");
  return options;
}

function run(argv, stdout = process.stdout) {
  const options = parseArgs(argv);
  if (!options.data || !options.query) {
    throw new Error("usage: qfilter --data <file> [--json-array] <query>");
  }
  const records = JSON.parse(fs.readFileSync(options.data, "utf8"));
  const ast = parseQuery(options.query);
  const matched = records.filter((record) => matchesQuery(ast, record));
  if (options.jsonArray) {
    stdout.write(`${JSON.stringify(matched)}\n`);
  } else {
    for (const record of matched) {
      stdout.write(`${JSON.stringify(record)}\n`);
    }
  }
  return matched;
}

module.exports = { parseArgs, run };
