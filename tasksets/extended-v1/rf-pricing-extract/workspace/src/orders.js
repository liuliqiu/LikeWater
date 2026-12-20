const { parseCents } = require("./money.js");

function parseOrderLines(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => {
      const [sku, qtyText, priceText] = line.split(",").map((part) => part.trim());
      if (!sku || qtyText === undefined || priceText === undefined) {
        throw new Error(`invalid order line: ${line}`);
      }
      const qty = Number(qtyText);
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new Error(`invalid quantity: ${qtyText}`);
      }
      return { sku, qty, unitCents: parseCents(priceText) };
    });
}

module.exports = { parseOrderLines };
