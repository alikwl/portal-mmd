"""Merge a scraped JSON batch file into data/registered_users.json and rebuild outputs."""

from __future__ import annotations

import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_data  # noqa: E402

SCRAPED_JSON = ROOT / "data" / "registered_users.json"


def _parse_int(val: Any, default: int = 0) -> int:
    if val is None or val == "":
        return default
    cleaned = re.sub(r"[^0-9.-]", "", str(val))
    if not cleaned:
        return default
    try:
        return int(round(float(cleaned)))
    except ValueError:
        return default


def merge_batch(batch_items: list[dict[str, Any]]) -> tuple[int, int]:
    data = json.loads(SCRAPED_JSON.read_text(encoding="utf-8"))
    records: dict[str, Any] = data.setdefault("records", {})
    now_iso = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")

    added = 0
    updated = 0
    for item in batch_items:
        key = str(item["auction_item_id"])
        existed = key in records
        raw_users = item.get("users") or []
        users = []
        for idx, u in enumerate(raw_users, start=1):
            users.append(
                {
                    "index": u.get("index") or idx,
                    "user_id": build_data.normalize_whitespace(u.get("user_id")),
                    "registered_user": build_data.normalize_whitespace(u.get("registered_user")),
                    "firm_details": build_data.normalize_whitespace(u.get("firm_details")),
                    "bid_status": build_data.normalize_whitespace(u.get("bid_status")) or "No Bid Yet",
                }
            )
        records[key] = {
            "auction_item_id": int(item["auction_item_id"]),
            "uidd": build_data.normalize_whitespace(item.get("uidd")),
            "block_name": build_data.normalize_whitespace(item.get("block_name")),
            "address": build_data.normalize_whitespace(item.get("address")),
            "scraped_at": item.get("scraped_at") or now_iso,
            "matched_text": build_data.normalize_whitespace(item.get("matched_text")) or ("Empty" if not users else ""),
            "max_bid": _parse_int(item.get("max_bid"), 0),
            "no_of_bids": _parse_int(item.get("no_of_bids"), 0),
            "bidding_list": item.get("bidding_list") or [],
            "users": users,
        }
        if existed:
            updated += 1
        else:
            added += 1

    build_data.write_json(SCRAPED_JSON, data)
    build_data.main()
    return added, updated


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("Usage: python scripts/merge_batch.py <batch_output.json>")
    batch_path = Path(sys.argv[1])
    payload = json.loads(batch_path.read_text(encoding="utf-8"))
    if isinstance(payload, dict) and "items" in payload:
        payload = payload["items"]
    if isinstance(payload, dict) and "results" in payload:
        payload = payload["results"]
    added, updated = merge_batch(payload)
    print(f"Merged {batch_path.name}: {added} added, {updated} updated")


if __name__ == "__main__":
    main()
