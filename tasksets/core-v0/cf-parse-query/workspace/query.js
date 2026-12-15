function parseQuery(query) {
  const result = {};
  const pairs = query.split("&");
  for (const pair of pairs) {
    const [key, value] = pair.split("=");
    result[key] = value ?? "";
  }
  return result;
}
module.exports = { parseQuery };
