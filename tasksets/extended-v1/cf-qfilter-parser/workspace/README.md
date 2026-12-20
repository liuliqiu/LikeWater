# qfilter

`qfilter` is a tiny CLI that filters JSON records with a query expression and prints matching
records as JSON lines (or a JSON array with `--json-array`).

## Usage

```sh
node bin/qfilter.js --data data/orders.json 'status = "paid" AND total >= 100'
node bin/qfilter.js --data data/orders.json --json-array 'region = "eu" OR priority > 2'
```

## Query grammar

- Conditions: `<field> <op> <value>` where `<op>` is one of `=`, `!=`, `>`, `>=`, `<`, `<=`.
- `<value>` is a double-quoted string (`"paid"`), an integer/decimal number, or `true`/`false`.
- Conditions combine with `AND` / `OR` (case-insensitive). `AND` binds tighter than `OR`.
- String fields only compare with `=` / `!=`. Numeric fields compare numerically, not
  lexicographically. Booleans compare with `=` / `!=`.

Output records keep their original field order.
