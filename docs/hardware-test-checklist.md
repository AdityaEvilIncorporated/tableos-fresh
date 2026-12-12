# Hardware test checklist (owner)

Fill in as the Windows hub is built; each line has the expected result.

| # | Step | Expected |
|---|---|---|
| 1 | Install TableOS on the billing PC with the installer | App opens to first-run setup |
| 2 | Connect the hub to the live server with the outlet's pairing details | Tables screen shows; status bar "All changes synced" |
| 3 | Unplug the internet (keep the router on), take an order and bill it | Works; status bar shows "Offline: N changes waiting" |
| 4 | On a phone on the same Wi-Fi, open the hub address, pair, send an order | Order reaches the hub; KOT prints/previews |
| 5 | Reconnect the internet | "Syncing N changes…" then "All changes synced"; no duplicates in the browser POS |
| 6 | Restart the PC mid-service | All saved orders and bills are still there |
| 7 | Settings > Printer: Network, printer IP, Test print | Test print comes out with "TEST PRINT", outlet name and time |
| 8 | Switch the printer off, send to kitchen | Error names the printer address and says what to do; Retry works once it is on |
| 9 | Install on a second PC and restore | All synced data is present; invoice numbers continue |
