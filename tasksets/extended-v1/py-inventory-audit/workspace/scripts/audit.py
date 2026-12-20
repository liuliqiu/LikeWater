#!/usr/bin/env python3
"""Inventory audit: apply transactions and summarize stock value / reorder alerts."""

import argparse
import csv
import json
import os
from collections import defaultdict


def load_inventory(path):
    inventory = {}
    with open(path, newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            sku = row["sku"].strip()
            if not sku:
                continue
            inventory[sku] = {
                "warehouse": row["warehouse"].strip(),
                "on_hand": int(row["on_hand"]),
                "reorder_point": int(row["reorder_point"]),
                "unit_cost": float(row["unit_cost"]),
            }
    return inventory


def load_transactions(path):
    transactions = []
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            transactions.append(json.loads(line))
    return transactions


def apply_transactions(inventory, transactions):
    applied = 0
    for tx in transactions:
        sku = tx.get("sku")
        if sku not in inventory:
            continue
        item = inventory[sku]
        kind = tx.get("type")
        qty = int(tx.get("qty", 0))
        if kind == "receive":
            item["on_hand"] += qty
        elif kind == "ship":
            item["on_hand"] = max(0, item["on_hand"] - qty)
        elif kind == "adjust":
            item["on_hand"] += qty
        else:
            continue
        applied += 1
    return applied


def build_audit(inventory):
    total_value = 0.0
    low_stock = []
    by_warehouse = defaultdict(lambda: {"skus": 0, "onHand": 0, "value": 0.0})
    for sku in sorted(inventory):
        item = inventory[sku]
        value = item["on_hand"] * item["unit_cost"]
        total_value += value
        if item["on_hand"] < item["reorder_point"]:
            low_stock.append(sku)
        bucket = by_warehouse[item["warehouse"]]
        bucket["skus"] += 1
        bucket["onHand"] += item["on_hand"]
        bucket["value"] += value
    warehouses = {}
    for name in sorted(by_warehouse):
        bucket = by_warehouse[name]
        warehouses[name] = {
            "skus": bucket["skus"],
            "onHand": bucket["onHand"],
            "value": round(bucket["value"], 2),
        }
    return {
        "totalValue": round(total_value, 2),
        "lowStock": sorted(low_stock),
        "byWarehouse": warehouses,
    }


def run_audit(inventory_path, transactions_path):
    inventory = load_inventory(inventory_path)
    transactions = load_transactions(transactions_path)
    movement_count = apply_transactions(inventory, transactions)
    audit = build_audit(inventory)
    audit["movementCount"] = movement_count
    return audit


def main(argv=None):
    parser = argparse.ArgumentParser(description="Inventory audit")
    parser.add_argument("--inventory", default="data/inventory.csv")
    parser.add_argument("--transactions", default="data/transactions.jsonl")
    parser.add_argument("--out", default="out/audit.json")
    args = parser.parse_args(argv)

    audit = run_audit(args.inventory, args.transactions)
    out_dir = os.path.dirname(args.out)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(audit, handle, indent=2, sort_keys=True)
        handle.write("\n")
    print(f"wrote {args.out}: totalValue={audit['totalValue']} lowStock={len(audit['lowStock'])}")


if __name__ == "__main__":
    main()
