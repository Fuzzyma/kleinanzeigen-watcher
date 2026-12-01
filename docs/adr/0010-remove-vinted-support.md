---
status: accepted
date: 2026-12-01
---

# Remove Vinted support; watch Kleinanzeigen only

Vinted was added as a second marketplace on 2026-09-19. Watchers could search both portals, and each portal had its own paging checkpoints and jobs. The service could not get reliable access to Vinted, so it was first disabled by default (`VINTED_ENABLED=false`) and has now been removed completely. This covers the adapter, the login and setup tooling, and portal selection in requests. Kleinanzeigen is the only source.

## Access attempts (September 2026)

Vinted's only official integration, Pro Integrations, is an allowlisted business API for inventory, orders and webhooks. It has no buyer catalog search. We tried four other routes:

1. **Website catalog API with anonymous cookies.** `api.vinted.de/svc-catalogue/items` works with cookies from the homepage, but returns HTTP 403 without them.
2. **Android app API with an anonymous guest token.** Search worked. The item-details endpoint rejected the guest token with `ANONYMOUS_VIEWER`, and rejected a website token with `WEB_NOT_SUPPORTED`.
3. **Signed-in sessions.** The Android password login returned an HTTP 403 DataDome challenge. The app handles this challenge with an embedded SDK that relies on touch input, a WebView and device signals. We also built a remote Firefox login driven from Telegram. It reached Vinted's real challenge, which then ended with "Deine Sitzung wurde blockiert". No authenticated session was ever established from the server.
4. **Anonymous public pages.** HTTP GETs of catalog and item pages, parsing the embedded Next.js data without running JavaScript. Pages were large, about 7.2 MB for a catalog and 2.1 MB for an item. This worked but needed constant defence:
   - pacing raised from 1.5 s to 5 s and then 10 s, slowing to 20, 40 or 60 s after a denial;
   - source-wide cooldowns of 15, 30 and 60 minutes;
   - anonymous sessions renewed after each cooldown.

   On 2026-09-21 the logs still showed 26 HTTP 403 refusals alongside about 675 successful catalog requests and 3,174 successful item requests. Sustained access was never established.

Vinted search also had no usable location filter, so pickup-only requests had to exclude Vinted automatically.

## Consequences

- Requests no longer select or restrict portals. A watcher is one set of Kleinanzeigen searches.
- Adding a marketplace again requires a new decision and a proven access path that works without accounts, without solving challenges and without evading blocks. A disabled, unmaintained adapter is not kept "just in case".
