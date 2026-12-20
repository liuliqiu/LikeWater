function parseCents(text) {
  const match = String(text)
    .trim()
    .match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) throw new Error(`invalid amount: ${text}`);
  const whole = Number(match[1]);
  const fraction = (match[2] ?? "").padEnd(2, "0");
  return whole * 100 + Number(fraction || "0");
}

function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const fraction = String(abs % 100).padStart(2, "0");
  return `${sign}$${whole}.${fraction}`;
}

module.exports = { parseCents, formatCents };
