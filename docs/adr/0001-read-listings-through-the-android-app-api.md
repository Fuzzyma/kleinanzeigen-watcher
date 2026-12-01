---
status: accepted
date: 2026-09-11
---

# Read listings through the Kleinanzeigen Android app API

Kleinanzeigen has no documented buyer search API. We read listings through the JSON API the Android app uses: `GET https://api.kleinanzeigen.de/api/ads.json` for search and `/api/ads/{id}.json` for details. Each request carries the app's built-in default client credential as HTTP Basic authorization. This credential is shared by every installation of the app and is not tied to a person's account. We chose this over parsing the website because the API returns structured listings, stable IDs and server-generated paging, and it needs no personal account.

## Evidence (September 2026)

- Without authorization, search and detail requests returned HTTP 401 with a Digest challenge. With the default client credential from app version 2026.36.0, all of the following returned HTTP 200:
  - search with category, location, radius, maximum price and newest-first sort;
  - the server's `rel=next` continuation page, which returned different listing IDs;
  - full details;
  - the main image from `img.kleinanzeigen.de`, which needs no authorization.

  No username, password, account token, installation ID, TLS impersonation or device attestation was needed.
- The app builds the credential by joining two built-in strings as `client-id:client-secret` and Base64-encoding the result. The README explains how to extract it from your own installed app. The value is never committed. It is kept in a secret file that only the app container reads.
- Search results contain shortened descriptions. For one tested listing, search returned 250 characters and the detail endpoint returned 804. The `_in` parameter selects which fields come back. It is not a search filter.

## Considered options

- **Parse the public website.** Small unauthenticated reads worked, but the page markup is not a contract. Results mix in promoted and bumped ads and a separate nearby-area section. `robots.txt` disallows many of the paths we would need.
- **Native saved-search email or push alerts.** These need an account. Their content and delay were unverified, and they offer no webhook or management interface.
- **Ask Kleinanzeigen for written authorization or an agreed interface.** Their terms (effective 17 February 2024) require express written consent for automated collection. No agreement exists. The owner chose direct access with this known.
- **Have the owner forward listings by hand.** This gives up autonomous `/watch` and complete `/search`.

## Consequences

- The credential and endpoints are an undocumented dependency, and a later app release can change them. An authentication failure is reported to the owner immediately. A source failure is never treated as an empty search.
- Because search descriptions are shortened, listings are assessed only after a separate detail fetch.
- The credential is sent only to the API host and never follows arbitrary continuation URLs.
- Source traffic is paced separately from model concurrency: one request at a time, a configurable minimum delay, and shared backoff.
- HTTP 403 with the title `IP-Bereich vorübergehend gesperrt` means Kleinanzeigen has temporarily blocked the IP range. Other users of that range can trigger the block. It is treated as a temporary outage, not a credential failure. Requests pause for at least an hour (longer if `Retry-After` says so), the pause survives restarts, and the incident appears in `/status` without a Telegram warning. Blocks are waited out, never bypassed by changing identity.
- A listing is identified by its source listing ID. Its position in results says nothing about whether it is new, because promotions and bumps resurface old ads.
