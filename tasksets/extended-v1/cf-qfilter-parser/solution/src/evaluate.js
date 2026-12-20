// AST evaluation over a single record.
// Values are compared according to README semantics: strings with =/!= only,
// numbers numerically, booleans with =/!=.

function compare(field, op, expected, actual) {
  if (actual === undefined) return false;
  if (typeof actual === "string") {
    if (op === "=") return actual === expected;
    if (op === "!=") return actual !== expected;
    throw new Error(`unsupported operator ${op} for string field ${field}`);
  }
  if (typeof actual === "number") {
    const rhs = typeof expected === "number" ? expected : Number(expected);
    if (op === "=") return actual === rhs;
    if (op === "!=") return actual !== rhs;
    if (op === ">") return actual > rhs;
    if (op === ">=") return actual >= rhs;
    if (op === "<") return actual < rhs;
    if (op === "<=") return actual <= rhs;
    return false;
  }
  if (typeof actual === "boolean") {
    if (op === "=") return actual === expected;
    if (op === "!=") return actual !== expected;
    throw new Error(`unsupported operator ${op} for boolean field ${field}`);
  }
  return false;
}

function matchesCondition(condition, record) {
  return compare(condition.field, condition.op, condition.value, record[condition.field]);
}

function matchesQuery(ast, record) {
  return ast.clauses.some((clause) =>
    clause.conditions.every((condition) => matchesCondition(condition, record)),
  );
}

module.exports = { matchesQuery, matchesCondition, compare };
