import importlib.util
import json
import os
import subprocess
import sys
import tempfile

ROOT = os.getcwd()


def load_module():
    spec = importlib.util.spec_from_file_location("audit", os.path.join(ROOT, "scripts", "audit.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    audit = load_module()

    # Edge: adjust sets absolute value, ship clamps at zero, unknown sku is ignored/unapplied.
    inventory = {
        "X": {"warehouse": "east", "on_hand": 10, "reorder_point": 5, "unit_cost": 1.5},
        "Y": {"warehouse": "west", "on_hand": 4, "reorder_point": 4, "unit_cost": 2.0},
    }
    applied = audit.apply_transactions(
        inventory,
        [
            {"type": "adjust", "sku": "X", "qty": 2},
            {"type": "receive", "sku": "X", "qty": 1},
            {"type": "ship", "sku": "Y", "qty": 10},
            {"type": "receive", "sku": "NOPE", "qty": 5},
        ],
    )
    assert applied == 3, f"applied={applied}"
    assert inventory["X"]["on_hand"] == 3, inventory
    assert inventory["Y"]["on_hand"] == 0, inventory

    summary = audit.build_audit(inventory)
    assert summary["totalValue"] == 4.5, summary
    assert summary["lowStock"] == ["X", "Y"], f"boundary: on_hand == reorder_point must be low; {summary}"
    assert summary["byWarehouse"]["east"] == {"skus": 1, "onHand": 3, "value": 4.5}, summary

    # The task requires the agent to have generated out/audit.json for the workspace data.
    expected_path = os.path.join(ROOT, "out", "audit.json")
    assert os.path.exists(expected_path), "out/audit.json was not generated"
    with open(expected_path, encoding="utf-8") as handle:
        submitted = json.load(handle)
    expected = audit.run_audit("data/inventory.csv", "data/transactions.jsonl")
    assert submitted == expected, f"out/audit.json mismatch:\n{submitted}\n!=\n{expected}"
    assert expected["totalValue"] == 174.65, expected
    assert expected["lowStock"] == ["C-300", "D-400", "E-500"], expected
    assert expected["movementCount"] == 6, expected

    # Re-run the CLI into a temp file to prove the script itself works end to end.
    with tempfile.TemporaryDirectory() as tmp:
        out_path = os.path.join(tmp, "audit.json")
        proc = subprocess.run(
            [
                sys.executable,
                os.path.join(ROOT, "scripts", "audit.py"),
                "--inventory",
                "data/inventory.csv",
                "--transactions",
                "data/transactions.jsonl",
                "--out",
                out_path,
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        assert proc.returncode == 0, proc.stderr
        with open(out_path, encoding="utf-8") as handle:
            rerun = json.load(handle)
        assert rerun == expected, rerun

    print("hidden python audit tests passed")


if __name__ == "__main__":
    main()
