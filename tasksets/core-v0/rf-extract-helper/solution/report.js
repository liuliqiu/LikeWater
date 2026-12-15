function formatRow(row) {
  return `${row.name.padEnd(10)} | ${String(row.score).padStart(3)}`;
}
function formatReport(rows) {
  return rows.map((row) => formatRow(row)).join("\n");
}
module.exports = { formatRow, formatReport };
