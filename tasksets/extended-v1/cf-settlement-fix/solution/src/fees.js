// Fee schedule for payment settlement.
//
// A tier applies when the charge amount is less than or equal to its upToCents
// threshold. The fee is fixedCents + round(amountCents * rateBps / 10000), capped
// at capCents. Zero-amount charges incur no fee.

const TIERS = [
  { name: "standard", upToCents: 5000, rateBps: 290, fixedCents: 30, capCents: 500 },
  { name: "plus", upToCents: 50000, rateBps: 250, fixedCents: 25, capCents: 1000 },
  { name: "volume", upToCents: null, rateBps: 190, fixedCents: 20, capCents: 2000 },
];

function tierFor(amountCents) {
  for (const tier of TIERS) {
    if (tier.upToCents === null || amountCents <= tier.upToCents) {
      return tier;
    }
  }
  return TIERS[TIERS.length - 1];
}

function feeFor(amountCents) {
  if (amountCents <= 0) return 0;
  const tier = tierFor(amountCents);
  const variable = Math.round((amountCents * tier.rateBps) / 10000);
  const fee = tier.fixedCents + variable;
  return Math.min(fee, tier.capCents);
}

module.exports = { TIERS, tierFor, feeFor };
