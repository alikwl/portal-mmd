"""Generate 70 separate standalone mobile-responsive HTML pages (one per auction block).

Reads:
  - data/registered_users_by_category.json
  - data/auctions_master.json

Writes:
  - blocks/<auction_item_id>.html  (70 self-contained static pages, GitHub Pages & file:// ready)
"""

from __future__ import annotations

import html
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_data  # noqa: E402

BLOCKS_DIR = ROOT / "blocks"
MASTER_JSON = ROOT / "data" / "auctions_master.json"
SCRAPED_JSON = ROOT / "data" / "registered_users.json"


def _fmt_num(val: Any) -> str:
    if val is None or val == "":
        return "—"
    try:
        n = int(round(float(val)))
    except (TypeError, ValueError):
        return html.escape(str(val))
    sign = "-" if n < 0 else ""
    digits = str(abs(n))
    if len(digits) <= 3:
        return f"{sign}{digits}"
    last3 = digits[-3:]
    rest = digits[:-3]
    groups = []
    while len(rest) > 2:
        groups.append(rest[-2:])
        rest = rest[:-2]
    if rest:
        groups.append(rest)
    groups.reverse()
    return f"{sign}{','.join(groups)},{last3}"


def _esc(val: Any) -> str:
    return html.escape("" if val is None else str(val), quote=True)


def _safe_url(url: str) -> str:
    if isinstance(url, str) and url.startswith("https://"):
        return html.escape(url, quote=True)
    return ""


def _safe_tel_href(phone: str) -> str:
    digits = "".join(ch for ch in (phone or "") if ch.isdigit() or ch == "+")
    if not digits:
        return ""
    if len(digits) == 10 and digits.startswith("3"):
        digits = "0" + digits
    return f"tel:{digits}"


def render_block_page(auction: dict[str, Any]) -> str:
    block_name = auction.get("block_name") or auction.get("auction_name") or f"Block {auction['auction_item_id']}"
    address = auction.get("address") or "No address listed"
    district = auction.get("district") or ""
    category = auction.get("category") or "Uncategorized"
    raw_mineral = auction.get("raw_mineral") or ""
    uidd = auction.get("uidd") or "—"
    start_dt = str(auction.get("start_date_time") or "").strip()
    date_display = start_dt[:10] if start_dt else "—"
    reserved_price = _fmt_num(auction.get("reserved_price"))
    users = auction.get("users") or []
    matched_text = auction.get("matched_text") or ""
    live_url = _safe_url(auction.get("url") or "")

    is_excise = str(auction.get("source") or "").lower() == "excise"
    excise_badge = (
        '\n        <span class="badge badge-excise">EXCISE AUCTION</span>' if is_excise else ""
    )
    raw_badge = (
        f'<span class="badge badge-pending">{_esc(raw_mineral)}</span>'
        if raw_mineral and raw_mineral != category
        else ""
    )
    status_badge = (
        f'<span class="badge badge-users tabular">{len(users)} Registered</span>'
        if users
        else '<span class="badge badge-empty">Empty (0)</span>'
    )
    new_users_count = sum(1 for u in users if u.get("is_new"))
    updated_badge = (
        f'<span class="badge badge-updated tabular">+{new_users_count} (NEW)</span>'
        if new_users_count > 0
        else ""
    )
    matched_badge = (
        f'<span class="badge badge-matched tabular">{_esc(matched_text)}</span>'
        if matched_text and users
        else ""
    )
    live_link_html = (
        f'<a class="btn btn-outline btn-sm" href="{live_url}" target="_blank" rel="noopener noreferrer">Open Live Page ↗</a>'
        if live_url
        else ""
    )

    if users:
        rows_html = []
        for idx, u in enumerate(users, start=1):
            row_idx = _esc(u.get("index") or idx)
            user_id = _esc(u.get("user_id") or "—")
            name = _esc(u.get("registered_user") or "—")
            firm = _esc(u.get("firm_name") or "—")
            phone_raw = str(u.get("phone") or "").strip()
            phone_esc = _esc(phone_raw or "—")
            tel_href = _safe_tel_href(phone_raw)
            phone_html = (
                f'<a class="phone-link mono tabular" href="{_esc(tel_href)}">{phone_esc}</a>'
                if tel_href
                else f'<span class="muted-cell">{phone_esc}</span>'
            )
            user_addr = _esc(u.get("user_address") or "—")
            cnic = _esc(u.get("cnic") or "—")
            bid_status = str(u.get("bid_status") or "No Bid Yet")
            bid_cls = "badge-bid-none" if "no bid" in bid_status.lower() else "badge-bid-active"
            is_new = bool(u.get("is_new"))
            row_cls = ' class="row-updated"' if is_new else ""
            name_html = f'<span class="name-updated">{name} (NEW)</span>' if is_new else name

            rows_html.append(
                f"""<tr{row_cls}>
  <td class="tabular muted-cell">{row_idx}</td>
  <td class="mono tabular">{user_id}</td>
  <td class="strong-cell">{name_html}</td>
  <td>{phone_html}</td>
  <td>{user_addr}</td>
  <td>{firm}</td>
  <td class="mono tabular muted-cell">{cnic}</td>
  <td><span class="badge {bid_cls}">{_esc(bid_status)}</span></td>
</tr>"""
            )

        users_html = f"""<div class="compact-table-wrap">
  <table>
    <thead>
      <tr>
        <th>#</th>
        <th>User ID</th>
        <th>Registered User</th>
        <th>Phone</th>
        <th>Address</th>
        <th>Firm Name</th>
        <th>CNIC</th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      {"".join(rows_html)}
    </tbody>
  </table>
</div>"""
    else:
        users_html = """<div class="empty-state-card">
  <div class="empty-state-title">No Registered / Receipt Upload Users (0)</div>
  <div class="empty-state-sub">This block was checked on the portal and has no registered users yet.</div>
</div>"""

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{_esc(block_name)} — Registered Users</title>
  <link rel="stylesheet" href="../styles.css" />
</head>
<body>
  <header class="site-header">
    <div class="header-inner">
      <div>
        <div class="brand-eyebrow">{_esc(category)} • {_esc(district)}</div>
        <h1>{_esc(block_name)}</h1>
        <p class="header-subtitle">{_esc(address)} • Auction ID: {_esc(uidd)} • Bidding Date: {_esc(date_display)}</p>
      </div>
      <div class="header-actions">
        <a class="btn btn-header" href="../index.html">← All Blocks</a>
        {live_link_html}
      </div>
    </div>
  </header>

  <main class="container standalone-container">
    <section class="standalone-card">
      <div class="block-badges">{excise_badge}
        <span class="badge badge-category">{_esc(category)}</span>
        {raw_badge}
        {status_badge}
        {updated_badge}
        {matched_badge}
      </div>

      <div class="standalone-location">
        <div>
          <div class="field-label">Block Name</div>
          <div class="field-value">{_esc(block_name)}</div>
        </div>
        <div>
          <div class="field-label">Address</div>
          <div class="field-value">{_esc(address)}</div>
        </div>
        <div>
          <div class="field-label">Bidding Date</div>
          <div class="field-value tabular">{_esc(start_dt or "—")}</div>
        </div>
      </div>

      <div class="stat-boxes">
        <div class="stat-box stat-box-reserve">
          <div class="stat-box-label">Reserved Price (Rs.)</div>
          <div class="stat-box-value tabular">Rs. {reserved_price}</div>
        </div>
      </div>
    </section>

    <section class="standalone-users-section">
      <div class="section-heading">
        <h2>Registered / Receipt Upload Users ({len(users)})</h2>
      </div>
      {users_html}
    </section>
  </main>

  <footer class="site-footer">
    <span>Item ID: {_esc(auction['auction_item_id'])} • Saved for offline &amp; GitHub Pages viewing</span>
    <a class="footer-back-link" href="../index.html">← Back to All Blocks</a>
  </footer>
</body>
</html>
"""


def generate_all_pages() -> int:
    master = json.loads(MASTER_JSON.read_text(encoding="utf-8"))["auctions"]
    scraped = json.loads(SCRAPED_JSON.read_text(encoding="utf-8"))
    registry, _ = build_data.build_outputs(master, scraped)

    BLOCKS_DIR.mkdir(parents=True, exist_ok=True)
    count = 0
    for auction in registry["auctions"]:
        out_path = BLOCKS_DIR / f"{auction['auction_item_id']}.html"
        out_path.write_text(render_block_page(auction), encoding="utf-8")
        count += 1
    return count


def main() -> None:
    count = generate_all_pages()
    print(f"Generated {count} standalone block pages in {BLOCKS_DIR}")


if __name__ == "__main__":
    main()
