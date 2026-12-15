function uniquePreserveOrder(items) {
  const out = [];
  for (const item of items) {
    if (!out.includes(item)) out.push(item);
  }
  return out.reverse();
}
module.exports = { uniquePreserveOrder };
