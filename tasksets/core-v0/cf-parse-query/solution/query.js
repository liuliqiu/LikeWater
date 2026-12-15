function parseQuery(query) {
  const result = {};
  const cleaned = query.startsWith("?") ? query.slice(1) : query;
  if (!cleaned) return result;
  for (const pair of cleaned.split("&")) {
    if (!pair) continue;
    const [key, value] = pair.split("=");
    result[decodeURIComponent(key.replace(/\+/g, " "))] = decodeURIComponent(
      (value ?? "").replace(/\+/g, " "),
    );
  }
  return result;
}
module.exports = { parseQuery };
