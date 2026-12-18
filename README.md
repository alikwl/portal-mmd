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

## Updating Data

```bash
python scripts/build_data.py
python -m unittest discover -s tests -v
```
