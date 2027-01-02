# Closet

Romy's private closet app: a static PWA (GitHub Pages) that stores everything in her own Google Drive.

- **Private storage**: Google Drive REST v3 from the browser, OAuth scope `drive.file` only (the app sees only files it
  created). Folder `Closet (app)` with `Originals` (unchanged bytes), `Cutouts`, `Thumbs`, `Display copies`, `Removed`,
  plus `closet-catalog.json`. `?test=1` uses a separate `Closet (app) TEST` folder; `?local=1` is a device-only demo
  with an in-memory Drive (nothing saved).
- **On-device AI**: clothing type with Marqo-FashionSigLIP + a provisional 0.020 margin policy (uncertain → "Check
  type", never a guess); background removal with IS-Net (fp16-stored, self-hosted) or U²-Net-p fallback. Photos never
  go to any third-party service.
- **Never deletes**: removing an item marks it removed and moves its files to `Removed`.
- No analytics, no third-party hosts beyond Google APIs, jsDelivr (pinned ONNX Runtime) and Hugging Face (pinned model).

This repository is public and contains **code only** — no photos, no wardrobe data, no secrets. The OAuth client ID in
`config.js` is a public browser client identifier (no secret).

Tests: `npm test` (Node, mock Drive). See `models/MODELS.json` and `NOTICE.txt` for model provenance and licenses.

## Sizes and filters

Both closets have multi-select **Size** filters below the category filters. Sizes combine with OR; category and size combine with AND.
Romy Pfeifle's chips are the sizes recorded on her items. Elsie's chips are age ranges: 0-6M, 6-12M, 12-18M, 18-24M, 2T/2Y (24–36 months), 3T+ (36 months and up).
Only buckets or sizes present in that closet are shown, plus any currently selected chip. **Other** includes missing sizes and, for Elsie, unreadable sizes. **All** clears the size filter.
Selections are kept separately for each closet for the browser session.

Any recorded size can match. Ranges match buckets only when they share more than an endpoint, so 12-18M matches 12-18M only.
A single month on a shared boundary matches both neighbors, so 12M matches 6-12M and 12-18M.
Whole toddler/year sizes cover that year (2T and 2Y = 24–36 months). The main size label is used; a parenthetical size is used only if the main label cannot be read.
On an item, tap **Size** to choose several sizes or add a custom one, then **Save sizes**. Only that save writes the new `sizes` array and joined `size` text; loading never migrates items.
