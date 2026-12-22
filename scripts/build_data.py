"""Build sanitized auction metadata and categorized registered-user datasets.

Reads:
  - 70 links.json (raw API dump; personal logged-in user credentials are NEVER copied)
  - data/registered_users.json (incrementally scraped browser results keyed by auction_item_id)

Writes:
  - data/auctions_master.json
  - data/registered_users_by_category.json
  - data/registered_data.js  (defines window.AUCTION_REGISTRY for CORS-free file:// usage)
"""

from __future__ import annotations

import base64
import json
import re
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

BASE_URL = "https://mmdeauction.punjab.gov.pk/e-auction/local-govt/auction-item-detail/"
ROOT = Path(__file__).resolve().parent.parent
SOURCE_JSON_FILES = [ROOT / "100links.json", ROOT / "62 links.json", ROOT / "70 links.json"]
DATA_DIR = ROOT / "data"
MASTER_JSON = DATA_DIR / "auctions_master.json"
EXTRA_AUCTIONS_JSON = DATA_DIR / "extra_auctions.json"
SCRAPED_JSON = DATA_DIR / "registered_users.json"
BY_CATEGORY_JSON = DATA_DIR / "registered_users_by_category.json"
DATA_JS = DATA_DIR / "registered_data.js"


def encode_item_id(auction_item_id: int | str) -> str:
    b64 = base64.b64encode(str(auction_item_id).encode("utf-8")).decode("ascii")
    return urllib.parse.quote(b64, safe="")


def build_auction_url(auction_item_id: int | str) -> str:
    return f"{BASE_URL}{encode_item_id(auction_item_id)}"


def normalize_whitespace(value: Any) -> str:
    if value is None:
        return ""
    text = str(value).replace("\u00a0", " ")
    return re.sub(r"\s+", " ", text).strip()


def normalize_category(raw_mineral: str | None) -> str:
    raw = normalize_whitespace(raw_mineral)
    if not raw:
        return "Uncategorized"
    key = re.sub(r"[^a-z0-9]+", "", raw.lower())
    if key in {"ordinarysandbhasar", "ordinarysandbassar", "ordsandghassar"}:
        return "Ordinary Sand / Bhasar"
    if key in {"ordinarysand", "ordsand"}:
        return "Ordinary Sand"
    if key == "sandgravel":
        return "Sand & Gravel"
    if key == "gravel":
        return "Gravel"
    if key == "sandstonebasaltdioritetuff":
        return "Sandstone / Basalt / Diorite / Tuff"
    if key == "sandstone":
        return "Sandstone"
    if key == "limestone":
        return "Limestone"
    if key == "rocksalt":
        return "Rock Salt"
    if key == "coal":
        return "Coal"
    if key == "ironore":
        return "Iron Ore"
    if key == "bentonite":
        return "Bentonite"
    if key == "gypsum":
        return "Gypsum"
    if key == "silicasand":
        return "Silica Sand"
    if key == "bauxite":
        return "Bauxite"
    if key in {"laterite", "latrite"}:
        return "Laterite"
    if key == "fireclay":
        return "Fireclay"
    return raw


def _to_float(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(str(value).replace(",", "").strip())
    except ValueError:
        return None


def _to_int_amount(value: Any) -> int | None:
    num = _to_float(value)
    if num is None:
        return None
    return int(round(num))


def compute_initial_deposit(reserved_price: int | None, ratio: str) -> int | None:
    if reserved_price is None or not ratio:
        return None
    match = re.fullmatch(r"\s*(\d+)\s*/\s*(\d+)\s*", ratio)
    if not match:
        return None
    num, den = int(match.group(1)), int(match.group(2))
    if den == 0:
        return None
    return int(round(reserved_price * num / den))


def parse_firm_details(details: str | None) -> dict[str, str]:
    raw = normalize_whitespace(details)
    if not raw:
        return {"firm_name": "", "phone": "", "cnic": "", "user_address": ""}
    parts = [normalize_whitespace(p) for p in raw.split("|")]
    if len(parts) >= 4:
        return {
            "firm_name": " | ".join(parts[:-3]),
            "phone": parts[-3],
            "cnic": parts[-2],
            "user_address": parts[-1],
        }
    if len(parts) == 3:
        return {
            "firm_name": "",
            "phone": parts[0],
            "cnic": parts[1],
            "user_address": parts[2],
        }
    if len(parts) == 2:
        return {
            "firm_name": "",
            "phone": parts[0],
            "cnic": "",
            "user_address": parts[1],
        }
    return {
        "firm_name": parts[0],
        "phone": "",
        "cnic": "",
        "user_address": "",
    }


def _first_list_item(value: Any) -> str:
    if isinstance(value, list) and value:
        return normalize_whitespace(value[0])
    return normalize_whitespace(value)


def extract_master_auctions(source_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Extract only public auction fields; explicitly omit logged-in user credentials."""
    auctions_raw = source_data.get("data", {}).get("auctions", [])
    master: list[dict[str, Any]] = []

    for auction in auctions_raw:
        schemes = auction.get("attached_schemes") or []
        if not schemes:
            continue
        scheme = schemes[0]
        auction_item_id = scheme.get("auction_item_id")
        if auction_item_id is None:
            continue

        raw_mineral = _first_list_item(scheme.get("category_name"))
        block_name = _first_list_item(scheme.get("sub_category_name")) or _first_list_item(
            scheme.get("name_of_work")
        )
        reserved_price = _to_int_amount(scheme.get("reserved_price"))
        deposit_ratio = normalize_whitespace(scheme.get("deposite_ratio"))
        district_obj = auction.get("district") or {}
        division_obj = auction.get("division") or {}

        master.append(
            {
                "auction_item_id": int(auction_item_id),
                "encoded_item_id": encode_item_id(auction_item_id),
                "url": build_auction_url(auction_item_id),
                "auction_id": int(auction["id"]) if auction.get("id") is not None else None,
                "uidd": normalize_whitespace(auction.get("uidd")),
                "scheme_id": int(scheme["id"]) if scheme.get("id") is not None else None,
                "unique_id": normalize_whitespace(scheme.get("unique_id")),
                "auction_name": normalize_whitespace(auction.get("name")),
                "block_name": block_name,
                "address": normalize_whitespace(scheme.get("address")),
                "district": normalize_whitespace(district_obj.get("name") or scheme.get("district_name")),
                "division": normalize_whitespace(division_obj.get("name")),
                "raw_mineral": raw_mineral,
                "category": normalize_category(raw_mineral),
                "mineral_type": normalize_whitespace(scheme.get("auction_item_type")),
                "reserved_price": reserved_price,
                "area_acre": _to_float(scheme.get("earnest_money")),
                "deposit_ratio": deposit_ratio,
                "initial_deposit_amount": compute_initial_deposit(reserved_price, deposit_ratio),
                "start_date_time": normalize_whitespace(auction.get("start_date_time")),
                "end_date_time": normalize_whitespace(auction.get("end_date_time")),
                "participant_challan_last_date": normalize_whitespace(
                    auction.get("participant_challan_last_date")
                ),
                "auction_status": normalize_whitespace(auction.get("status")),
            }
        )

    master.sort(key=lambda item: (item["category"], item["district"], item["block_name"]))
    return master


def enrich_user(raw_user: dict[str, Any]) -> dict[str, Any]:
    details_raw = normalize_whitespace(raw_user.get("firm_details"))
    parsed = parse_firm_details(details_raw)
    return {
        "index": raw_user.get("index"),
        "user_id": normalize_whitespace(raw_user.get("user_id")),
        "registered_user": normalize_whitespace(raw_user.get("registered_user")),
        "firm_details": details_raw,
        "firm_name": parsed["firm_name"],
        "phone": parsed["phone"],
        "cnic": parsed["cnic"],
        "user_address": parsed["user_address"],
        "bid_status": normalize_whitespace(raw_user.get("bid_status")) or "No Bid Yet",
        "is_new": bool(raw_user.get("is_new", False)),
        "added_at": raw_user.get("added_at") or None,
    }


def build_outputs(
    master_auctions: list[dict[str, Any]],
    scraped_data: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    records: dict[str, dict[str, Any]] = scraped_data.get("records", {})
    combined_auctions: list[dict[str, Any]] = []
    unique_user_ids: set[str] = set()
    total_registrations = 0
    total_new_users = 0
    updated_blocks = 0
    checked = 0
    with_users = 0
    empty_auctions = 0
    pending_auctions = 0

    for item in master_auctions:
        key = str(item["auction_item_id"])
        rec = records.get(key)
        entry = dict(item)
        if rec is None:
            entry["scrape_status"] = "pending"
            entry["scraped_at"] = None
            entry["matched_text"] = ""
            entry["registered_count"] = None
            entry["new_users_count"] = 0
            entry["max_bid"] = None
            entry["no_of_bids"] = None
            entry["bidding_list"] = []
            entry["users"] = []
            pending_auctions += 1
        else:
            checked += 1
            raw_users = rec.get("users") or []
            users = [enrich_user(u) for u in raw_users]
            for u in users:
                if u["user_id"]:
                    unique_user_ids.add(u["user_id"])
            total_registrations += len(users)
            new_cnt = sum(1 for u in users if u.get("is_new"))
            total_new_users += new_cnt
            if new_cnt > 0:
                updated_blocks += 1
            entry["new_users_count"] = new_cnt
            if users:
                entry["scrape_status"] = "has_users"
                with_users += 1
            else:
                entry["scrape_status"] = "empty"
                empty_auctions += 1
            entry["scraped_at"] = rec.get("scraped_at")
            entry["matched_text"] = normalize_whitespace(rec.get("matched_text"))
            entry["registered_count"] = len(users)
            entry["max_bid"] = rec.get("max_bid", 0)
            entry["no_of_bids"] = rec.get("no_of_bids", 0)
            entry["bidding_list"] = rec.get("bidding_list") or []
            entry["users"] = users
        combined_auctions.append(entry)

    generated_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    summary = {
        "total_auctions": len(combined_auctions),
        "checked_auctions": checked,
        "with_users": with_users,
        "empty_auctions": empty_auctions,
        "pending_auctions": pending_auctions,
        "total_registrations": total_registrations,
        "total_new_users": total_new_users,
        "updated_blocks": updated_blocks,
        "unique_users": len(unique_user_ids),
        "generated_at": generated_at,
    }

    categories_map: dict[str, dict[str, Any]] = {}
    for entry in combined_auctions:
        cat = entry["category"]
        bucket = categories_map.setdefault(
            cat,
            {
                "category": cat,
                "total_blocks": 0,
                "checked_blocks": 0,
                "with_users": 0,
                "empty_blocks": 0,
                "pending_blocks": 0,
                "total_registrations": 0,
                "blocks": [],
            },
        )
        bucket["total_blocks"] += 1
        if entry["scrape_status"] != "pending":
            bucket["checked_blocks"] += 1
        if entry["scrape_status"] == "has_users":
            bucket["with_users"] += 1
        elif entry["scrape_status"] == "empty":
            bucket["empty_blocks"] += 1
        else:
            bucket["pending_blocks"] += 1
        bucket["total_registrations"] += len(entry["users"])
        bucket["blocks"].append(
            {
                "auction_item_id": entry["auction_item_id"],
                "uidd": entry["uidd"],
                "block_name": entry["block_name"],
                "address": entry["address"],
                "district": entry["district"],
                "raw_mineral": entry["raw_mineral"],
                "reserved_price": entry["reserved_price"],
                "area_acre": entry["area_acre"],
                "url": entry["url"],
                "scrape_status": entry["scrape_status"],
                "matched_text": entry["matched_text"],
                "registered_count": entry["registered_count"],
                "users": entry["users"],
            }
        )

    ordered_categories = dict(
        sorted(categories_map.items(), key=lambda kv: (-kv[1]["total_blocks"], kv[0]))
    )

    registry = {
        "summary": summary,
        "categories": [
            {
                "name": name,
                "total_blocks": info["total_blocks"],
                "checked_blocks": info["checked_blocks"],
                "with_users": info["with_users"],
                "empty_blocks": info["empty_blocks"],
                "pending_blocks": info["pending_blocks"],
                "total_registrations": info["total_registrations"],
            }
            for name, info in ordered_categories.items()
        ],
        "districts": sorted({a["district"] for a in combined_auctions if a["district"]}),
        "auctions": combined_auctions,
    }

    by_category = {
        "summary": summary,
        "categories": ordered_categories,
    }
    return registry, by_category


def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def main() -> None:
    existing_sources = [p for p in SOURCE_JSON_FILES if p.exists()]
    if not existing_sources:
        raise FileNotFoundError(
            "No source JSON files found (expected 100links.json / 62 links.json / 70 links.json)."
        )

    master_by_id: dict[int, dict[str, Any]] = {}
    for src in existing_sources:
        source_data = json.loads(src.read_text(encoding="utf-8"))
        for item in extract_master_auctions(source_data):
            master_by_id[int(item["auction_item_id"])] = item
    if EXTRA_AUCTIONS_JSON.exists():
        extra_data = json.loads(EXTRA_AUCTIONS_JSON.read_text(encoding="utf-8"))
        for item in extra_data.get("auctions", []):
            if item.get("auction_item_id") is not None:
                master_by_id[int(item["auction_item_id"])] = item
    master = sorted(
        master_by_id.values(),
        key=lambda item: (item["category"], item["district"], item["block_name"]),
    )
    write_json(MASTER_JSON, {"total": len(master), "auctions": master})

    if SCRAPED_JSON.exists():
        scraped_data = json.loads(SCRAPED_JSON.read_text(encoding="utf-8"))
    else:
        scraped_data = {"records": {}}
        write_json(SCRAPED_JSON, scraped_data)

    registry, by_category = build_outputs(master, scraped_data)
    write_json(BY_CATEGORY_JSON, by_category)

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    js_payload = json.dumps(registry, ensure_ascii=False)
    DATA_JS.write_text(f"window.AUCTION_REGISTRY = {js_payload};\n", encoding="utf-8")

    s = registry["summary"]
    print(
        f"Built outputs: {s['total_auctions']} auctions | "
        f"{s['checked_auctions']} checked | {s['with_users']} with users | "
        f"{s['empty_auctions']} empty | {s['pending_auctions']} pending | "
        f"{s['total_registrations']} registrations ({s['unique_users']} unique users)"
    )


if __name__ == "__main__":
    main()
