# Kleinanzeigen Watcher

A personal service for finding Kleinanzeigen listings that fit a buyer's request and assessing their value.

## Language

**User**:
A person the service runs for. Each user has their own Telegram bot, private chat and database, and never sees another user's watchers or alerts.
_Avoid_: Tenant, account

**Search request**:
The buyer's original description of what they want, including any requirements and preferences. Its wording is preserved even when later amendments change the current criteria.

**Request amendment**:
A subsequent instruction that changes an existing search request's requirements or preferences. It is retained alongside the original request.

**Current criteria**:
The requirements and preferences obtained by interpreting the original search request together with its amendments. These are the reference for judging whether a listing matches what the buyer currently wants.

**Non-negotiable requirement**:
A requirement the buyer explicitly makes mandatory, including any stated exceptions. It needs positive supporting evidence before a listing can be an acceptable match; uncertainty about it cannot be waived with a disclaimer.

**Watcher**:
A named, saved recurring search associated with a search request and its current criteria. It can combine multiple keyword searches for the same buying intent.
_Avoid_: Subscription

**One-time search**:
A search that returns acceptable matches for a search request without creating a watcher.

**Listing**:
A seller's advertisement on Kleinanzeigen, including its description, pictures, price, and location.
_Avoid_: Product (a product can appear in many listings)

**Discovery baseline**:
The listings that already existed when a watcher was created or last changed. Only a few of them are introduced; afterwards only newly published listings can alert.

**Relisted item**:
An item advertised again under a different listing ID. It is treated as a new listing, even when its text or pictures resemble an earlier advertisement.

**Catch-up**:
The results published while a watcher was paused, presented when it resumes. Acceptable matches are collected into a compact summary.

**Criteria plan**:
A cached compilation of the current criteria into fact questions, research tasks and photo tasks that guides each listing assessment. It is compiled once per watcher revision.

**Listing assessment**:
The single model call that reviews a listing's description, photos and external facts and decides both its fit and its value.

**Acceptable match**:
A listing that fits the search request well enough to show the buyer. A promising listing with an unresolved ordinary requirement may qualify when the uncertainty is disclosed, provided every non-negotiable requirement is supported; evidence that it fails a hard requirement disqualifies it.

**Possible match**:
A promising listing whose fit remains uncertain because relevant evidence is missing, unclear, or incomplete. It can be shown as an acceptable match when its unresolved requirements are stated explicitly and none is non-negotiable.

**Value assessment**:
A separate judgment of how attractive a listing's price is, informed by comparable prices when available and otherwise by a clearly labeled educated estimate. An acceptable match does not need to be a bargain unless the search request explicitly requires one.

**Estimated value**:
An educated assessment of an item's worth when usable price comparisons are unavailable. It is identified as an estimate rather than presented as an observed market price.

**Match alert**:
A compact message presenting an acceptable match, its main picture, listing link, relevant details, and explanation of the fit. One listing can match multiple watchers while receiving a single automatic alert.
