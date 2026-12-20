import sys
import unittest

sys.path.insert(0, "scripts")
import audit


class AuditVisibleTest(unittest.TestCase):
    def test_adjust_sets_absolute_quantity(self):
        inventory = {
            "A": {"warehouse": "east", "on_hand": 10, "reorder_point": 5, "unit_cost": 2.0}
        }
        applied = audit.apply_transactions(inventory, [{"type": "adjust", "sku": "A", "qty": 3}])
        self.assertEqual(applied, 1)
        self.assertEqual(inventory["A"]["on_hand"], 3)

    def test_receive_and_ship(self):
        inventory = {
            "A": {"warehouse": "east", "on_hand": 10, "reorder_point": 5, "unit_cost": 2.0}
        }
        audit.apply_transactions(
            inventory,
            [
                {"type": "receive", "sku": "A", "qty": 5},
                {"type": "ship", "sku": "A", "qty": 30},
            ],
        )
        self.assertEqual(inventory["A"]["on_hand"], 0)


if __name__ == "__main__":
    unittest.main()
