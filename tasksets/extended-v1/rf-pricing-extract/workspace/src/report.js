const { formatCents } = require("./money.js");

function formatTaxRate(taxRateBps) {
  return `${(taxRateBps / 100).toFixed(2)}%`;
}

function buildReport(lines, taxRateBps) {
  const rows = lines.map((line) => {
    const total = line.qty * line.unitCents;
    return `${line.sku} x${line.qty} @ ${formatCents(line.unitCents)} = ${formatCents(total)}`;
  });
  let subtotal = 0;
  for (const line of lines) {
    subtotal += line.qty * line.unitCents;
  }
  const tax = Math.round((subtotal * taxRateBps) / 10000);
  const grandTotal = subtotal + tax;
  rows.push(`Subtotal: ${formatCents(subtotal)}`);
  rows.push(`Tax (${formatTaxRate(taxRateBps)}): ${formatCents(tax)}`);
  rows.push(`Total: ${formatCents(grandTotal)}`);
  return rows.join("\n");
}

module.exports = { buildReport };
