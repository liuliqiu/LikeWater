const { formatCents } = require("./money.js");
const { lineTotalCents, subtotalCents, taxCents, grandTotalCents } = require("./pricing.js");

function formatTaxRate(taxRateBps) {
  return `${(taxRateBps / 100).toFixed(2)}%`;
}

function buildReport(lines, taxRateBps) {
  const rows = lines.map((line) => {
    const total = lineTotalCents(line);
    return `${line.sku} x${line.qty} @ ${formatCents(line.unitCents)} = ${formatCents(total)}`;
  });
  const subtotal = subtotalCents(lines);
  const tax = taxCents(subtotal, taxRateBps);
  const grandTotal = grandTotalCents(lines, taxRateBps);
  rows.push(`Subtotal: ${formatCents(subtotal)}`);
  rows.push(`Tax (${formatTaxRate(taxRateBps)}): ${formatCents(tax)}`);
  rows.push(`Total: ${formatCents(grandTotal)}`);
  return rows.join("\n");
}

module.exports = { buildReport };
