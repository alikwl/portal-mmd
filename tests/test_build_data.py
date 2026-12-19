import base64
import json
import sys
import unittest
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_data  # noqa: E402


class TestBuildData(unittest.TestCase):
    def test_build_auction_url_matches_verified_khidari_example(self):
        url = build_data.build_auction_url(4285)
        self.assertEqual(
            url,
            "https://mmdeauction.punjab.gov.pk/e-auction/local-govt/auction-item-detail/NDI4NQ%3D%3D",
        )
        encoded = url.rsplit("/", 1)[-1]
        decoded = base64.b64decode(urllib.parse.unquote(encoded)).decode("utf-8")
        self.assertEqual(decoded, "4285")

    def test_normalize_category_groups_variants(self):
        self.assertEqual(build_data.normalize_category("Ordinary-Sand/Bhasar"), "Ordinary Sand / Bhasar")
        self.assertEqual(build_data.normalize_category("Ordinary sand /Bassar"), "Ordinary Sand / Bhasar")
        self.assertEqual(build_data.normalize_category("Ord.sand/Ghassar"), "Ordinary Sand / Bhasar")
        self.assertEqual(build_data.normalize_category("Ordinary-Sand"), "Ordinary Sand")
        self.assertEqual(build_data.normalize_category("Ord Sand"), "Ordinary Sand")
        self.assertEqual(build_data.normalize_category("Sand-Gravel"), "Sand & Gravel")
        self.assertEqual(build_data.normalize_category("Gravel"), "Gravel")
        self.assertEqual(
            build_data.normalize_category("Sandstone/Basalt/Diorite/Tuff"),
            "Sandstone / Basalt / Diorite / Tuff",
        )
        self.assertEqual(build_data.normalize_category("Sandstone"), "Sandstone")
        self.assertEqual(build_data.normalize_category("Limestone"), "Limestone")
        self.assertEqual(build_data.normalize_category("Lime-Stone"), "Limestone")
        self.assertEqual(build_data.normalize_category("LimeStone"), "Limestone")
        self.assertEqual(build_data.normalize_category("Rock-Salt"), "Rock Salt")
        self.assertEqual(build_data.normalize_category("rock salt"), "Rock Salt")
        self.assertEqual(build_data.normalize_category("COAL"), "Coal")
        self.assertEqual(build_data.normalize_category("Iron-Ore"), "Iron Ore")
        self.assertEqual(build_data.normalize_category("latrite"), "Laterite")
        self.assertEqual(build_data.normalize_category("Fireclay."), "Fireclay")
        self.assertEqual(build_data.normalize_category("Silica Sand."), "Silica Sand")
        self.assertEqual(build_data.normalize_category(""), "Uncategorized")
        self.assertEqual(build_data.normalize_category(None), "Uncategorized")

    def test_parse_firm_details_with_and_without_firm(self):
        with_firm = build_data.parse_firm_details(
            "Koh e Suleman Stone Crushing | 3006789097 | 3210274827175 | Dera Ghazi Khan"
        )
        self.assertEqual(
            with_firm,
            {
                "firm_name": "Koh e Suleman Stone Crushing",
                "phone": "3006789097",
                "cnic": "3210274827175",
                "user_address": "Dera Ghazi Khan",
            },
        )

        without_firm = build_data.parse_firm_details(
            "3004282199 | 3550101807109 | Nankana Sahib"
        )
        self.assertEqual(
            without_firm,
            {
                "firm_name": "",
                "phone": "3004282199",
                "cnic": "3550101807109",
                "user_address": "Nankana Sahib",
            },
        )

        nbsp_details = build_data.parse_firm_details(
            "3006726733 | 3130499595055 | Rahim\u00a0Yar\u00a0Khan"
        )
        self.assertEqual(nbsp_details["user_address"], "Rahim Yar Khan")

    def test_extract_master_auctions_strips_sensitive_user_data(self):
        sample_source = {
            "data": {
                "user": {
                    "id": 999,
                    "email": "SECRET@EXAMPLE.COM",
                    "cnic": "0000000000000",
                    "ebiz_combined_payload": "SECRET_PAYLOAD",
                },
                "auctions": [
                    {
                        "id": 3734,
                        "uidd": "9817-2026-3734",
                        "name": "Ordinary Sand Khidari Nala-1",
                        "status": "Published",
                        "start_date_time": "2026-12-22 09:00:00",
                        "end_date_time": "2026-12-22 17:00:00",
                        "participant_challan_last_date": "2026-12-21",
                        "district": {"name": "Dera Ghazi Khan"},
                        "division": {"name": "Dera Ghazi Khan"},
                        "attached_schemes": [
                            {
                                "id": 1686,
                                "auction_item_id": 4285,
                                "unique_id": "Mines-5820781",
                                "address": "Dera Ghazi Khan",
                                "category_name": ["Ordinary-Sand"],
                                "sub_category_name": ["Khidari-1"],
                                "reserved_price": "1500000",
                                "earnest_money": "206.92",
                                "deposite_ratio": "1/4",
                                "auction_item_type": "Minor Minerals",
                            }
                        ],
                    }
                ],
            }
        }
        result = build_data.extract_master_auctions(sample_source)
        self.assertEqual(len(result), 1)
        item = result[0]
        self.assertEqual(item["auction_item_id"], 4285)
        self.assertEqual(item["block_name"], "Khidari-1")
        self.assertEqual(item["category"], "Ordinary Sand")
        self.assertEqual(item["raw_mineral"], "Ordinary-Sand")
        self.assertEqual(item["initial_deposit_amount"], 375000)
        serialized = json.dumps(result)
        self.assertNotIn("SECRET@EXAMPLE.COM", serialized)
        self.assertNotIn("SECRET_PAYLOAD", serialized)

    def test_build_registry_statuses_and_category_grouping(self):
        master = [
            {
                "auction_item_id": 1,
                "uidd": "a-1",
                "block_name": "Block A",
                "address": "Addr A",
                "district": "Lahore",
                "division": "Lahore",
                "category": "Ordinary Sand",
                "raw_mineral": "Ordinary-Sand",
                "mineral_type": "Minor Minerals",
                "reserved_price": 1000000,
                "area_acre": 10.0,
                "deposit_ratio": "1/4",
                "initial_deposit_amount": 250000,
                "start_date_time": "2026-12-21 09:00:00",
                "end_date_time": "2026-12-21 17:00:00",
                "participant_challan_last_date": "2026-12-20",
                "url": build_data.build_auction_url(1),
            },
            {
                "auction_item_id": 2,
                "uidd": "a-2",
                "block_name": "Block B",
                "address": "Addr B",
                "district": "Lahore",
                "division": "Lahore",
                "category": "Ordinary Sand",
                "raw_mineral": "Ordinary-Sand",
                "mineral_type": "Minor Minerals",
                "reserved_price": 2000000,
                "area_acre": 20.0,
                "deposit_ratio": "1/4",
                "initial_deposit_amount": 500000,
                "start_date_time": "2026-12-21 09:00:00",
                "end_date_time": "2026-12-21 17:00:00",
                "participant_challan_last_date": "2026-12-20",
                "url": build_data.build_auction_url(2),
            },
            {
                "auction_item_id": 3,
                "uidd": "a-3",
                "block_name": "Block C",
                "address": "Addr C",
                "district": "Jhelum",
                "division": "Rawalpindi",
                "category": "Sand & Gravel",
                "raw_mineral": "Sand-Gravel",
                "mineral_type": "Minor Minerals",
                "reserved_price": 3000000,
                "area_acre": 30.0,
                "deposit_ratio": "1/4",
                "initial_deposit_amount": 750000,
                "start_date_time": "2026-12-21 09:00:00",
                "end_date_time": "2026-12-21 17:00:00",
                "participant_challan_last_date": "2026-12-20",
                "url": build_data.build_auction_url(3),
            },
        ]
        scraped = {
            "records": {
                "1": {
                    "auction_item_id": 1,
                    "scraped_at": "2026-12-18T21:54:00+05:00",
                    "matched_text": "Matched: 1 / 1",
                    "users": [
                        {
                            "index": 1,
                            "user_id": "101",
                            "registered_user": "Ali Khan",
                            "firm_details": "Khan Co | 3001234567 | 3520212345678 | Lahore",
                            "bid_status": "No Bid Yet",
                        }
                    ],
                },
                "2": {
                    "auction_item_id": 2,
                    "scraped_at": "2026-12-18T21:54:00+05:00",
                    "matched_text": "Empty",
                    "users": [],
                },
            }
        }
        registry, by_category = build_data.build_outputs(master, scraped)
        self.assertEqual(registry["summary"]["total_auctions"], 3)
        self.assertEqual(registry["summary"]["checked_auctions"], 2)
        self.assertEqual(registry["summary"]["with_users"], 1)
        self.assertEqual(registry["summary"]["empty_auctions"], 1)
        self.assertEqual(registry["summary"]["pending_auctions"], 1)
        self.assertEqual(registry["summary"]["total_registrations"], 1)
        self.assertEqual(registry["summary"]["unique_users"], 1)

        by_id = {a["auction_item_id"]: a for a in registry["auctions"]}
        self.assertEqual(by_id[1]["scrape_status"], "has_users")
        self.assertEqual(by_id[1]["users"][0]["firm_name"], "Khan Co")
        self.assertEqual(by_id[2]["scrape_status"], "empty")
        self.assertEqual(by_id[3]["scrape_status"], "pending")

        self.assertIn("Ordinary Sand", by_category["categories"])
        self.assertIn("Sand & Gravel", by_category["categories"])
        self.assertEqual(by_category["categories"]["Ordinary Sand"]["total_blocks"], 2)
        self.assertEqual(by_category["categories"]["Ordinary Sand"]["with_users"], 1)


if __name__ == "__main__":
    unittest.main()
