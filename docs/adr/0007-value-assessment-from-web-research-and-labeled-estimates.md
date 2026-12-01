---
status: accepted
date: 2026-09-11
---

# Value assessment from model web research and labeled estimates, without an eBay integration

The owner wanted each match rated as a deal, using new-product prices and eBay comparisons. No automated source of sold prices is available to this service, so value is judged by the model during its assessment, using live web search:

- **Price categories.** Asking prices, sold prices, current new offers, historical retail prices and estimates are kept distinct. Historical retail or a newer replacement model is never presented as the current new price of the exact item.
- **Verdicts.** The verdict is `bargain`, `fair`, `expensive` or `unknown`.
- **Estimates.** When no usable comparisons are found, the model makes an educated estimate, preferably a range, and the estimate is visibly labeled. Prices, sales and citations are never invented. `unknown` is only for cases where even a meaningful estimate is impossible.
- **Explicit bargain requests.** A labeled estimated bargain is enough. The owner rejected requiring real comparison prices. A fair or expensive listing does not count as a bargain just because it is under budget.
- **Ordinary requests.** These qualify on fit alone. The value verdict informs the buyer but does not filter.
- **Budgets.** A budget limits the item's asking price only. Shipping and fees are shown separately unless the owner explicitly asks for a delivered total.

## Why there is no eBay or price-API integration (as of September 2026)

- eBay Marketplace Insights, which has sold prices, is closed to new users.
- The Finding and Shopping APIs were shut down in February 2025.
- The Browse API returns only active asking prices and requires partner approval.
- eBay's API license requires prior written consent before data from restricted APIs is fed into non-eBay AI.
- Product Research (formerly Terapeak) is a manual tool for sellers, not an API.
- idealo's documented API is for merchants managing their own offers, not for querying other sellers' prices.

## Consequences

Value verdicts are only as good as the model's web search, and they can vary from run to run. Adding a structured price source later requires a new decision covering its access and whether its data may be fed into AI.
