import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_data  # noqa: E402
import fast_update  # noqa: E402


class TestFastUpdate(unittest.TestCase):
    def test_apply_fast_scan_maps_cached_and_reports_unmapped_minimal_urls(self):
        master = [
            {
                "auction_item_id": 100,
                "uidd": "a-100",
                "block_name": "Block One",
                "address": "Lahore",
                "url": build_data.build_auction_url(100),
            },
            {
                "auction_item_id": 200,
                "uidd": "a-200",
                "block_name": "Block Two",
                "address": "Multan",
                "url": build_data.build_auction_url(200),
            },
        ]
        scraped = {
            "records": {
                "100": {
                    "auction_item_id": 100,
                    "uidd": "a-100",
                    "block_name": "Block One",
                    "address": "Lahore",
                    "users": [
                        {
                            "index": 1,
                            "user_id": "10",
                            "registered_user": "Ali Khan",
                            "firm_details": "Khan Co | 3001112222 | 3520211122233 | Lahore",
                            "bid_status": "No Bid Yet",
                        }
                    ],
                },
                "200": {
                    "auction_item_id": 200,
                    "uidd": "a-200",
                    "block_name": "Block Two",
                    "address": "Multan",
                    "users": [],
                },
            }
        }
        cache = fast_update.build_participants_cache(scraped)
        self.assertIn("10", cache)
        self.assertEqual(cache["10"]["registered_user"], "Ali Khan")

        scan = [
            {"id": 100, "u": [10, 999], "m": 0, "b": 0, "s": 200},
            {"id": 200, "u": [10, 999], "m": 5000000, "b": 2, "s": 200},
        ]
        updated, diff = fast_update.apply_fast_scan(master, scraped, scan, cache)
        self.assertEqual(diff["old_total_registrations"], 1)
        self.assertEqual(diff["new_total_registrations"], 4)
        self.assertEqual(diff["added_registrations"], 3)
        self.assertEqual(diff["removed_registrations"], 0)
        self.assertEqual(diff["changed_blocks_count"], 2)
        self.assertEqual(diff["unmapped_user_ids"], ["999"])
        # Greedy set cover needs only 1 URL to cover user 999
        self.assertEqual(len(diff["minimal_decode_urls"]), 1)
        self.assertEqual(updated["records"]["200"]["max_bid"], 5000000)
        self.assertEqual(updated["records"]["200"]["no_of_bids"], 2)
        self.assertEqual(updated["records"]["200"]["users"][0]["registered_user"], "Ali Khan")
        self.assertTrue(updated["records"]["200"]["users"][0]["is_new"])
        self.assertEqual(updated["records"]["200"]["users"][1]["registered_user"], "Unmapped User #999")
        self.assertTrue(updated["records"]["200"]["users"][1]["is_new"])
        self.assertFalse(updated["records"]["100"]["users"][0]["is_new"])


if __name__ == "__main__":
    unittest.main()
