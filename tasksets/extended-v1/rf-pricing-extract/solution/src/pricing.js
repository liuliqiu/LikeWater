function lineTotalCents(line) {
  return line.qty * line.unitCents;
}

function subtotalCents(lines) {
  let total = 0;
  for (const line of lines) {
    total += lineTotalCents(line);
  }
  return total;
}

function taxCents(subtotal, taxRateBps) {
  return Math.round((subtotal * taxRateBps) / 10000);
}

function grandTotalCents(lines, taxRateBps) {
  const subtotal = subtotalCents(lines);
  return subtotal + taxCents(subtotal, taxRateBps);
}

module.exports = { lineTotalCents, subtotalCents, taxCents, grandTotalCents };
