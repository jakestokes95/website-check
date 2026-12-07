# Weekly website check

Checks apollomusic.co.nz and encoreschoolofmusic.co.nz every Monday.

1. **GitHub Action** (`.github/workflows/weekly-check.yml`, Mondays ~6:17am Prague) opens both sites in a real
   headless browser, visits every page it can reach from the menus, takes desktop and phone screenshots, checks
   images, links, embeds, forms and their spam checks, old Google links (`old-links.txt`) and www/non-www.
   It only looks: it never submits forms, logs in, books or pays. Results land in `results/`.
2. **Claude scheduled task** ("Weekly website check", Mondays 7:39am Prague) reads `results/`, looks at the
   screenshots, judges what's broken or out of date, checks that real enquiries are still arriving from the
   forms, and emails the report to jake@apollomusic.co.nz.

Run it by hand: Actions tab → Weekly website check → Run workflow.
