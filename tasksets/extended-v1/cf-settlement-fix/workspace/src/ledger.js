// Minimal in-memory ledger: balances are stored in integer cents per account.

class Ledger {
  constructor() {
    this.balances = new Map();
  }

  balanceOf(account) {
    return this.balances.get(account) ?? 0;
  }

  applyCharge(account, amountCents) {
    this.balances.set(account, this.balanceOf(account) + amountCents);
  }

  applyRefund(account, amountCents) {
    this.balances.set(account, this.balanceOf(account) - amountCents);
  }

  snapshot() {
    const out = {};
    for (const account of [...this.balances.keys()].sort()) {
      out[account] = this.balances.get(account);
    }
    return out;
  }
}

module.exports = { Ledger };
