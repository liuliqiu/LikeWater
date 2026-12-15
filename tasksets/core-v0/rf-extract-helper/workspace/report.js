function formatReport(rows) {
  const lines = rows.map((row) => `${row.name.padEnd(10)} | ${String(row.score).padStart(3)}`);
  return lines.join("\n");
}
module.exports = { formatReport };
