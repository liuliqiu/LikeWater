# Inventory audit tool

`scripts/audit.py` reads an inventory CSV and a JSONL transaction stream and produces
`out/audit.json`.

## Inputs

- `data/inventory.csv`: header `sku,warehouse,on_hand,reorder_point,unit_cost`.
- `data/transactions.jsonl`: one JSON object per line with `type`, `sku`, `qty`:
  - `receive`: add `qty` to `on_hand`
  - `ship`: subtract `qty` from `on_hand`, clamped at 0
  - `adjust`: set `on_hand` to `qty` (absolute stock count)
  - Transactions for unknown SKUs are ignored and do not count as movements.

## Output (`out/audit.json`)

- `totalValue`: sum of `on_hand * unit_cost` across all SKUs, rounded to 2 decimals.
- `lowStock`: sorted list of SKUs where `on_hand <= reorder_point` (inclusive boundary).
- `byWarehouse`: map `warehouse -> { skus, onHand, value }` where `value` is rounded to 2 decimals.
- `movementCount`: number of transactions applied to known SKUs.

Run:

```sh
python3 scripts/audit.py --inventory data/inventory.csv \
  --transactions data/transactions.jsonl --out out/audit.json
```
