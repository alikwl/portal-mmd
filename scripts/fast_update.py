"""Fast incremental updater for all 70 Punjab Mines E-Auction blocks.

Usage:
  python scripts/fast_update.py [path/to/fresh_70_scan.json]

If no path is passed, automatically picks the newest `fresh_70_scan*.json`
from the workspace root or ~/Downloads.

What it does in <1 second:
  1. Maintains data/participants_cache.json (all known decoded user_id profiles).
  2. Merges fresh `receipt_upload` user_id lists for all 70 blocks into data/registered_users.json.
  3. Prints an exact diff (blocks with added/removed users, total delta).
  4. Lists any brand-new unmapped user_ids with the minimal auction URL(s) to open in Chrome
     so the bidder-decoder extension can supply their name/phone/CNIC/address.
  5. Rebuilds data/* and regenerates all 70 standalone pages in blocks/.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_data  # noqa: E402
import build_pages  # noqa: E402

DATA_DIR = ROOT / "data"
MASTER_JSON = DATA_DIR / "auctions_master.json"
SCRAPED_JSON = DATA_DIR / "registered_users.json"
CACHE_JSON = DATA_DIR / "participants_cache.json"
DIFF_JSON = DATA_DIR / "last_update_diff.json"


def build_participants_cache(scraped_data: dict[str, Any], existing_cache: dict[str, dict[str, str]] | None = None) -> dict[str, dict[str, str]]:
    cache: dict[str, dict[str, str]] = dict(existing_cache or {})
    for rec in (scraped_data.get("records") or {}).values():
        for u in rec.get("users") or []:
            uid = build_data.normalize_whitespace(u.get("user_id"))
            if not uid:
                continue
            name = build_data.normalize_whitespace(u.get("registered_user"))
            if name.startswith("Unmapped User #"):
                continue
            details = build_data.normalize_whitespace(u.get("firm_details"))
            if uid not in cache or (not cache[uid].get("firm_details") and details):
                cache[uid] = {
                    "user_id": uid,
                    "registered_user": name,
                    "firm_details": details,
                }
    return cache


def apply_fast_scan(
    master_auctions: list[dict[str, Any]],
    scraped_data: dict[str, Any],
    scan_items: list[dict[str, Any]],
    cache: dict[str, dict[str, str]],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Apply compact scan items ([{id, u, m, b, s}]) and return (updated_scraped, diff_report)."""
    master_by_id = {int(a["auction_item_id"]): a for a in master_auctions}
    records = dict(scraped_data.get("records") or {})
    now_iso = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")

    changed_blocks: list[dict[str, Any]] = []
    unmapped_to_urls: dict[str, list[str]] = {}
    total_added = 0
    total_removed = 0
    old_total = 0
    new_total = 0

    for item in scan_items:
        item_id = int(item["id"])
        key = str(item_id)
        meta = master_by_id.get(item_id)
        if not meta:
            continue

        raw_ids = [str(uid).strip() for uid in (item.get("u") or []) if str(uid).strip()]
        # Deduplicate while preserving order
        seen: set[str] = set()
        fresh_ids: list[str] = []
        for uid in raw_ids:
            if uid not in seen:
                seen.add(uid)
                fresh_ids.append(uid)

        prev_rec = records.get(key) or {}
        prev_users = prev_rec.get("users") or []
        prev_ids = [str(u.get("user_id") or "").strip() for u in prev_users if str(u.get("user_id") or "").strip()]
        prev_status_by_uid = {
            str(u.get("user_id") or "").strip(): build_data.normalize_whitespace(u.get("bid_status")) or "No Bid Yet"
            for u in prev_users
        }
        prev_new_by_uid = {
            str(u.get("user_id") or "").strip(): (bool(u.get("is_new")), u.get("added_at"))
            for u in prev_users
        }

        old_total += len(prev_ids)
        new_total += len(fresh_ids)

        prev_set = set(prev_ids)
        fresh_set = set(fresh_ids)
        added = [uid for uid in fresh_ids if uid not in prev_set]
        removed = [uid for uid in prev_ids if uid not in fresh_set]

        total_added += len(added)
        total_removed += len(removed)

        users_out: list[dict[str, Any]] = []
        matched_count = 0
        for idx, uid in enumerate(fresh_ids, start=1):
            prof = cache.get(uid)
            if uid in added:
                is_new, added_at = True, now_iso
            else:
                is_new, added_at = prev_new_by_uid.get(uid, (False, None))
            if prof:
                matched_count += 1
                users_out.append(
                    {
                        "index": idx,
                        "user_id": uid,
                        "registered_user": prof["registered_user"],
                        "firm_details": prof["firm_details"],
                        "bid_status": prev_status_by_uid.get(uid, "No Bid Yet"),
                        "is_new": is_new,
                        "added_at": added_at,
                    }
                )
            else:
                unmapped_to_urls.setdefault(uid, [])
                if meta["url"] not in unmapped_to_urls[uid]:
                    unmapped_to_urls[uid].append(meta["url"])
                users_out.append(
                    {
                        "index": idx,
                        "user_id": uid,
                        "registered_user": f"Unmapped User #{uid}",
                        "firm_details": "",
                        "bid_status": prev_status_by_uid.get(uid, "No Bid Yet"),
                        "is_new": is_new,
                        "added_at": added_at,
                    }
                )

        if added or removed:
            changed_blocks.append(
                {
                    "auction_item_id": item_id,
                    "block_name": meta["block_name"],
                    "address": meta["address"],
                    "url": meta["url"],
                    "old_count": len(prev_ids),
                    "new_count": len(fresh_ids),
                    "added_user_ids": added,
                    "removed_user_ids": removed,
                }
            )

        matched_text = "Empty" if not fresh_ids else f"Matched: {matched_count} / {len(fresh_ids)}"
        records[key] = {
            "auction_item_id": item_id,
            "uidd": prev_rec.get("uidd") or meta["uidd"],
            "block_name": prev_rec.get("block_name") or meta["block_name"],
            "address": prev_rec.get("address") or meta["address"],
            "scraped_at": now_iso,
            "matched_text": matched_text,
            "max_bid": int(round(float(item.get("m") or 0))),
            "no_of_bids": int(round(float(item.get("b") or 0))),
            "bidding_list": prev_rec.get("bidding_list") or [],
            "users": users_out,
        }

    # Suggest minimal set of URLs to open (greedy set cover) to decode every unmapped user_id
    remaining_uids = set(unmapped_to_urls.keys())
    minimal_urls: list[str] = []
    if remaining_uids:
        url_to_uids: dict[str, set[str]] = {}
        for uid, urls in unmapped_to_urls.items():
            for url in urls:
                url_to_uids.setdefault(url, set()).add(uid)
        while remaining_uids:
            best_url, covered = max(url_to_uids.items(), key=lambda kv: len(kv[1] & remaining_uids))
            hits = covered & remaining_uids
            if not hits:
                break
            minimal_urls.append(best_url)
            remaining_uids -= hits

    diff_report = {
        "updated_at": now_iso,
        "scanned_blocks": len(scan_items),
        "old_total_registrations": old_total,
        "new_total_registrations": new_total,
        "added_registrations": total_added,
        "removed_registrations": total_removed,
        "changed_blocks_count": len(changed_blocks),
        "changed_blocks": sorted(changed_blocks, key=lambda b: -(b["new_count"] - b["old_count"])),
        "unmapped_user_ids": sorted(unmapped_to_urls.keys()),
        "unmapped_count": len(unmapped_to_urls),
        "minimal_decode_urls": minimal_urls,
    }
    return {"records": records}, diff_report


def find_latest_scan_file() -> Path:
    candidates: list[Path] = list(ROOT.glob("fresh_70_scan*.json"))
    downloads = Path.home() / "Downloads"
    if downloads.exists():
        candidates.extend(downloads.glob("fresh_70_scan*.json"))
    if not candidates:
        raise FileNotFoundError(
            "No fresh_70_scan*.json found in workspace or Downloads.\n"
            "Run scripts/console_refresh.js in Chrome DevTools Console first."
        )
    return max(candidates, key=lambda p: p.stat().st_mtime)


def main() -> None:
    scan_path = Path(sys.argv[1]) if len(sys.argv) >= 2 else find_latest_scan_file()
    raw_scan = json.loads(scan_path.read_text(encoding="utf-8"))
    scan_items = raw_scan.get("items") if isinstance(raw_scan, dict) else raw_scan
    if not isinstance(scan_items, list) or not scan_items:
        raise ValueError(f"Invalid scan format in {scan_path}")

    master = json.loads(MASTER_JSON.read_text(encoding="utf-8"))["auctions"]
    scraped = json.loads(SCRAPED_JSON.read_text(encoding="utf-8"))
    existing_cache = json.loads(CACHE_JSON.read_text(encoding="utf-8")) if CACHE_JSON.exists() else {}

    cache = build_participants_cache(scraped, existing_cache)
    build_data.write_json(CACHE_JSON, cache)

    updated_scraped, diff = apply_fast_scan(master, scraped, scan_items, cache)
    build_data.write_json(SCRAPED_JSON, updated_scraped)
    build_data.write_json(DIFF_JSON, diff)

    build_data.main()
    page_count = build_pages.generate_all_pages()

    print(f"\n=== FAST UPDATE COMPLETE ({scan_path.name}) ===")
    print(f"Scanned blocks: {diff['scanned_blocks']} | Regenerated pages: {page_count}")
    print(
        f"Registrations: {diff['old_total_registrations']} -> {diff['new_total_registrations']} "
        f"(+{diff['added_registrations']} added, -{diff['removed_registrations']} removed)"
    )
    print(f"Changed blocks: {diff['changed_blocks_count']}")
    for b in diff["changed_blocks"]:
        print(
            f"  [{b['auction_item_id']}] {b['block_name']}: "
            f"{b['old_count']} -> {b['new_count']} (+{len(b['added_user_ids'])} / -{len(b['removed_user_ids'])})"
        )
    if diff["unmapped_count"]:
        print(f"\nUnmapped NEW user IDs ({diff['unmapped_count']}): {', '.join(diff['unmapped_user_ids'])}")
        print(f"Open ONLY these {len(diff['minimal_decode_urls'])} URL(s) in Chrome to decode them:")
        for url in diff["minimal_decode_urls"]:
            print(f"  - {url}")
    else:
        print("\nAll users 100% matched from cache! Zero tabs needed.")


if __name__ == "__main__":
    main()
