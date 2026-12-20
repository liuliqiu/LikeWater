// Query parser. Grammar documented in README.md.
// parseQuery(text) -> AST:
//   { type: "or", clauses: [ { type: "and", conditions: [Condition, ...] }, ... ] }
//   Condition: { field, op, value } where op is "=", "!=", ">", ">=", "<", "<="

const OPS = ["!=", ">=", "<=", "=", ">", "<"];

function parseValue(raw) {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return raw.slice(1, -1);
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  const num = Number(raw);
  if (!Number.isNaN(num)) return num;
  throw new Error(`invalid value: ${raw}`);
}

function parseCondition(text) {
  for (const op of OPS) {
    const idx = text.indexOf(op);
    if (idx > 0) {
      const field = text.slice(0, idx).trim();
      const valueText = text.slice(idx + op.length).trim();
      if (!field) throw new Error(`missing field in condition: ${text}`);
      return { field, op, value: parseValue(valueText) };
    }
  }
  throw new Error(`invalid condition: ${text}`);
}

function parseQuery(text) {
  const trimmed = String(text).trim();
  if (!trimmed) throw new Error("empty query");
  // Split OR clauses first (lowest precedence), then AND within each clause.
  const orParts = trimmed.split(/\s+OR\s+/i);
  const clauses = orParts.map((orPart) => {
    const andParts = orPart.split(/\s+AND\s+/i);
    return { type: "and", conditions: andParts.map(parseCondition) };
  });
  return { type: "or", clauses };
}

module.exports = { parseQuery, parseValue, parseCondition };
