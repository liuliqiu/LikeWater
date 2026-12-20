const { feeFor } = require("./fees.js");
const { Ledger } = require("./ledger.js");

/**
 * Settle a batch of transactions.
 *
 * Transactions: { id, type: "charge" | "refund", account, amountCents }
 * - Duplicate transaction ids are ignored after the first occurrence (idempotent replay).
 * - Charges add to the account balance and incur a fee from feeFor(amountCents).
 * - Refunds subtract from the account balance and never incur a fee.
 * - Unknown types or non-integer/non-positive amounts throw an Error.
 *
 * Returns { balances, totalFeesCents, feesByAccount, transactionCount } where
 * feesByAccount only includes accounts with a positive total fee.
 */
function settleBatch(transactions) {
  const ledger = new Ledger();
  const seen = new Set();
  const feesByAccount = {};
  let totalFeesCents = 0;
  let transactionCount = 0;

  for (const tx of transactions) {
    if (seen.has(tx.id)) continue;
    if (!Number.isInteger(tx.amountCents) || tx.amountCents <= 0) {
      throw new Error(`invalid amount: ${tx.amountCents}`);
    }
    let fee = 0;
    if (tx.type === "charge") {
      ledger.applyCharge(tx.account, tx.amountCents);
      fee = feeFor(tx.amountCents);
    } else if (tx.type === "refund") {
      ledger.applyRefund(tx.account, tx.amountCents);
    } else {
      throw new Error(`unsupported transaction type: ${tx.type}`);
    }
    seen.add(tx.id);
    totalFeesCents += fee;
    if (fee > 0) {
      feesByAccount[tx.account] = (feesByAccount[tx.account] ?? 0) + fee;
    }
    transactionCount += 1;
  }

  return {
    balances: ledger.snapshot(),
    totalFeesCents,
    feesByAccount,
    transactionCount,
  };
}

module.exports = { settleBatch };
