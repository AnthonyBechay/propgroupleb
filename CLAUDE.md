# PropGroup — Shared Backend & Central Back Office

> **This file describes `propgroupleb/`** — the single backend, the central back
> office, and the Lebanon storefront. It owns all property data, the CRM, and
> SEO generation **for both public sites**.
>
> **Read `../CLAUDE.md` first** — it holds the cross-repo rules (path
> disambiguation, `pnpm -C`, task routing, shared invariants) that apply to both
> repos. Its sibling `propgroup/` is the Georgia storefront (propgrp.com).
>
> Quick tell you're in the right repo: this one's
> `packages/db/prisma/schema.prisma` has **38 models**. `propgroup`'s has 4.

---

## Testing & verification — propgroupleb · backend + back office

- **Do NOT** run dev servers, `pnpm dev`, or previews unless explicitly asked.
- **Do NOT** run tests unless explicitly asked.
- For significant changes, verify with — **note the `-C`**, since the sibling
  repo uses the identical package names:
  ```bash
  pnpm -C ~/development/propgroup-platform/propgroupleb --filter web run build
  pnpm -C ~/development/propgroup-platform/propgroupleb --filter propgroup-backend run build
  pnpm -C ~/development/propgroup-platform/propgroupleb --filter web run type-check
  ```
  Each prints the resolved path — read it back to confirm the right repo.
- **After any dependency change**, also run
  `pnpm -C ~/development/propgroup-platform/propgroupleb install --frozen-lockfile`. The Dockerfile
  installs with that flag, so a `package.json` edit without a regenerated
  lockfile fails the deploy while building fine locally.
- **After changing anything on the public API**, verify the Georgia storefront
  still renders — it is a separate repo and its build won't catch a contract break:
  ```bash
  cd ~/development/propgroup-platform/propgroup && \
    SHARED_API_URL=https://api.propgrouplb.com node scripts/verify-shared-api.mjs
  ```

---

## Project overview — propgroupleb · backend + back office

- **Monorepo** (pnpm workspaces): `apps/web` (Next.js 15 App Router, React 19), `apps/backend` (Express 4)
- **Shared packages**: `packages/db` (Prisma schema + client), `packages/config` (Zod schemas, calculator formulas)
- **Database**: PostgreSQL + Prisma ORM
- **UI**: Tailwind CSS v4 + shadcn/ui. Component library is **local** to `apps/web` — there is no `@propgroup/ui` package (deleted).
- **Auth**: JWT in httpOnly cookies. Stateless — **no session store, no express-session**.
- **Storage**: Cloudflare R2: public bucket `propgroup-data` on `media.propgrouplb.com` (shared with propgrp.com), private bucket `propgroup-data-private` for chat media, `/api/files/*` proxy on the backend. See *Upload pipeline*.
- **Email**: Resend (optional — feature-gated on `RESEND_API_KEY`).
- **AI**: Anthropic SDK for property search conversation (feature-gated on `ANTHROPIC_API_KEY`).
- **Focus**: one back office, two public websites. See **Markets** below.

---

## Markets (read before touching any public query)

One database and one admin serve two public sites:

| Site | Shows |
|---|---|
| propgrouplb.com | `Building.country = LEBANON` |
| propgrp.com | everything that **isn't** Lebanon (Georgia today; Cyprus/Greece exist in the enum) |

**Both frontends call this backend.** propgrp.com runs in its own container but
against this API and database, including its admin. So market scope is decided
**per request, never per process** — an env var would be wrong for one of the
two sites whatever value it held.

`propgroupleb/apps/backend/src/utils/market.ts` owns it. `publicCountryFilter(req)` resolves,
in order:

1. `?country=` — explicit, and `?country=all` lifts the scope
2. **`X-Site-Scope: INTERNATIONAL`** header — the contract for propgrp.com. Works
   from the browser *and* from its server-side rendering, which an Origin-only
   scheme gets wrong: a Next.js server fetch sends no Origin header.
3. `Origin`/`Referer` matched against `INTERNATIONAL_ORIGINS` (default `propgrp.com`)
4. `SITE_SCOPE` env — last resort, correct only when a deployment serves one market

**A signed-in admin sees every market regardless**, which is what makes one back
office work. Add propgrp.com to `ALLOWED_ORIGINS`; auth cookies already use
`SameSite=None; Secure` in production, so cross-site login works.

**Which public endpoints actually apply it** (measured against live data — check
before assuming a new route is scoped):

| Endpoint | Scoped? |
|---|---|
| `GET /api/buildings` | ✅ `publicCountryFilter` — `?country=GEORGIA` and `X-Site-Scope` both work |
| `GET /api/listings` | ✅ `publicCountryFilter` via the header (`?country=` is not read here) |
| `GET /api/properties` | ✅ **since this was fixed** — it previously applied no filter at all |

`/api/properties` is public and used to return Lebanese and Georgian stock mixed
together (83 rows, both countries) — the one endpoint that leaked across
markets. **Any new public read route must call `publicCountryFilter(req)`.**
Grep for it when adding one.
- International is defined as "not Lebanon", never a fixed list — adding a
  country must never require a code change.
- Georgian stock lives in the same `Building`/`Unit`/`Listing` tables. There is
  no separate catalogue (one existed; it was removed as duplication).
- Location capture branches by country in `propgroupleb/apps/web/src/components/admin/LocationFields.tsx`:
  Lebanon uses the curated gazetteer (`propgroupleb/apps/web/src/lib/lebanon-locations.ts`), Georgia uses
  `GEORGIA_AREAS` from `propgroupleb/apps/web/src/lib/crm-locations.ts`. `mohafazat`/`caza` are Lebanese
  administrative divisions and stay null abroad.


---

## Serving propgrp.com (the Georgia storefront)

`propgroup` is a separate repo: a Next.js frontend plus a thin Express backend.
Its database holds four models — `User`, `AdminAuditLog`, `SiteContent`,
`SiteMedia` — and **no property data at all**. Everything else it reads from
here, or forwards to here.

What it consumes:

- **`GET /api/properties`** — its catalogue, in the **flat legacy `Property`
  shape**. This is the storefront contract: `/api/buildings` stays the native
  shape for the back office, and `/api/properties` folds
  Building + Unit + UnitOption + Listing + BuildingInvestmentData down via
  `propgroupleb/apps/backend/src/utils/property-mapper.ts`.
  Nothing in this repo consumes it — its own admin uses `/api/buildings`.
- `GET /api/properties/slug/:slug` and `GET /api/properties/:id` — project
  detail, same flat shape. The `:id` handler accepts **an id or a slug**,
  because the storefront links to `/property/{id}` from cards and
  `/property/{slug}` from its compare page.
- `GET /api/location-guides?country=GEORGIA`.
- `POST /api/contact` — **all** its leads, both the contact form and property
  enquiries, forwarded server-side. Property enquiries arrive with
  `Project enquiry: PG-#### — <title>` as the subject. It stores no leads
  locally, so this CRM is the only place they exist.

### View counting

`Building.views` is incremented only when `shouldCountView(req)` says a read is
a human page view — `apps/backend/src/utils/view-counting.ts`, applied at all
five increment sites (`buildings.ts` ×2, `properties.ts`, `listings.ts` ×2).

It used to fire on *any* read of a detail endpoint, which made the counter a
measure of machine traffic. The Georgia storefront's list page hydrates every
project through `/api/buildings/slug/:slug` (the list response truncates units),
so **one visitor to propgrp.com/properties recorded 18 views** — one per
project. With ISR and crawlers on top, projects reached ~37,000.

Rules:
- **Machine reads send `X-Prefetch: 1`** and are not counted. The storefront's
  adapter sets it on hydration.
- Obvious crawler user-agents and empty UAs are not counted.
- The check is **opt-out, not opt-in**: an un-instrumented caller still counts,
  so real traffic is never silently under-reported. If the number looks inflated
  again, look for a new machine caller that isn't sending the header.
- **Never increment a counter as a side effect of a data read** without this
  guard. Sitemaps, prefetch, warming and health checks all read the same
  endpoints.

### The flat `Property` contract

- **Price is derived, not stored.** Georgian stock has no `Listing` rows, so
  price comes from `min(pricePerSqm × areaSqm)` across the units' options.
  Verified: PG-1059 = 45 m² × $4000 = **$180,000**.
- **`price`, `propertyType` and bedroom counts cannot be filtered or sorted in
  SQL** — they are computed after mapping. The handler therefore maps the whole
  scoped match set (bounded at 1000), narrows in memory, and paginates from
  there, so `total` is the post-filter count rather than a misleading SQL count.
- **Units and options come back in the same query** (`FLAT_PROPERTY_INCLUDE`).
  Do not "optimise" that to a narrow select: without `units.options` and
  `units.areaSqm`, every price silently becomes `0` and every project's type
  falls back to `APARTMENT`. That is exactly the N+1 this mapper was moved
  upstream to remove.
- **`deriveUnitStats` hoists** the smallest unit's bedrooms/bathrooms/area onto
  the project, and exposes `minBedrooms`/`maxBedrooms`/`minArea`/`maxArea`, so
  storefront cards and range filters have something to read.
- **Default order is featured first, then newest** — the storefront's ordering.

Things to be careful of when changing this API:

Things to be careful of when changing this API:

- **`GET /api/buildings/:id/units` returns `[]`.** propgrp.com works around it by
  reading units from the building detail payload. Either fix it or leave it —
  but don't assume it works.
- **Numerics serialise as strings** (Prisma `Decimal` over JSON). Its mapper
  coerces defensively; anything new consuming this API must too.
- **`ref` is the reference code**, not `referenceCode`. Renaming it breaks
  propgrp.com's listing search, which matches on `PG-####`.
- **`Building.kind` is `STANDALONE`/`PROJECT`** — a building classification, not
  a property type. Don't repurpose it.
- **Adding a field to `Building` is free; renaming one is a cross-repo change.**
  `propgroup/apps/backend/src/utils/shared-mappers.ts` is the only consumer that
  matters, and it reads several candidate key names per value to survive drift.

### The SEO contract

`routes/ai-seo.ts` (`POST /api/ai-seo/generate`) and `routes/ai-property.ts` are
the **only** routes in either repo that may call Claude. Admin-gated, driven by the "Auto-write SEO"
action in `admin/buildings/BuildingForm.tsx`, writing `Building.metaTitle` /
`metaDescription` — which the Georgia storefront then treats as authoritative.

It is **country-aware** via `marketFor(country)`. It previously hardcoded
Lebanon — every prompt said "a Lebanese property platform" and required
`'Lebanon'` in the meta title — which is why the Georgian catalogue was never
given metadata: the output would have been wrong.

**Spend controls — `apps/backend/src/config/ai.ts`.** This file is the only
permitted importer of `@anthropic-ai/sdk` anywhere in either repo. Three
independent guards:

1. **Default-deny.** `isAiEnabled()` requires `AI_ENABLED === 'true'` *and* a
   key. Unsetting `AI_ENABLED` stops all spend without touching code.
2. **Hardcoded cheap-model allowlist** (`claude-haiku-4-5-20251001`).
   Deliberately not env-driven, so a mis-set variable cannot pick an expensive
   model.
3. **`createMessage()` takes no `model` argument.** Callers cannot pass one.
   Output is capped at 1,200 tokens (5,000 for filling a property) and each call logs its estimated cost.

**Why this exists:** `/api/ai-search` had three *unauthenticated* endpoints
calling Claude per request, behind only a 1000-req/15-min limiter — roughly
$16/hour from a single IP. With an API key that had leaked into a committed log
file, it cost ~$100 in 24 hours on a model this codebase never requests. The
feature, its admin panel, its settings route and its frontend entry points were
all removed; `/api/ai-search` now answers `410 Gone`.

**Do not** add another AI endpoint, import the SDK elsewhere, or reintroduce AI
search. The exceptions since then are chat auto-reply (see Known deferred work) and the property form (`ai-property.ts`). If a new AI feature is genuinely needed, it goes through
`createMessage()` and stays admin-gated.
---

## Properties, units and listings — how stock reaches the site

Three records, three jobs. Keep them apart:

| Record | Is | Owns |
|---|---|---|
| `Building` ("property" in the UI) | the place | title, location, photos, description, SEO, **visibility** |
| `Unit` | one thing inside it you could sell or rent | type (`kind`), bedrooms, area, floor, `lifecycle` |
| `Listing` | an offer on a unit (or a whole building) | price, currency, sale/rent, `status`, its own `visibility` |

A property with no live listing is on the site with no price. The property
type lives on the **unit**, not the building.

### Ready apartments abroad are apartments, not projects

Abroad used to mean "a project of repeatable unit types" everywhere. Since
2026-12 propgrp.com also carries **ready** stock: `Building.status` NEW_BUILD or
RESALE (off-plan whose handover has passed counts as ready on the storefront).

- **Units view** (`UnitsManager`): project view abroad only when off-plan **or**
  some unit is still `isUnitType`. A ready property with individual units gets
  the apartment view (own listing, owner, number). A ready one still set up as
  types shows a warning with "Make them individual apartments".
- **Selling**: a won deal takes stock off the market whether it is on a listing
  (`markListingSold`) or on the property (`markBuildingDealSold`, abroad only;
  the unit is found by the PG code in "Which apartment did they get?", or is the
  only one left). Once every unit abroad is SOLD the property gets `soldAt` and
  `HIDDEN` (`retireIfSoldOut`), because propgrp.com shows properties, not
  listings. Row action "Mark sold" does the same abroad. Types are never touched.
- `Listing.visibility`/`Building.visibility` are `PropertyVisibility`: there is
  no `PRIVATE`. `markListingSold` used to write it and threw on every sale.
- Storefront filter: "Ready to move in / Off-plan" in
  `propgroup/apps/web/src/components/properties/ProjectExplorer.tsx` (`?ready=`).

### Projects abroad: finishes, area, parking, payment plans

- **Unit types** come from `lib/property-types.ts` (`unitTypeGroups`). "One
  bedroom" is `kind: APARTMENT` + `bedrooms: 1`, not a new enum value. Types no
  longer offered still show on a unit that has one.
- **Finishing is a row, not a field**: `FinishingTable.tsx`, one row per finish
  and view with its own price per m² (white frame, black frame, turnkey). A
  project's unit has no furnishing.
- **`Unit.areaSqm` is the total the client pays for**; `livingAreaSqm` and
  `balconyAreaSqm` are its parts, and the total is their sum when both are set
  (`withTotalArea` in `utils/unit-fields.ts`).
- **`Building.parkingPrice`** (USD, one space): parking abroad is optional and
  paid, so units abroad never advertise parking of their own.
- **`Building.internalUrl`** is the "Developer link" (their sheet of everything for sale), office only.
  It is in `PRIVATE_FIELDS`; never put it in a mapper, a document or the assistant.
- **`Building.paymentPlans` is the only place payment terms are typed.** Each
  plan is a list of steps, each a share of the price (`percent`) or a fixed
  amount in USD (`amount`, per month for MONTHLY, with `amountFrom` and
  `period`). Without fixed amounts the shares add up to 100%; with them, the
  amounts pay for the rest (`planComplete`). Any plan that is not "cash"
  replaces the older fields (`investmentData.paymentPlan*`, an option's
  `initialPayment`/`paymentPlanDetails`) everywhere. The wording is in
  `payment-plans.ts`, kept identical in `apps/backend/src/utils`,
  `apps/web/src/lib` and `propgroup/apps/backend/src/utils`: change all three.

### AI on the property form (`routes/ai-property.ts`, admins only)

Added at the owner's request. **Each runs only on a click** (the owner does not
want tokens spent on every save). All go through `createMessage()` in `config/ai.ts`
(same cheap model, budget stop and usage page) and none edits a property.

- `POST /api/ai-property/payment-plan` reads a developer's message into steps.
  The rule-based `parsePaymentPlans` runs first and is free; this is a button. A
  number that is not in the message is dropped (`saidIn`).
- `POST /api/ai-property/check/:id` compares the saved description with the saved
  details. It answers
  from `Building.contentCheck` when nothing changed. A remark must quote words
  that really are in the description. "This is fine" is remembered (`dismissed`).
  Written with raw SQL so a check never moves a property up the website.
- `POST /api/ai-property/read` fills the form from pictures and/or pasted text
  (`FillFromCard.tsx`). `utils/property-reading.ts` cleans the answer: from text, a
  number that is not written there is dropped. A person ticks what to use; units
  wait in `pendingUnits` and are created on save. Only this feature may write
  5,000 tokens and take 75 s. Pictures are cut up in the browser
  (`lib/utils/ai-images.ts`) and are not stored.
- Different prices per m² for the same type are normal in Batumi (floor, view).
  The price box shows a range per type; never warn about it.

### Who can see what

- **`Building.visibility = HIDDEN` hides everything under it.** Public reads
  check it: `/api/buildings`, `/api/properties` and, since 2026-11-09,
  `/api/listings` (list, facets, `/slug/:slug`, `/:id`) through
  `PROPERTY_NOT_HIDDEN` in `routes/listings.ts`. Before that a listing kept
  its own `PUBLIC` flag and stayed on the site after its property was hidden.
- A listing is public only if it is `PUBLIC`, `ACTIVE` (detail pages also
  allow `UNDER_OFFER`/`CLOSED` for old links) **and** its property is not hidden.
- Staff see everything, but only if the request carries the login cookie. See
  the next section.

### Admin pages load their data in the browser

The `token` cookie is set by `api.propgrouplb.com` with **no `Domain`**, so it
belongs to the API host only. The browser sends it (`credentials: 'include'`);
the website's Next server **never receives it**. A server component that reads
`cookies()` and forwards `token` sends nothing, and the API answers as if to the
public.

That is what broke the property flow: hidden properties were missing from
`/admin/buildings`, and `/admin/buildings/:id` got a 404, opened an **empty
form**, and each save added a blank `VACANT` unit.

So every admin page that needs staff data is a client page using
`lib/api/use-admin-data.ts` (`adminGet`, `adminGetAllBuildings`,
`useAdminData`) and `components/admin/ui/LoadState.tsx`. **An edit form is
never rendered without its record.** Do not reintroduce a server-side
`cookies()` forward for staff data. (`/api/buildings` caps a page at 100;
`adminGetAllBuildings` walks the pages.)

### The ways stock gets created

1. **Admin, new property** — `/admin/buildings/new` → `PropertyForm`:
   `POST /api/buildings`, then `POST /api/buildings/:id/units` (the first unit),
   then optionally `POST /api/listings` ("Put it on the market now").
2. **Admin, existing property** — `/admin/buildings/:id` → `PropertyForm`
   (building fields, `PUT /api/buildings/:id`) + `UnitsManager` (units,
   finishes, and per-unit listings via `ListingPanels`).
3. **Admin, listings screen** — `/admin/listings/new` and `/admin/listings/:id`
   → `ListingForm`. Same `POST/PUT /api/listings`. Listings has no menu entry;
   it is reached from each property's row (tag icon) and from Units & pricing.
4. **Owner submission** — the public form (`/list-your-property`) or the chat
   assistant (`savePropertyOffer`, `source=CHAT`) creates a
   `PropertySubmission`. In `/admin/submissions` an admin reviews it, sets a
   price, and presses **Publish as hidden** (`POST /api/submissions/:id/approve`):
   one transaction creates `Building` (`source=OWNER`, **`HIDDEN`**) + `Unit` +
   `Listing` (`ACTIVE`). Nothing is public yet. The card then offers **Preview
   listing** (`/preview/listings/:slug`), **Show on website** /
   **Hide from website** (`POST /api/submissions/:id/visibility`), and **Edit
   property**.

`/api/properties` is **read-only** — the Georgia storefront's flat contract. It
used to carry a parallel set of create/update/delete routes for buildings,
units and options with no caller anywhere; they were removed, with the shared
`buildingSchema`/`unitSchema`/`unitOptionSchema` they used.

### Taking stock off the site

| Action | Where | Does |
|---|---|---|
| Hide / show | eye icon on the Properties row, Visibility in the form, Submissions card | `Building.visibility` only; listings untouched, so showing it again restores everything |
| Archive | row menu | hides the property **and** archives its open listings |
| Mark sold | row menu | units `SOLD`, open listings `CLOSED` |
| Delete | row menu | gone |

### Public links: `/listings/<LISTING slug>`, never a property slug

Lebanon's site pages are listings. A property slug under `/listings/` is a 404,
which is what "View on site" did. So:

- Link a property with `/property/<property slug or id>`; it resolves to the
  property's public listing (`GET /api/listings/resolve/:key`, which also takes a
  PG- code or an old slug). `/listings/<x>` falls back to the same resolver and
  redirects, so property links already sent to clients still open.
- A link sent to a client must be a **`PUBLIC`** listing. "Live" in
  `FLAT_PROPERTY_INCLUDE` means not `HIDDEN`, so it includes `ELITE_ONLY`, which
  the public page 404s. `toCard` in `catalogue.service.ts` picks its link from
  the public ones.
- A listing with no headline is slugged from its property (and unit), never
  `listing-<timestamp>` (`utils/listing-slug.ts`, the one slug generator).
- Renaming a listing pushes the old slug onto `Listing.previousSlugs`; the
  resolver matches it and the page redirects. The old `listing-<timestamp>` rows
  were renamed once on boot (`listing_readable_slugs_v1` in `crm-bootstrap.ts`).
  Never rename a slug without keeping the old one: it is already on WhatsApp.

### "Last modified" is a real edit, never a view

Both storefronts sort by last modified, then newest. `middleware/touch-listings.ts`
bumps `updatedAt` on a property and all its listings after any admin write under
`/api/buildings`, `/api/units` or `/api/listings`. View counts go through
`countBuildingView()` (raw SQL) so a visit never moves a property up. Don't
increment `views` with a Prisma `update`.

### Manual order comes first (Admin → Storefront order)

`/admin/storefront-order` pins rows to the top of each site, in a chosen order;
unpinned rows keep the last-modified sort. Each site ranks what it lists:
`Listing.sortRank` for propgrouplb.com, `Building.sortRank` for propgrp.com.
`STOREFRONT_DEFAULT_ORDER` (`utils/storefront-order.ts`) is the public default
in `/api/listings` and `/api/buildings`; `/api/properties` applies the same rank
in memory before its featured-first rule. `PUT /api/storefront-order` writes
ranks with raw SQL so a reorder never bumps `updatedAt`. An explicit `sortBy`
(price, views…) ignores the manual order.

### Viewing agreements are bilingual

`config/viewing-terms.ts` holds every clause in English **and** Arabic (the
Arabic prevails, clause 13); change both together and bump the version. Stored
text marks the Arabic with `[ar] ` lines; English-only records predate it and
must stay English-only on screen and in the PDF. The PDF embeds Noto Naskh
Arabic from `apps/backend/assets/fonts/` via `@pdf-lib/fontkit` and lays Arabic
out right to left itself. It prints Arabic without vowel marks: fontkit 1.1.1
crashes positioning them.

### Preview

`/preview/listings/:slug` renders `components/listing/ListingDetailView.tsx`,
the same component as the public `/listings/:slug`, with a banner saying
whether it is live. It loads in the browser with the staff cookie, does not
count a view, and is disallowed in `robots.ts`. A visitor gets "not found".

---

## Reference codes

Human codes clients quote back over WhatsApp. `apps/backend/src/utils/reference.ts`.

- `PG-1042` a property · `PG-1042-2` a unit inside it.
- **One prefix on purpose.** Property type is mutable; a code must not be. The
  type badge sits next to the code anyway.
- A single-unit property shows just `PG-1042` — the `-1` adds nothing. The
  suffix appears only where several units must be told apart.
- Numbers come from a Postgres sequence, so a deleted code is never reissued.
- Listings have **no code of their own** — a listing shows the code of whatever
  it sells (`lib/reference.ts` on the web side).

---

## CRM (`apps/web/src/app/(admin)/admin/crm/**`)

**Today** is what is booked and due; **Deals** tracks each deal. The
**Overview** (state of the business) is on the Dashboard (`/admin`), not in the
pipeline; its ad account panel is Settings → Meta ads (`/admin/settings/ads`)
and AI spend is Settings → AI usage. **Clients** (`/admin/clients`) is the
directory. Plus a drawer per client.

**Menu (since 2026-12-12): Sort · Following up · Today · Calendar · Deals ·
WhatsApp · Clients.** `/admin/crm` is **deals only**; people before a deal are
worked in Sort and then live in Following up. Stages keep the same names in every
market filter; a deal says "Meeting booked" or "Viewing booked" for its own
market. Today is its
own page, `/admin/crm/today` (`?view=today` redirects there). The
`/api/crm/pipeline` people buckets below are unchanged and still feed Sort,
Today and the board's counts.

**Sort** (`/admin/crm/sort`, `crm/SortView.tsx`, first in the menu with a
badge) clears the people backlog one person at a time: the chat on the left,
big decision buttons on the right (book, ping 3d/1w/1m, checking, not
interested, noise, skip; keys 1–7). The queue is `GET /api/crm/pipeline/sort`:
everyone in **To answer**, plus Assistant/With you threads silent 3+ days with
no ping planned. It shares `loadPipeline()` with the board, so the two never
disagree. A decision waits 5 s before it is posted (`/pipeline/:id/action`) so
Undo needs no server reversal; the next decision, hiding the tab or leaving
sends it at once. Reply and follow-up go through the inbox routes.
Website forms feed Sort too: a new sender becomes an `INQUIRY` client (already
"To answer"); **a client we already know who sends a form gets a ping due now**
(`website-intake.service.ts`), and due pings from the last 30 days are in the
pipeline query, so they land in Sort with what they asked about. Any decision,
logged call or inbox reply runs `markWebsiteItemsHandled()`
(`services/website-items.service.ts`): their NEW inquiries go IN_PROGRESS and
unread contact messages are marked read, so those badges clear. An inbox reply
also clears a ping that had come due. Sort's **Owners** tab (admins only,
`GET /pipeline/sort/submissions`) walks PENDING owner submissions: start review
(IN_REVIEW) or reject; pricing and publishing stay on `/admin/submissions`
(`?open=<id>` expands one). The Sort badge counts both.
Sort's **Planned** tab (`GET /pipeline/sort/planned?since=<phone midnight>`)
reads decisions back from the database, never from page state: *Done today*
from `AdminAuditLog` (PIPELINE_ACTION, LOG_LEAD_CONTACT, INBOX_REPLY, and
CREATE_OPPORTUNITY past SHARED; one line per person per kind, with who did
it), *Ping later* = open leads with a future `nextContactAt` grouped by day,
*On hold* = `holdAt` set. Keep the audit action names stable: renaming one
drops it from this list. Swipe in Sort counts only a clearly sideways swipe
(|dx| ≥ 90, |dy| ≤ 50) that does not start on `[data-noswipe]`, a field or media.

**Active, not "open".** `utils/client-activity.ts` (`activeClientWhere`) is the
one definition of a client in play: a live deal, a chat or logged contact in
30 days, a follow-up planned, on hold, or new in 30 days. Open-but-none-of-that
is *dormant*. The Overview, the Dashboard and the Clients page count active
clients; counting every record never closed said "125 open clients" for a
board of a few dozen. `GET /api/crm` rows carry `active`.

**On hold** (`Lead.holdAt`/`holdKind`/`holdNote`, a board column): *Checking
for them* (we owe them an answer), *Send them something* (`SENDING`; the note
saying what is required, and Today lists them at once) or *Park for now*, with a
note, from any Move menu. The same menu assigns the client. Only a person sets
it; every other move, and a deal reaching a viewing (`syncLeadStatus`), clears it. A message they sent before the hold does not
make them "To answer"; a newer one does. Today lists checks older than 2 days.

**Following up** (`/admin/crm/following`, `crm/FollowingView.tsx`) is where people
go once sorted: to send, checking, talking, planned (pings and calls), parked,
assistant, gone quiet. It reads the same `GET /pipeline` as Sort, so nobody is in
neither place. `loadPipeline()` includes anyone on hold or planned for later, even
with no chat or with a live deal.

**Deals** (`/admin/crm`, `crm/DealTracker.tsx`) is a list ordered by what each deal
needs next: needs you now, no next step, coming up, closed. `LeadOpportunity.nextStep`
/ `nextStepAt` hold the plan; a booked viewing counts as its own next step. It
replaced the kanban board (the owner found it confusing): do not bring columns,
tiles or a funnel back.

**Calendar** (`/admin/crm/calendar`, `GET /api/crm/calendar`) shows calls and
`VIEWING_BOOKED` deals plus the company's other Google events, in Beirut time. It
stores nothing of its own.

**Company Google account** (Settings → Google account, admins only):
`services/google-account.service.ts` holds the one OAuth connection, separate from
"Sign in with Google" but on the same client. The refresh token is AES-GCM
encrypted in SystemSetting with a key derived from `JWT_SECRET`, so rotating that
secret means connecting again. Redirect: `BACKEND_URL/api/google/callback`.
- *Contacts* (`google-contacts.service.ts`, every 15 min): both ways, and `plan()`
  is the whole rule. `GoogleContactLink.base` holds what each side said after the
  last run; the side that differs was edited, and the CRM wins when both did.
  Contact notes only come in (`GoogleContactLink.note`, shown on the client card).
  Links are not on Lead, so a run with nothing new never moves `Lead.updatedAt`.
  Never deletes on either side, never renames a contact the team already had,
  never brings in a contact who is not a client.
- *Calendar* (`google-calendar.service.ts`, on each booking and every 5 min): both
  ways; the CRM wins a conflict. Event ids are derived from the booking, and
  `decide()` is the whole rule. **Any new code that books, moves or cancels calls
  `calendarChanged()`.** Busy events there are never offered as call times; with
  Google down, calls are offered as before.

**Gone quiet has no column.** The bucket still exists (`quietAt`), but the board
hides it; those clients are on the Clients page (Show → Gone quiet,
`?show=quiet`), linked under the board and from Today.

**The menu badges what is new**: WhatsApp (unread chats), Inquiries (`NEW`),
Contact messages (unread), Owner submissions (`PENDING`), from
`GET /api/admin/nav-counts`, polled each minute and on every page change.
Listings has no menu entry — it is reached from each property and keeps
Properties lit.

### The board is a pipeline of DEALS, not of people

`DealTracker.tsx` reads `GET /api/crm/deals` — one row per **opportunity**. A client with three deals appears three
times, deliberately.

This replaced a client kanban (`LeadBoard.tsx`, deleted) whose columns were
`lead.status`. That board could not express the thing the business does every
week — the same client viewing an apartment in Achrafieh while negotiating a
studio in Batumi — because one client collapsed into one card in one column,
and dropping them in "Negotiating" never said *which* property. It also
contradicted the rule two sections down, which was right all along.

So the two axes are now separate, and neither is allowed to impersonate the
other:

- **`lead.status` is a relationship.** Derived by `syncLeadStatus` from the
  client's live deals. Nothing drags it directly any more.
- **`opportunity.stage` is a deal.** This is what the board moves.

`INTERESTED` and `OFFER_MADE` share one **Negotiating** column — the
distinction is real on the deal, but as columns they split one conversation in
two and left both looking empty.

**The front of the board is people, not deals** (`routes/pipeline.ts`), sorted
by who owes the next message (since 2026-10-21): **To answer** (a person owes
them: handed over / promised a colleague, waiting on a reply the assistant will
not give, a lead form nobody called, a ping that is due) → **Assistant** →
**With you** (team talking, ball in their court) → **Gone quiet** (we spoke
last, 3+ days silent; off the board after 30) → **Ping later** (`nextContactAt`
in the future). A "New" column existed and was always empty — the assistant
answers in seconds. Person cards have a **Move to…** menu (start a deal at any
stage via `BookViewingModal`, ping later, **noise** = `ARCHIVED` +
`NO_RESPONSE` + chat archived, not interested = `LOST`) via
`POST /api/crm/pipeline/:id/action`. **The same Move menu is on the client card and the chat header** (`crm/ClientMove.tsx`, one wording for all three); the card's old Active/Viewing/Negotiating chips are gone — they set `lead.status`, which `syncLeadStatus` derives from deals and overwrote, and they never put a deal on the board. An inbound message reactivates
`ARCHIVED`/`LOST` clients (`messaging-intake.service.ts`). Property deals start at
**Viewing / meeting** (a viewing in Lebanon, an office meeting for abroad) →
Viewed / met → Negotiating → Reserved / paying → Closed. Shortlisted properties
(`SUGGESTED`, `SHARED` — picked or sent, nothing booked) are no longer cards:
the assistant sending ten projects made ten "Details sent" cards for one person,
which said nothing true. They are a count on the client's card and stay in the
drawer. The client directory is its own page, `/admin/clients`
(`CrmScreen mode="clients"`); `/admin/crm` is the board.

The older column naming, kept for the deal stages: **Enquiry → Details
sent → Viewing booked → Viewed → Negotiating → Reserved / paying → Closed**.
"Shortlisted" was replaced because it only described half of what lands there —
most deals start with a client asking about a property, not with us picking one.

**`RESERVED` exists because a sale abroad is a payment plan, not a signing.** A
Georgian client agrees, reserves the unit and pays instalments for months. That
sat wrongly in `OFFER_MADE` (the offer is settled) or `WON` (the money isn't
in). Viewing stages stay empty for those deals, which is correct — there is no
viewing.

**Deleting a client cascades to every deal they have.** `DELETE /api/crm/:id`
refuses unless `?confirmDeals=` echoes the exact count, because from a board of
deals an unlabelled bin reads as "remove this card" — and once did exactly
that. Removing one deal is `DELETE /opportunities/:oid`, on the card itself.

There is **one search box**, in the page toolbar, passed down as a prop. The
board and the client directory used to each own another one.

Commission is editable in place on a card. Chasing it through a drawer is why
so many closed deals had no figure against them. When none is recorded,
`dealCommission` forecasts from the asking price at `DEFAULT_COMMISSION_RATE`
and **labels it "est."** — never silently. It returns null rather than guess on
a non-USD price.

### Commission terms, brokers and accounting

`services/commission.service.ts` owns the rules; `routes/finance.ts`
(`/api/finance/*`, admin only) serves them.

- **Commission = price × (seller % + buyer %).** Each % comes from the deal
  (`LeadOpportunity.sellerPct`/`buyerPct`), else the project
  (`ProjectCommission` — kept off `Building` so public endpoints can never
  return it), else the market default in SystemSetting `commission_settings`
  (Settings → Commission: Lebanon 2.5 + 2.5, abroad 5.9 + 0).
- `commissionUsd` is worked out from those **only when the price or a rate
  changes in that save** and nobody typed a figure. Editing a viewing note must
  never overwrite a commission entered by hand. LBP prices are not converted.
- **A broker is paid one of three ways** (`brokerTakes`, his default on
  `Broker.takes`, changeable per deal): `SHARE` = `brokerPct` of OUR commission;
  `SELLER_SIDE` / `BUYER_SIDE` = that side's rate on the price, capped at the
  whole commission (he brought the seller, we brought the buyer).
  `brokerCutUsd` follows. A broker on deals is deactivated, never deleted.
- **A property can carry its broker** (`Building.brokerId`, the Broker picker
  next to Owner in the property form). A broker is not the owner: leave Owner
  empty rather than typing his name there. A deal on that property with no
  broker of its own gets him (`propertyBrokerTerms` in `commission.service.ts`)
  when it is created and again as it becomes RESERVED/WON, with his usual
  share and `takes`. An explicit "no broker" on the deal wins, and an inactive
  broker is not applied. `broker`/`brokerId` are in `PRIVATE_FIELDS`, so
  public reads never carry them.
- **Payment plan** (`downPaymentPct`, `planMonths`, `planStartAt`): down payment
  then equal monthly instalments. `expectedPayoutDate()` gives the month they
  reach `payoutAtPct` (50k, 20% down, 36 months, paid at 30% → 5 months in).
  Accounting's *Payment plans* list turns red past that month: chase the
  developer.
- **Recurring expenses** (`RecurringExpense`) are materialised as `Expense` rows
  whenever the books are read (`generateRecurring` in `routes/finance.ts`), keyed
  `(recurringId, period)` so it never doubles. Deleting a generated month skips
  it for good (`recurring_skips_<id>`). There is no scheduler to depend on.
- **Other income** (`Income`, `/api/finance/income`): money in that is not a
  CRM deal. Counted on its date in the same profit.
- **Accounting can correct a deal** (`PATCH /api/finance/deals/:id`: commission,
  broker cut, paid %, received date) — kept as typed, never recomputed.
  `?market=` narrows the books to one office; shared costs (`market: null`) are
  then reported apart, never split by a rule.
- **Payout threshold** (`payoutAtPct`, 0 = paid on closing): abroad we are paid
  once the buyer has paid 30%. It is stamped on the deal *as it becomes
  RESERVED/WON*, never onto older deals, so a changed default does not move a
  deal being paid off. `payoutStatus()`: WAITING → DUE → RECEIVED
  (`commissionReceivedAt`).
- **Accounting is on money received**: commission counts on
  `commissionReceivedAt`, net of the broker's cut; `Expense` rows (USD) on their
  date; tax is its own category so profit shows before and after it. Owed and
  waiting amounts are listed beside it and never counted as profit. Deals won
  before this existed were backfilled as received on their close date.
- The rates and the broker's cut are in `MONEY_FIELDS` with `commissionUsd`:
  they reveal it just as well.

**Card menus render on `<body>`** (`MenuShell` in `DealMenus.tsx`, a portal):
inside the client card a sticky tab bar on the same layer as the header
covered the Move menu.

**Flags.** `Lead.flaggedAt`/`flagNote`/`flaggedBy` paint every card of that
client red on the board (`POST /api/crm/pipeline/:id/flag`), from any Move menu.
**Not interested** also rules out the client's open deals (`CHANGED_MIND`); it
used to leave them on the board.

### Commission and `CRM_MANAGER`

`redactMoney` strips `commissionUsd` from every `/api/crm` response for a role
that may not see it (one `res.json` wrapper at the top of the router, not 24
call sites). `stripMoneyInput` drops it from every **inbound** body for the same
role, which matters for a second reason: the deal forms post every field they
render, so a `CRM_MANAGER` saving an unrelated edit on a closed deal used to
send `commissionUsd: null` and silently erase the figure an admin had recorded.

`GET /api/crm/earnings` is `requireAdmin`, not `requireCrm`.

**`soldPrice` is deliberately still visible to `CRM_MANAGER`** — it is the
client's number, not the agency's, and somebody running the pipeline has to know
what a property went for to price the next one. Hiding it once made the role
unable to do the job it exists for. A determined holder of the role can multiply
it by a commission rate and get an estimate; that is the accepted trade-off, not
an oversight.

Moving a deal to `VIEWING_BOOKED` does **not** invent a date. The card shows a
red "No date set" instead, for the same reason cadence-derived follow-ups were
ripped out: a date nobody agreed is worse than no date.

Vocabulary rules, learned the hard way:

- A client's status describes a **relationship**, not a deal. `WON` renders as
  **"Past client"** — you win a transaction, you don't win a person.
- **A live deal outranks a historical win.** Someone viewing their second
  property is not a past client. `deriveLeadStatus` checks live stages *before*
  WON for exactly this reason; the other order filed returning clients under
  "bought / sold" while a viewing sat booked for tomorrow.
- A past client **reactivates automatically** when you shortlist something new —
  keeping them is the point. `ARCHIVED` is excluded, because parking someone is
  itself a deliberate act.
- Deal stages (viewing, negotiating) belong to the **opportunity**, because one
  client can be viewing one property and negotiating another.
- There are **four intents**: buying, selling, looking to rent, renting out.
  An investor is a **buyer with a flag** (`Lead.isInvestor`), not a fifth type.
  `INVESTOR` remains in the DB enum only because Postgres can't drop a value.
- `Unit.isUnitType` marks a repeatable template ("1 bedroom" in a development
  many clients buy) rather than one specific apartment. Types never sell out —
  we broker stock, we don't own it. Which apartment a client actually got is
  recorded on the deal (`LeadOpportunity.soldUnitRef`).

- **`Lead.market` is a preference, not a wall.** It ranks a client's matches;
  it never hides the other market. A Georgian investor asking about a Beirut
  apartment is an ordinary conversation, and the CRM used to make it
  impossible — `/matches` filtered candidates by the client's market, so no
  Lebanese property could ever be shortlisted for them. Narrowing is now
  explicit and per-request (`?country=`).

Matching (`apps/backend/src/utils/lead-matching.ts`) scores on independent
criteria, but some misses are **fatal** rather than weighted: a different
property family, the wrong deal type, 2+ bedrooms short, or >50% over budget.
A strong location must never carry a property the client cannot use or afford.
Bedrooms aren't scored for investors or international stock.

---

## Visual conventions — propgroupleb · backend + back office

- Grey-first neutrals (slate/gray) with a subtle charcoal primary. Avoid strong navy-forward styling in new work.
- CSS variables: bare HSL triples in `:root`, wrapped with `hsl(var(--…))` in the `@theme inline` block.
- Use `pg-` prefixed utilities from `src/styles/design-system.css` where available.
- **Three layouts**: main site (navbar + footer), `/portal/*` (its own sidebar), `/(admin)/admin/*` (sidebar + header). Pick the right one — don't wrap portal/admin pages in the marketing navbar.

### Mobile rules (the admin is used from a phone)

- **Inputs must render at ≥16px below `md`.** iOS Safari zooms the whole page in
  when it focuses a smaller control and never zooms back out. `globals.css`
  applies `font-size: max(16px, 1em) !important` under 768px and on touch screens,
  so a `text-sm` field is safe. The `!important` is required: `@layer base` loses
  to Tailwind's utilities, and without it the rule did nothing.
- **Tap targets ≥44px** (`min-h-11`) on anything a thumb has to find. Icon-only
  buttons at `p-1.5` are 28px and get mis-tapped.
- **One navigation, two presentations.** `Sidebar` renders the desktop rail and
  the mobile drawer from the same list. It used to be two hand-maintained
  copies with different colours and different links.
- **`overflow-hidden` on a table wrapper clips, it doesn't scroll.** Use
  `pg-scroll-x`, or better, drop columns below a breakpoint and fold what
  matters into the first cell.
- **The content starts on the first screen.** Deals, Today, Clients and
  Properties each opened on a phone with a full screen of toolbar, tiles and
  dropdowns. Below `sm` the CRM toolbar is two rows (search + Add, intent +
  market as flags); the page switch and spreadsheet buttons are desktop-only
  (the menu has the pages). Properties folds its filters behind a Filters button.
  The client card's header scrolls away on a phone and only its tab bar (with a
  close button) stays pinned.
- **The Inbox app opens on what it had last time.** `lib/utils/inbox-snapshot.ts`
  keeps the chat list and the last 6 chats in `localStorage`, and AuthContext
  remembers the signed-in user (`pg-auth:user`), so a cold start draws at once
  while `/me` and the list refresh behind it. Both are wiped when the user
  becomes null (sign-out, or `/me` says nobody). A swipe that closes the chat
  must close it with `flushSync` before resetting the drag, or the chat flashes
  back over the list for a frame.
  iOS shows a black screen while it starts a Home Screen app unless a launch
  image matches the screen size exactly: `public/splash/launch-<w>x<h>.png`,
  listed in `admin/inbox/layout.tsx`, which also needs the
  `apple-mobile-web-app-capable` meta (Next only writes the generic one). A new
  iPhone size needs a new image there. AdminLayoutClient's loading screen draws
  the same logo, so the hand-over is seamless — keep the two in step.
- **`parsePagination` caps a page at 100.** Asking for `limit=500` silently
  returns 100. `CrmScreen` walks the pages of `/api/crm` (up to 500), opens a
  client that is not in its list by id, and the New deal picker also searches
  the server. Without that, Today's older clients did not open and "Nobody
  matches" invited a duplicate.
- **Touch has no HTML5 drag-and-drop.** The CRM board's drag works on desktop
  only; every card also carries a stage `<select>` below `lg`, and the board
  shows one column at a time there rather than seven 264px columns in a
  side-scroller.

---

## Caching strategy (important — read before adding any cache layer) — propgroupleb · backend + back office

The app was cleaned up from a round of broken `unstable_cache` usage. The rules now:

- **Marketing pages** (`/`, `/about`, `/properties`, `/invest-in-*`): use per-page ISR via `export const revalidate = <seconds>`. Typical value: `60`. Admin CMS edits must surface within that window.
- **Portal and admin pages**: dynamic (server-rendered on demand). Don't cache.
- **No `unstable_cache`** unless you **also** wire up `revalidateTag(...)` at every mutation site. Historically the app had six `unstable_cache` wrappers with typo'd tags (`property-property`, `favorites-user`) that could never be invalidated, silently serving 5–60 min stale data. They were deleted wholesale. If you add one, test invalidation.
- **Prisma → API → page** is already fast enough. Prefer per-page `revalidate` over per-query caching.
- **`/market-analysis` and `/portal/market-analysis` render on demand** (no
  `DATABASE_URL` at build), so their query runs per request. Aggregate in
  Postgres (`groupBy` / `aggregate`), never by pulling rows into Node — that
  page used to load every public building and every active listing on every
  visit to produce three numbers.
- **There is no `middleware.ts`.** It was a no-op returning `NextResponse.next()`
  matched against nearly every path, i.e. a 39 kB edge invocation per request
  that did nothing. Auth is enforced by the layouts and by the API. If you add
  one back, give it a narrow `matcher` and a reason.

---

## Prisma patterns — propgroupleb · backend + back office

- **Client location**: generated into `node_modules/.pnpm/@prisma+client/…/.prisma/client`. Regenerated automatically by the `postinstall` hook in `packages/db/package.json`, so `pnpm install` never leaves you with stale types.
- **Include strategy**: `apps/backend/src/utils/prisma-includes.ts` exports three levels:
  - `PROPERTY_LIST_INCLUDE` — narrow, for list endpoints (public cards, admin tables). No full `agent`, unit data restricted to `{ id }`.
  - `PROPERTY_DETAIL_INCLUDE` — full, for single-property endpoints.
  - `PROPERTY_WITH_STATS_INCLUDE` — detail + aggregated counts.
  - **Never** use detail include for list views — it balloons payloads and query times.
- **User selects**: `USER_SELECT`, `USER_AUTH_SELECT`, `USER_ADMIN_SELECT` — pick the narrowest one.
- **Reserved models** (in `schema.prisma` but not yet wired into routes): `Developer`, `PropertyInvestmentData`, `Subscription`, `PropertyReservation`, `PropertyAmenity`, `PropertyPriceHistory`, `Tag`/`PropertyTag`, `PropertyOffer`, `PropertyTour`, `Transaction`, `Notification`, `Message`, `SystemSetting`. They're intentional — future features. Do **not** remove them without product sign-off.

---

## Backend patterns (`apps/backend/src/**`) — propgroupleb · backend + back office

- **Routers**: one file per domain in `routes/*.ts`, all mounted in `index.ts`. Every new router must be imported + mounted there.
- **Handlers**: wrap in `asyncHandler(...)` from `utils/errors.ts` — surfaces rejections through the central error middleware.
- **Responses**: use helpers from `utils/response.ts`:
  - `sendSuccess(res, data, message?)`
  - `sendCreated(res, data, message?)`
  - `sendPaginated(res, items, pagination)`
  - `sendError(res, status, message)`
  - `sendNotFound(res, entityName)`
  - Don't write `res.status(...).json(...)` by hand unless you have a reason.
- **Pagination**: `parsePagination(req)` + `buildPaginationResponse(...)` from `utils/pagination.ts`.
- **Validation**: Zod schemas live in `schemas/index.ts`. Add new schemas there; use `.parse(req.body)`.
- **Env validation**: `utils/validate-env.ts` runs on boot. Required vars (`DATABASE_URL`, `JWT_SECRET`, `FRONTEND_URL`) throw in production if missing. Recommended groups (R2, Google OAuth, Resend, Anthropic) warn only. When adding a new feature, wire its env vars into `RECOMMENDED_GROUPS`.
- **Admin audit**: any admin mutation must call `logAdminAction(action, targetType, targetId, metadata, req)` from `middleware/auth.ts`. This populates `AdminAuditLog` for compliance.
- **Upload pipeline**: `services/upload.service.ts` writes to R2. Layout and rules (see `STORAGE-MIGRATION.md` at the workspace root):
  - Property media goes in **one folder per property**, named after its reference code: `properties/<PG-ref>_<slug>/{photos,unit-photos,videos,documents/<type>}/…`. Upload routes resolve the property with `resolveMediaOwner()` (`utils/media-layout.ts`) from the id/slug the form sends. Never key a folder on the slug or title alone: they change.
  - An upload on a property that isn't saved yet goes to `properties/_staging/<yyyy-mm>/…`; `adoptPropertyMedia()` copies it into the property's folder after the save (`middleware/adopt-media.ts` on building/unit writes, plus explicit calls in building create and submission approve). Approval also adopts owner photos from `chats/` / `submissions/`, because **a public listing must never point at chat media**.
  - Site chrome: `site/propgrouplb/{branding,general,users}/…`. Submissions: `submissions/<yyyy-mm>/…`. Chat media: `chats/<channel>/p-<hash>/<yyyy-mm>/…` (a hash, never the phone number).
  - Stored URLs: public files get the CDN URL (`urlForKey()` → `https://media.propgrouplb.com/<key>`, needs `R2_PUBLIC_URL`); chat media gets the proxy URL. `proxyBaseUrl()` throws in production if nothing is configured — don't fall back to `localhost:3001`.
  - **`chats/` is staff-only** (`isPrivateKey`): `/api/files` answers 404 without a staff login and never lets it be cached publicly, and `normalizeFileUrl` on the web never rewrites it to the CDN. It is written to `R2_PRIVATE_BUCKET_NAME` (no public domain); reads try it, then the public bucket.
  - **Old links redirect.** The December 2026 migration copied everything out of the old buckets (`propgroupleb`, `propgroup`; both deleted) and saved old key → new URL in SystemSetting `storage_moves_v1`. `/api/files` answers a moved key with a 301 (`utils/storage-moves.ts`). Keep that setting: WhatsApp messages and search engines still hold the old links.
  - The compose defaults are the live bucket names, so a setting deleted in Coolify can never point uploads at a bucket that no longer exists.

---

## Auth flow (do not break) — propgroupleb · backend + back office

- Signup / login hit backend, receive JWT in an httpOnly cookie named `token`.
- `authenticateToken` middleware decodes it on each request and attaches `req.user`.
- Logout is a single `res.clearCookie('token', …)` — stateless, no session to destroy.
- Google OAuth: Passport redirects to Google, callback sets the same JWT cookie.
- **Do not** add `express-session`, `passport.session()`, or `passport-jwt`. They were removed as dead code. JWT extraction happens inline in `authenticateToken`.

### The cookie is `SameSite=None`, so writes are Origin-checked

The API and both sites are different hosts, so the auth cookie has to be
`SameSite=None` — which means the browser attaches it to *cross-site* requests
too. CORS does not close that hole: a plain `<form>` POST is a simple request,
it is sent with no preflight, and an attacker never needs to read the response
to have already caused the write.

`index.ts` therefore rejects any non-GET request carrying an `Origin` that isn't
in `ALLOWED_ORIGINS`. Requests with **no** Origin pass — that is server-to-server
traffic (propgrp.com's SSR, health checks, curl), which cannot be a forged
browser request. **Adding a new frontend origin means adding it to
`ALLOWED_ORIGINS`, or every mutation from it 403s.**

## Roles and the back office

Five roles (`Role` in `schema.prisma`). Three reach `/admin`:

| Role | Gets |
|---|---|
| `CRM_MANAGER` | `/admin/crm` only. Never commission — see below. |
| `ADMIN` | The whole back office, commission included. |
| `SUPER_ADMIN` | …plus creating users, setting passwords, assigning roles. |

`apps/web/src/lib/permissions.ts` is the single source of truth on the frontend
(`canAccessAdmin`, `canAccessAdminPath`, `canSeeMoney`, `adminHomeFor`); it
mirrors `middleware/auth.ts` on the backend. `canAccessAdminPath` is an
**allow-list** of prefixes, so a page added later is invisible to `CRM_MANAGER`
until somebody decides otherwise.

None of it is a security boundary — the API enforces every rule. It only stops
the UI offering a door the server will slam.

### Creating users

`POST /api/users` (super admin) creates a working account: email, **password**,
role. This replaced an `/invite` endpoint that wrote a row with a null password
— which no login can ever match — and promised a setup email nothing sent.
`POST /api/users/:id/password` resets one; `PUT /api/users/:id` edits details
and rights. All three are audited, and none of them ever log the password.

The last active `SUPER_ADMIN` cannot be demoted, deactivated, banned or deleted.
There is no console to recover from that, and `db push` deploys have no seed
step that would put one back.

**User admin is called straight from the browser** (`lib/api/users.ts`), not
through a server action. The server actions that used to do it forwarded to
`apiClient`, which authenticates with `credentials: 'include'` — a browser-only
instruction. Inside a server action the fetch carried no cookie at all, so every
role change, ban and delete reached the API unauthenticated and 401'd.

---

## Frontend patterns (`apps/web/src/**`) — propgroupleb · backend + back office

- **Server components by default**; drop to `'use client'` only for interactivity.
- **API client**: `lib/api/client.ts` exports `apiClient` with typed methods for every endpoint. Add new methods here, don't inline `fetch` in components.
- **URL helpers**: `lib/utils/api-url.ts` — `normalizeApiUrl()` strips trailing `/api`, `normalizeFileUrl()` rewrites backend-proxy URLs to the CDN (never `chats/`, which stays on the staff-only proxy). Always route file URLs through `normalizeFileUrl` before rendering.
- **Contexts**: `AuthContext` (current user) and `ComparatorContext` (property comparison tray). Wrapped at the root in `app/layout.tsx`.
- **Dynamic imports** for heavy lazy-loaded client components: `dynamic(() => import('…'), { ssr: false, loading: () => null })`. Examples: `AIPropertySearch`, `CreatePropertyModal`, `EditPropertyModal`, `AIAssistantFab`.
- **Fonts**: `next/font/google` variable fonts only. Don't pass a `weight` array — that forces static weight files and bloats first paint.
- **Images are resized by Next's built-in optimizer** (`next.config.ts`, 30-day cache), not Cloudflare. A custom loader on Cloudflare Image Transformations (`/cdn-cgi/image/`) was removed on 2026-11-29: the free plan counts every photo × size as a monthly "unique transformation", and moving the photos to new addresses used the 5,000 up at once, so every photo answered 429. Don't bring it back without a paid Images plan.

---

## Share tokens — propgroupleb · backend + back office

Two mechanisms coexist in `routes/share.ts`:

1. **`ShareToken` table** (current) — supports `PROPERTY`, `UNIT`, `UNIT_OPTION` scope; revocable; audit-logged.
2. **Legacy `Property.shareToken` column** — single property-level token, still honored as a fallback for previously shared links.

The back office **no longer creates** share links: "Export / share" and the
proposal page were removed at the owner's request (Client documents do that job).
`GET /api/share/:token` and `/share/<token>` stay, because clients still hold links;
`DELETE` revokes one.

---

## What NOT to do — propgroupleb · backend + back office

- ❌ Add `unstable_cache` without testing tag invalidation (silent staleness trap).
- ❌ Add `express-session`, `passport-jwt`, `connect-pg-simple`, `@types/express-session` — removed as dead deps.
- ❌ Re-create `@propgroup/ui` — components live in `apps/web/src/components/`.
- ❌ Use `PROPERTY_DETAIL_INCLUDE` in list endpoints.
- ❌ Return raw `res.json({...})` without status when a helper exists.
- ❌ Skip `logAdminAction` on admin mutations.
- ❌ Hardcode `http://localhost:3001` for file URLs in production code paths.
- ❌ Reference `SESSION_SECRET` — it was removed.
- ❌ Reference `docs/` or `COOLIFY_DEPLOYMENT.md` — both deleted.
- ❌ Write a data migration as SQL only — deployment uses `db push` and will never run it. Add a `once(...)` step in `utils/crm-bootstrap.ts`.
- ❌ Scope an admin query to one market. Admins see every country; only public pages are scoped.
- ❌ Filter a client's matches by their `market`. It ranks, it doesn't exclude.
- ❌ Re-create a kanban keyed on `lead.status`. The board moves deals; a client
  is at several stages at once and a column per person cannot say that.
- ❌ Show a forecast commission without marking it as one.
- ❌ Let a role that can't read `commissionUsd` write it. Read and write are one
  decision (`canSeeMoney`), or a form post quietly wipes the figure.
- ❌ Hardcode `role === 'ADMIN' || role === 'SUPER_ADMIN'` in a component. Use
  `lib/permissions.ts`; the inline copies had already drifted apart.
- ❌ Call the API from a Next server action with `apiClient`. `credentials:
  'include'` does nothing on the server — the request goes out with no cookie.
- ❌ Add a fifth client "type". The four intents are fixed; anything else is a flag on the client.
- ❌ Put a deal stage on the client. Viewing/negotiating belong to the opportunity — a client can be at different stages on different properties.
- ❌ Add a shared `buildingSchema`/`unitSchema` to `schemas/index.ts`. The bodies are validated by the schemas local to `routes/buildings.ts` and `routes/units.ts`; a shared copy shadowed them once and fields added to it went nowhere.
- ❌ Fetch staff data in a server component by forwarding `cookies()`. The cookie belongs to the API host and never reaches the Next server — use `lib/api/use-admin-data.ts`.
- ❌ Render an edit form before its record has loaded. An empty form saves blanks over the record.
- ❌ Add a public listing read without `PROPERTY_NOT_HIDDEN`. Hiding a property must hide what it sells.
- ❌ Add a public read route without `publicCountryFilter(req)` — that is exactly how `/api/properties` leaked both markets.
- ❌ Rename `ref`, or repurpose `Building.kind` — `propgroup/apps/backend/src/utils/shared-mappers.ts` reads both, and breaking them breaks the Georgia storefront silently.
- ❌ Hardcode a country or market in a prompt, label or query — `marketFor()` / `publicCountryFilter()` exist so adding a country never needs a code change. The AI SEO prompt hardcoded Lebanon and silently produced unusable copy for Georgia.
- ❌ Assume propgrp.com has its own catalogue, leads or SEO. It has none — it reads this API and forwards leads here. Building a feature "for Lebanon only" in this repo usually means building it for both sites.

---

## Known deferred work (post-launch) — propgroupleb · backend + back office

- Token blacklist / refresh token rotation
- Soft deletes for Property, User
- Bulk CSV/Excel export for admin
- MapView (placeholder removed; needs a real mapping library before re-adding)
- PKCE for Google OAuth
- Portfolio page real data integration
- Field-level encryption for PII
- Wire up reserved Prisma models (Transaction, Notification, Message, …) when those features land
- **propgrp.com still runs on its own codebase and database.** The unified back office holds its data; pointing that frontend at this API is unfinished. Options: a compatibility layer exposing the old `Property` shape, or updating that frontend to `/api/listings`.
- Mobile: the marketing pages, portal and admin have had a responsiveness pass.
  Not re-checked on a device since — verify on a real phone before trusting it.
- No duplicate detection when adding a client by hand.
- **Meta messaging is back** — WhatsApp (via YCloud, coexistence), Instagram DMs and Lead Ads. `routes/webhooks.ts` receives (`/api/webhooks/meta` for Meta's own format, `/api/webhooks/ycloud` for the real WhatsApp number), `services/messaging-intake.service.ts` stores threads in `Conversation`/`ChatMessage` and creates a `Lead` only for ad-driven or form enquiries, `services/messaging-send.service.ts` replies, `routes/inbox.ts` + `crm/InboxView.tsx` are the CRM inbox. Coexistence requires Tech Provider status, so a business cannot self-onboard its own number — never add the real number in the Meta app's API Setup, it would be removed from the phone. Not built: media download, Messenger, comments. Nothing here has been exercised against live YCloud traffic yet.
- **The chat assistant is the second permitted AI use** (`services/auto-reply.service.ts`), added at the owner's request, and it runs on **Google Gemini** (`config/chat-ai.ts`), not Claude — Gemini takes voice notes as audio in the same call that writes the reply. Claude stays SEO-only, with one exception: when every Gemini model is unavailable, `fallbackReply()` in the same service has Claude write a plain holding reply (no stock search, no voice notes) so a client is not left in silence. It is triggered by public inbound messages, so it is off unless `AUTO_REPLY_ENABLED=true` and `GEMINI_API_KEY` is set, answers only ad/form leads unless `AUTO_REPLY_AUDIENCE=all`, is capped per thread and per day, and stops once a person replies. **One hard dollar stop covers every model and feature** (`utils/ai-budget.ts`: `AI_DAILY_BUDGET_USD`, `AI_MONTHLY_BUDGET_USD`) — both `config/ai.ts` and `config/chat-ai.ts` check it before each call. A reply is deliberately ONE message (text plus any properties under it), because Meta bills per message. Abroad it offers projects and never rentals; Lebanon is property by property with sale and rent kept apart (`CatalogueCard.deal`). Sending a property — by the assistant or from the Inbox — puts a deal on the board at "Details sent", and an ad naming a project opens an "Enquiry" (`services/deal-sync.service.ts`); deals only move forward from there. The model list in `chat-ai.ts` is hardcoded like the Claude one. It offers stock through `services/catalogue.service.ts`, whose `CatalogueCard` holds only what the public site shows — never load owner, commission or internal notes into it. What it learns about a client fills **empty** fields on the client straight away (`services/chat-client-update.service.ts`, `applyToLead`, with a NOTE in the client's history); only a detail that would replace a value already on file waits as a `LeadSuggestion` for a person. It never overwrites what the team entered. A client offering a property (owner or broker) is filed as an owner submission with `source=CHAT` and the chat's photos (`save_property_offer` → `savePropertyOffer`), so sellers appear in `/admin/submissions` next to the website form's. Every model call (Claude too) writes an `AiUsage` row, shown on the CRM Overview.
- **Off means off for the chat assistant.** Automatic replies never answer a message that arrived before the assistant was last switched on (`switchedOnAt` in the settings, `aiResumedAt` on a chat); "Step aside" also skips the quiet sweep and has no 24-hour limit on a team reply; and every off switch is re-checked just before sending. Only a person pressing "Reply now" gets past them.
- **A finish has one view** from a short list (`FINISH_VIEW_OPTIONS`: sea, panoramic sea, mountain, city), and each finish-and-view is its own row with its own price per m². `views` stays an array in the API so the storefronts did not change. Free-text notes can no longer be added; old ones show until removed. **`Building.distanceToSea`** is in metres and is the only distance the assistant may quote.
- **A renamed property keeps its old address.** Changing a title changes the slug; the old one goes into `Building.previousSlugs`, both slug lookups (`/api/buildings/slug/:slug`, `/api/properties/:id`) fall back to it, and propgrp.com's property page redirects to the current slug.
- **An ad lead gets something to look at by the second reply.** When the advert names no project, the assistant sends the best one or two from the preferred list with its first answer after the name instead of asking budget, bedrooms and features first. `isInvestor` is set only when the client's own words say investing (`INVEST_WORDS`, checked in code, because the prompt rule alone was ignored). A properties list the model types out instead of calling `send_listings` is still attached (`stripToolText` returns its refs), and markdown in a reply is turned into WhatsApp text (`whatsappText`). The answer to "what is your full name?" is saved by `noteNameFromReply` on every message, not only when the assistant stays out. WhatsApp's ready-made ad greeting (`AD_GREETING`) counts as an ad even when Meta sends no referral.
- **Lebanese, not Syrian or formal.** `LEBANESE_LATIN`/`LEBANESE_ARABIC` tell the model to stay Lebanese even when the client speaks another dialect or sends the formal ad greeting, and `languageProblem` catches what slips through in code: Syrian/Gulf Arabizi (`NOT_LEBANESE_LATIN`: "mesah'to", "bitall3", "kashfo", "teqsif", "hada") and formal Arabic script (`FORMAL_ARABIC`: "سأزودك", "يمكنك", "لدينا"). Either sends the reply through `rewriteLanguage` before it goes out. Add a word there only if it never occurs in Lebanese or English.
- **Serious clients go to the closer.** The `flag_ready_client` tool (named, polite, engaged, and asking to reserve, about the contract, a specific unit, a call or a visit, or with a clear budget and timing) calls `flagReadyClient`: the lead is flagged red "Ready to close: …" (`flaggedBy: 'Assistant'`), the people in the `closers` setting (Settings → Assistant → "Serious clients go to"; empty = whole team) are added to its assignees and get a `needs_you` push. Once per client: an existing flag is left alone, and it needs at least two client messages. The assistant does not pause; a closer's reply makes it step aside as usual.
- **One goodbye.** A thank-you/ok (`isClosingMessage`) that follows our answer to an earlier thank-you gets no reply ("Thank you" → "You're welcome" → "Thank you so much" stops there). Arabic goodbyes count too (`ARABIC_CLOSING`: "نشالله خير", "الله يخليك").
- **Texts like a person, not a call centre.** The prompt asks for one or two sentences under 40 words, bans stock phrases ("Thank you for reaching out", "I would be happy to", "To get started", "Feel free to"…), and says not to describe sent properties in the text (the cards do that). What still comes out long (over `BOT_LENGTH` = 300 characters, links excluded) or matches `BOT_PHRASES` goes through `shortenReply` on the economy model before sending; the shorter version is kept only if `languageProblem` still passes. The log line shows `shortened=` and `charsBefore=`.
- **Every word the assistant writes goes to the client.** `internalNote()` in `auto-reply.service.ts` and `stripToolText()` keep its notes off their phone. The model sometimes types a tool call as text (`update_conversation_summary(summary="…")`); only that part is cut and the reply still goes. Otherwise: text about "the client", a status or summary, or words copied from what it just recorded is not a reply. It is asked again once, then held back and the team is told. **A colleague's words win:** what the team told this client is passed in as fact over the catalogue. A project's "from" price is one unit in one finish (`priceNote` in `propertyDetails`), and furnishing goes by the finish. Accepting a chat suggestion ("Update client") sends nothing.
- **Links and properties come only from the cards.** The model sometimes writes properties out itself with a made-up link (`propgroup.com/properties/PG-1074`), and the real cards then went under it, so the client got each property twice. `removeTypedListings()` in `auto-reply.service.ts` cuts every typed property block, turns its codes into cards, and removes any link that is not the office map or one the client or a colleague wrote.
- **The free call is the next step, not more properties.** A 15-minute WhatsApp call, Mon–Fri 10:00–18:00 Beirut time (`services/call-booking.service.ts`; the hours are constants there). A booked call is the client's next contact with `nextContactKind='CALL'` and `nextContactBy` (who takes it), so it shows in Today ("Free calls"), on the board and on the card with no second calendar. Nobody is booked twice for the same 15 minutes. The assistant gets real free times in its context and books with `book_call`, but only **after** its reply has gone, so a reply held back never leaves a call the client wasn't told about. The person taking the call gets a push when it is booked and 10 minutes before. The client gets no automatic reminder (owner's choice). Settings → Assistant → "Free call" switches it on or off and picks who takes calls. Anything that moves or clears `nextContactAt` by hand (snooze, contact log, the form, a reply) clears the CALL marking: calls are moved with "Book a call", which checks the times. The assistant's approach (owner's direction, Dec 2026) is to go slowly: one property, only what they asked about, get to know them, then offer the call. The first reply answers with the project they asked about **and** asks for their name; it no longer holds the project back.
- **How the assistant sells is checked in code, not only in the prompt.** All in `auto-reply.service.ts`. The name is the only question in a first reply, and one property at most goes with it: no other context line may add a question there (a leftover "ask their budget" line beat the name rule). After two real questions (`isRealQuestion`, voice notes count) `callDue` makes the free call part of that reply, once per chat. `salesProblems()` catches promises that prices will rise and yields not called "expected"; `correctReply()` then makes one cheap rewrite, last, so shortening cannot undo it. A chat opening with a message WhatsApp hid, with no advert known, gets the fixed `HELLO` and no model call. Law, residency, tax and opening a business go to the team through `ask_team`, or the `TEAM_QUESTION` words if the model forgets: "Serious clients go to" is notified and the assistant is **not** paused, unlike `hand_off_to_team`. Logged as `corrected`, `callOffered` and `askedTeam`.
- **Replies are checked against the property, in code** (`utils/chat-text.ts`, pure and testable; facts from `propertyFacts()` in `catalogue.service.ts`). A client who asks about a bedroom count gets that size's own price: a project's "from" price is its smallest unit, and a studio's was once quoted for a 1-bedroom. A size with no listed price is "a colleague will confirm", and the team is alerted. "Seafront"/"first line" is removed unless the property's page says it, even when a pitch in the settings does. A link to anywhere but our sites or a map cannot be opened: the assistant asks which property it shows and the team gets the link. A bare "Hello" with no advert gets the fixed `HELLO`.
- **Payment terms, yield and registration are the owner's rules, held in code.** `paymentProblems()` allows only percentages and month counts found in that property's plans (`propertyFacts().plans`) or in what a colleague or the office wrote: "48 months" was invented once. Yield is never quoted above `MAX_YIELD` (8%), always as an estimate based on market studies and not guaranteed, whatever the page says (`yieldProblems()`; `propertyDetails` caps it too). Registration in Georgia ("tesjil") is `registrationFee` in the chat settings, given only for Georgian property. A short unfinished message ("yess plzz") waits 10 s instead of 6 (`waitAfter`), and payment terms sent in the last 2 minutes are not repeated.
- **"A colleague will confirm" always alerts someone.** `alertPerson()` sends questions, hand-offs and failed bookings to `alertTo` in the chat settings and puts them on the card; else the serious-clients people; else everyone (also when that person has no device with notifications on).
- **No calls on Lebanese public holidays** (`utils/holidays.ts`, worked out, not listed) or on `calls.daysOff`. `calls.guests` are invited to every call and viewing on Google Calendar, so it shows on their own calendar; guests added by hand in Google are left alone.
- **Cut people's text with `cut()` from `utils/text.ts`, never `.slice()`.** Half an emoji made Claude refuse an SEO request. Both AI clients also clean what they send.
- **No client message falls between two replies.** A reply is stored with `createdAt` just after the newest message it had read (`readUpTo` in `sendReply`), so one that lands while it is being sent still counts as waiting; one whose turn comes while a reply is being written runs straight after (`wroteMeanwhile`). A WhatsApp `edit` changes the stored message (`applyMessageEdit`) and is never a new one.
- **A client who comes back from an ad is answered again** (`cameBackFromAd` in `messaging-intake.service.ts`): a hand-off older than a day is lifted, unless somebody on the team wrote in the last day. A chat a person switched off stays off, and so does one that was never handed over but where the team replied under "Step aside".
- **A send that times out is never sent again.** YCloud downloads a photo before answering, which can take longer than we wait, and the photo still arrives. Re-sending the text after a timeout sent clients the same message twice. `sendReply()` in `messaging-send.service.ts` falls back to text only when WhatsApp clearly refuses the photo. After a timeout it stores the message under its own `pg-…` reference, which goes to YCloud as `externalId` and is matched on the delivery receipts.
- **Meta ad spend** is read (never written) by `services/meta-ads.service.ts` for the Overview's ads panel; needs `META_AD_ACCOUNT_ID`. Ad leads that reach a viewing or close are reported back by `services/meta-conversions.service.ts` (needs `META_DATASET_ID`; untested against a real dataset), once per stage, tracked in `Lead.metaStage`.
- **Follow-up after silence** (`services/follow-up.service.ts`): past 24h since the client's last message WhatsApp accepts only Meta-approved templates, each billed. One template, named in Chat assistant settings (off by default), goes hourly in Beirut business hours to WhatsApp *clients* silent `afterDays`–`afterDays+7` days, once per silence (`Conversation.followUpSentAt`), capped per day; never to WON/LOST/ARCHIVED, chats switched off by the team, or "stop". The window bound is what stops switching it on from pinging six months of imported history — keep it. Stored with origin `AI` so the assistant, not "a team reply", picks up the answer. The inbox's "Send follow-up" button sends it by hand.
- **Chat assistant settings** live at `/admin/settings/assistant` (admin only; `/admin/ai-settings` redirects there), stored in `SystemSetting` under `chat_ai_settings`: on/off, who it answers, an ordered list of preferred projects with a pitch each, and free-text guidance. `AUTO_REPLY_ENABLED` stays the server-side master switch above it. The fixed rules (no invented prices, nothing about owners or commission, no negotiating) are in the prompt, not in settings — keep it that way.

---

## Build & deploy — propgroupleb · backend + back office

- `pnpm install` auto-runs `prisma generate` via the `postinstall` hook in `packages/db` — no manual step needed on fresh clones or after schema changes.
- `pnpm build` runs `scripts/build.js`: packages first (config → db), then backend, then web.
- Dockerfiles for both apps live alongside their code (`apps/backend/Dockerfile`, `apps/web/Dockerfile`). Root `docker-compose.yml` wires them for Coolify-style deploys.
- `apps/backend/Dockerfile` copies `scripts/` into `apps/backend/scripts` **on purpose** — Node resolves modules from a script's own directory, and pnpm's strict layout means a script at `/app/scripts` cannot see `@prisma/client`.

### Deployment runs `prisma db push`, not `migrate deploy`

This is the single most important thing to know before changing the schema.

- `db push` syncs columns to `schema.prisma` on every boot
  (`scripts/boot-backend.sh`, the compose `command`). It **never runs a
  migration file**.
- **It does not pass `--accept-data-loss` by default** (since 2026-11-22). A
  change that would drop data is refused, the database is left untouched, and
  the API still starts on the old schema with a loud `ERROR` block in the log.
  The flag used to be on, so any boot — including Coolify's unattended
  auto-update restart at 04:00 — could silently drop columns. To apply a
  destructive change on purpose: preview it (below), set
  `PRISMA_ACCEPT_DATA_LOSS=true` in Coolify for **one** deploy, then unset it.
  Do not put the flag back in the boot command.
- So every sequence, backfill or data change lives in a boot routine instead:
  `utils/reference.ts` (`ensureReferenceCodes`) and `utils/crm-bootstrap.ts`
  (`normaliseCrmData`). Each step is guarded by a `SystemSetting` marker so it
  applies exactly once, and each has its own try/catch so one failure can't
  silently skip the next.
- **Adding a data migration means adding a `once(...)` step**, not just a
  migration file. A migration file alone will never run.
- Before deploying anything that removes a field, preview it:
  ```
  docker exec <backend> sh -c 'cd /app/apps/backend && sh scripts/preview-schema-changes.sh'
  ```
  It prints the exact SQL and changes nothing. Read every `DROP` before pushing.
### The `migrations/` folder does NOT reproduce the database

Verified, not assumed: `prisma migrate deploy` against an empty database fails
at `20260615000001_organizations` with *relation "buildings" does not exist*.
**No migration ever creates `buildings`** — the whole Building/Unit/Listing
model arrived through `db push`. The folder is a partial changelog, not a
runnable history, and several files describe columns that were later removed.

Treat migration files as documentation of intent. The schema of record is
`schema.prisma`; the data of record is production.

Switching to `migrate deploy` therefore needs a **squash**, not a resolve:

```
# 1. generate one baseline from the current schema
npx prisma migrate diff --from-empty \
  --to-schema-datamodel prisma/schema.prisma --script > baseline.sql
# 2. put it in a single migrations/<timestamp>_baseline/migration.sql
#    and archive everything older
# 3. on production, mark it as already applied
npx prisma migrate resolve --applied <timestamp>_baseline
# 4. change the compose command to `prisma migrate deploy`
```

Worth doing when there's a quiet week. Until then, the boot routines above are
the only reliable way to change data.

## Viewing agreements (`/admin/agreements`)

Before a viewing, the agent opens **New → Viewing agreement** (or **Viewing
agreement** on a client's card, which prefills them via `?leadId=`), picks the
client, the properties and the fee, and hands the phone/tablet over. The client
reads the terms addressed to them by name, ticks, and signs with a finger
(`components/admin/SignaturePad.tsx`, no library).

- **Or a link to sign remotely**: "Send a link to sign instead" stores the
  agent's form as a `ViewingAgreementRequest` with a random 32-byte token and
  gives `/sign/<token>` (14 days, WhatsApp or copy). The client signs on their
  own phone, no login (`GET`/`POST /api/viewing-agreements/public/:token`,
  rate-limited by `expensiveLimiter`). Signing claims the request atomically
  (PENDING → SIGNED) and goes through the **same `signAgreement()`** as the
  tablet, so the record and its evidence are identical; the agent who sent it
  stands as the agent. Unsigned links list on `/admin/agreements` (resend,
  cancel). Both screens render `components/agreements/AgreementSignForm.tsx`.
  Static routes must stay above `GET /:id` in the router.
- **The client**: picked from the CRM (`GET /api/viewing-agreements/clients`,
  narrow lookup), or typed in — then by default added to the CRM as a new
  `WALK_IN` client. A typed phone that already belongs to a client links to
  them instead (`findLeadByPhone`): never a duplicate. Untick "Add to the CRM"
  and the client exists only on the agreement. Signing writes a `VIEWING` line
  on the client's history; their card lists their agreements
  (`crm/ClientAgreements.tsx`).
- **The fee**: 2.5% standard, another % (0.1–15) or a fixed amount
  (USD/EUR/GEL/LBP). Stored as `feeType` + `feePercent` | `feeAmount` +
  `feeCurrency`. The server writes the terms for that fee
  (`GET /terms?feeType=&feeValue=&feeCurrency=`), so the client reads exactly
  the text that is stored.
- **The terms live in one file**: `apps/backend/src/config/viewing-terms.ts`
  (12-month protection). The server renders them itself at signing and never
  trusts text sent by the browser. **Bump `VIEWING_TERMS_VERSION` on any
  wording change** — a form opened on the old version gets a 409.
- **The copy to the client is a server-rendered PDF**
  (`GET /:id/pdf`, `services/viewing-agreement-pdf.service.ts`, `pdf-lib`).
  `window.print()` does nothing in an iPhone Home Screen app, which is how the
  first version's Print button failed. "Send on WhatsApp" opens the share sheet
  with the PDF (`lib/share-agreement.ts`); the PDF is **preloaded on page
  open** because Safari refuses `navigator.share()` after an `await` in the tap.
  Desktop falls back to download + a `wa.me` chat with the message ready.
  Helvetica only: non-Latin names (Arabic, Georgian) print as `?` in the PDF;
  the on-screen copy and the signature are unaffected.
- **Letterhead**: the logo is Settings → Branding (SiteMedia `branding.logoUrl`,
  converted to PNG by sharp for pdf-lib, cached 5 min); the office name,
  address and phone are Settings → Chat assistant → Office (`office.phone` was
  added for this). `services/agreement-branding.service.ts`. The office is
  snapshotted on each agreement (`ViewingAgreement.office`); older rows fall
  back to the current settings. A logo that can't be read prints the name in text.
- `ViewingAgreement` snapshots everything (properties, terms, fee, office) and stores a
  SHA-256 `documentHash`, so later edits to a building or the terms never change
  what was signed. **The signature is a data URL in the row, not in R2** —
  `/api/files/*` is a public proxy.
- Agents (`AGENT`) may create and see their own; `CRM_MANAGER`+ see all and can
  add clients; only `ADMIN`+ can void (the row is kept, marked `VOID`) or
  delete (`DELETE /:id`, removed from the database; typing the `VA-` ref
  confirms; the audit log keeps ref, client and fee, never the signature).

## Client documents (`/admin/client-documents`)

A personalised PDF for one client, made from any properties in either market.
The editor shows the PDF file itself, so the preview is what Download hands over.

- **A document is a snapshot.** Adding a property copies its client-safe fields
  into `ClientDocument.content` (`projectFrom` in
  `apps/web/src/lib/client-document/model.ts`). Edits never touch the catalogue,
  and later catalogue edits never rewrite a document: reopening one only offers
  the new prices.
- **`projectFrom` is the only way in.** It must never copy owner, broker,
  commission or internal notes. A new field goes there first.
- **The PDF is built in the browser** (`render.tsx`, loaded lazily). Photos go
  through `/_next/image` because the media CDN sends no CORS headers.
- **"Prices off" also drops text that mentions an amount** (`mentionsMoney`),
  because descriptions often repeat the price. Staff's own messages and notes
  are printed as written.
- **Logo and office contact follow the market** (`lib/client-document/brand.ts`):
  propgrp.com when nothing in the document is Lebanese, otherwise
  propgrouplb.com; staff can override it. Never print `@propgroup.com`: that
  domain is not ours and accepts no mail.
- **One draft is one document.** The editor picks the id before the first save
  (`POST` upserts on it), and copying opens `/new?copyOf=` without storing
  anything until it is saved.
- The PDF font is Latin only. The editor warns when a text has other letters.
- Reading a property for a document sends `X-Prefetch: 1`, so it is not a view.

## Chat notifications (web push)

The installed Inbox app (`/inbox.webmanifest`, start `/admin/inbox`) gets push
notifications through `apps/web/public/inbox-sw.js` (scope `/admin/`, caches
nothing). Subscriptions are per device in `PushSubscription`, mode `all` or
`needs_you`. Sending: `apps/backend/src/services/push.service.ts`, called from
`routes/webhooks.ts` on every inbound chat and from `auto-reply.service.ts` on
hand-off. VAPID keys come from `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`, or are
generated once and kept in SystemSetting `vapid_keys` — changing them
invalidates every device, which then has to turn notifications on again.
iPhone receives them only from the Home Screen app (iOS 16.4+).

## The Inbox on a phone (`crm/InboxView.tsx`)

- **The page itself never scrolls.** The list and the chat each scroll inside
  themselves; a scrollable page is what iOS leaves shifted when the keyboard goes.
- **The open chat lies over the list**, not in place of it, so the list keeps its
  place and is there the moment a swipe back begins.
- **An open chat, and a client card over it, are history steps** (`?c=`), so the
  phone's Back closes one step at a time. A chat opened directly gets the list put
  behind it on load.
- **Except in the iPhone Home Screen app** (`lib/utils/ios-app.ts`,
  `isIosHomeScreenApp`): there the inbox adds no history steps and closes a chat
  with its own left-edge swipe (in `InboxView.tsx`). WebKit's back swipe over a
  pushed step showed a snapshot that stayed white and ignored taps until the app
  was closed; every fix that repaired the page after the swipe failed, so the
  swipe is no longer WebKit's. Do not add `pushState` for the inbox there.
- **The chat follows `visualViewport`** (height and top): iOS does not shrink
  100dvh for the keyboard.
- **Messages being sent live in `pending`, apart from the thread**, so a poll cannot
  wipe them. A failed one stays on screen with Try again.

## City maps (`/admin/city-maps/<city>`)

"Understand Batumi" and any later city. The city itself (areas, notes,
landmarks) is a data file, `apps/web/src/lib/city-maps/<city>.ts`. The page is
full-screen: `AdminLayoutClient` draws no sidebar or header for it.

**What the team changes on the map is saved in the database**: an area's
verdict, type, colour, hidden or not, its reshaped outline, and the look
(background, colouring, layers, rings, client view). One shared record per
city, SystemSetting `city_map_<slug>`, through `GET`/`PUT /api/city-maps/:slug`
(`routes/city-maps.ts`, `requireCrm`). The page saves ~1 s after the last
change and at once when the tab is hidden; the browser keeps a copy in
`localStorage` for a first paint and for when the API can't be reached. Only a
change to the areas is audit-logged (`UPDATE_CITY_MAP`), not every slider move.
The data file is never changed by any of this: a reshaped outline meant to be
permanent is copied out ("Copy edited outlines") and pasted into it.

Backgrounds must work with no API key (Esri canvas/imagery, OpenStreetMap).
CARTO's basemaps were tried and now answer "API key required" on every tile.
