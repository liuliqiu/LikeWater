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
  if (raw !== "" && !Number.isNaN(num)) return num;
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

/** Split on a keyword (AND/OR) only when it appears outside double quotes. */
function splitKeyword(text, keyword) {
  const parts = [];
  let current = "";
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      i += 1;
      continue;
    }
    if (!inQuotes) {
      const beforeOk = i === 0 || /\s/.test(text[i - 1]);
      const afterIdx = i + keyword.length;
      const afterOk = afterIdx >= text.length || /\s/.test(text[afterIdx]);
      if (beforeOk && afterOk && text.slice(i, afterIdx).toUpperCase() === keyword) {
        parts.push(current.trim());
        current = "";
        i = afterIdx;
        continue;
      }
    }
    current += ch;
    i += 1;
  }
  parts.push(current.trim());
  return parts.filter((part) => part.length > 0);
}

function parseQuery(text) {
  const trimmed = String(text).trim();
  if (!trimmed) throw new Error("empty query");
  // Split OR clauses first (lowest precedence), then AND within each clause.
  const orParts = splitKeyword(trimmed, "OR");
  const clauses = orParts.map((orPart) => {
    const andParts = splitKeyword(orPart, "AND");
    return { type: "and", conditions: andParts.map(parseCondition) };
  });
  return { type: "or", clauses };
}

module.exports = { parseQuery, parseValue, parseCondition };
