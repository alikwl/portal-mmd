# Punjab Mines E-Auction — Registered Users Directory

Mobile-responsive static website displaying all 70 auction blocks organized by mineral category, including:

- **Block Name**, **Address**, and **District**
- **Reserved Price (Rs.)**, **Maximum Bid (Rs.)**, and **No. of Bids** summary boxes
- **Registered / Receipt Upload Users** (including empty blocks marked as `Empty (0)`)
- Search, category chips, district/status filters, repeat-bidder badges, and CSV/JSON export

## Host on GitHub Pages

1. Keep `70 links.json` **excluded** (it is already listed in `.gitignore` because it contains private login account metadata).
2. Create a GitHub repository and push this folder:
   ```bash
   git init
   git add index.html styles.css app.js data/ blocks/ .nojekyll .gitignore README.md
   git commit -m "Add Punjab Mines E-Auction mobile-responsive directory"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
3. In GitHub: **Settings → Pages → Source: Deploy from a branch → Branch: `main` / `/ (root)` → Save**.

> **Privacy note:** `data/registered_users.json` and `data/registered_data.js` contain phone numbers and CNIC numbers extracted from the auction portal's Registered / Receipt Upload Users table. Consider using a **private** repository (or masking CNIC/phone fields) if you do not want those publicly indexed.

## Live Bids (Supabase Realtime)

The dashboard connects read-only to Supabase Realtime (`public.live_bids`) so every phone/laptop sees live bid updates automatically without refreshing.

To feed live bids from your logged-in `mmdeauction.punjab.gov.pk` tab:
1. Open your git-ignored local copy `scripts/live_feeder.local.js` (or copy `scripts/live_feeder.example.js` and insert your private feeder key).
2. Paste its contents into Chrome DevTools Console (`F12` → Console) on any logged-in `mmdeauction.punjab.gov.pk` tab and press **Enter**.
3. It polls today's **35 Dec 21 auctions** every 6 seconds (change `TARGET_DATE` for `2026-12-22`, `2026-12-23`, `2026-12-24`, or `"all"`).
4. Stop anytime by typing `stopLiveFeeder()` in Console.

> Your `mmdeauction.punjab.gov.pk` auth token never leaves your browser tab, and the private feeder key is never committed to GitHub.

## Fast 5-Second Refresh (Use All Day)

Instead of opening all 70 pages one by one:

1. Open any logged-in tab on `https://mmdeauction.punjab.gov.pk`, press **`F12` → Console**, paste [scripts/console_refresh.js](scripts/console_refresh.js), and press **Enter**.
   - Scans all 70 blocks in **~4 seconds** and downloads `fresh_70_scan.json` (read-only; never touches or saves your login token).
2. Double-click **`update.bat`** (or run `python scripts/fast_update.py`).
   - Maps all known users instantly from `data/participants_cache.json`
   - Prints the exact diff (`+added / -removed` per block)
   - Lists the minimal URL(s) to open in Chrome ONLY if brand-new unmapped `user_id`s appear
   - Rebuilds `data/*` and regenerates all 70 pages in `blocks/` in under 1 second

## Updating Data Manually

```bash
python scripts/build_data.py
python scripts/build_pages.py
python -m unittest discover -s tests -v
```
