import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_pages  # noqa: E402


class TestBuildPages(unittest.TestCase):
    def test_render_block_page_escapes_html_and_shows_phone_address(self):
        auction = {
            "auction_item_id": 9999,
            "uidd": "1111-2026-9999/1",
            "block_name": "<script>alert(1)</script> Block",
            "address": "Test Street, Lahore",
            "district": "Lahore",
            "category": "Ordinary Sand",
            "raw_mineral": "Ordinary-Sand",
            "reserved_price": 1500000,
            "max_bid": 0,
            "no_of_bids": 0,
            "matched_text": "Matched: 1 / 1",
            "url": "https://mmdeauction.punjab.gov.pk/e-auction/local-govt/auction-item-detail/OTk5OQ%3D%3D",
            "users": [
                {
                    "index": 1,
                    "user_id": "101",
                    "registered_user": "Ali <b>Khan</b>",
                    "firm_name": "Khan Builders",
                    "phone": "3001234567",
                    "cnic": "3520212345678",
                    "user_address": "Lahore",
                    "bid_status": "No Bid Yet",
                }
            ],
        }
        out = build_pages.render_block_page(auction)
        self.assertNotIn("<script>alert(1)</script>", out)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", out)
        self.assertIn("tel:03001234567", out)
        self.assertIn("Lahore", out)
        self.assertIn("15,00,000", out)
        self.assertIn("Reserved Price (Rs.)", out)
        self.assertNotIn("Maximum Bid (Rs.)", out)
        self.assertNotIn("No. of Bids", out)

    def test_render_empty_block_page(self):
        auction = {
            "auction_item_id": 8888,
            "uidd": "2222-2026-8888/1",
            "block_name": "Empty Block",
            "address": "Sargodha",
            "district": "Sargodha",
            "category": "Gravel",
            "reserved_price": 5000000,
            "max_bid": 0,
            "no_of_bids": 0,
            "users": [],
            "url": "javascript:alert(1)",
        }
        out = build_pages.render_block_page(auction)
        self.assertIn("No Registered / Receipt Upload Users (0)", out)
        self.assertNotIn("javascript:alert(1)", out)


    def test_fmt_num_uses_lakh_crore_grouping(self):
        self.assertEqual(build_pages._fmt_num(0), "0")
        self.assertEqual(build_pages._fmt_num(999), "999")
        self.assertEqual(build_pages._fmt_num(150000), "1,50,000")
        self.assertEqual(build_pages._fmt_num(1050000), "10,50,000")
        self.assertEqual(build_pages._fmt_num(15000000), "1,50,00,000")
        self.assertEqual(build_pages._fmt_num(575050000), "57,50,50,000")
        self.assertEqual(build_pages._fmt_num(-250000), "-2,50,000")
        self.assertEqual(build_pages._fmt_num(None), "—")


if __name__ == "__main__":
    unittest.main()
