# Auction Dashboard — Sandbox / Testing Project

Internal UI testing and prototyping project for a responsive web dashboard featuring:

- Client-side filtering, search, sorting, and mobile-responsive card/table layouts
- Optional login gate and real-time feed integration via Supabase Realtime
- Standalone detail page generator and automated unit tests

## Local Verification

```bash
python -m unittest discover -s tests -v
node --check app.js
```

## Notes

- Environment-specific keys, raw exports, and local browser tools are intentionally excluded via `.gitignore`.
- This repository is maintained for testing and evaluation purposes only. Do not commit credentials, tokens, or sensitive personal records.
