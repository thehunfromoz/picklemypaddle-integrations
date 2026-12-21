# picklemypaddle-integrations

Small service behind the Pickle My Paddle website. Jira epics: SCRUM-8 (orders and CRM),
SCRUM-9 (payments), SCRUM-10 (clubs).

Planned responsibilities:

- Receive order submissions (details + front/back paddle photos), validate and store them.
- Private status links for customers and clubs.
- Adapters, so each vendor can be swapped without touching the site:
  - CRM: HubSpot first
  - Payments: Stripe Checkout (SCRUM-82): Pay now on the status page; return, events poller, webhook
  - Scheduling: HubSpot Meetings
- HubSpot properties/pipelines and Stripe products kept as configuration-as-code.

**Status:** order intake (SCRUM-8 part 1), order emails (SCRUM-69), the HubSpot mirror
(SCRUM-74), reviews (SCRUM-33), the order admin over Tailscale (SCRUM-71/72) and the queue with
NSW holidays (SCRUM-73). Retention (SCRUM-75) comes next.

## Stack

TypeScript on Node 22, [Hono](https://hono.dev) for HTTP, [zod](https://zod.dev) to validate
settings, Vitest for tests, pnpm. Same toolchain as the site.

## Run it on your Mac

```bash
corepack enable
pnpm install
cp .env.example .env      # local settings; .env is git-ignored
# a local Postgres for pnpm dev (tests don't need one):
docker run -d --name pmp-pg -p 5432:5432 -e POSTGRES_USER=pmp -e POSTGRES_PASSWORD=pmp -e POSTGRES_DB=pmp postgres:18-alpine
pnpm dev                  # http://localhost:8080/healthz
pnpm test                 # all tests, on PGlite
```

## Order API (SCRUM-65 to 67, SCRUM-70)

Served behind the gateway at `/api/*`, on the same origin as the site. Every answer from
`/api/orders*` is `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

### `GET /api/orders/form`

`200 { open: true, formToken }`. The site calls it when the order form loads. The token is the
signed load time (minimum fill time, below), and a failed call tells the site that ordering is
closed (production answers `503` until it is switched on, see the infra production runbook).

### `POST /api/orders`

`multipart/form-data`, exactly as the site's form sends it:

| Field | Notes |
| --- | --- |
| `name`, `email`, `phone` (optional), `street`, `suburb`, `state`, `postcode` | rules in `src/orders/rules.ts` |
| `consent`, `tournamentAck`, `artworkAck` | must all be `yes`; stored with timestamps (`artwork_ack_at`: the new grit is black and hides logos and artwork, SCRUM-104; orders from before it have none) |
| `paddles[i][brand]`, `paddles[i][model]` (optional), `paddles[i][front]`, `paddles[i][back]` | 1 to 10 paddles; `i` is the form's stable index and may have gaps, positions follow its order |
| `formToken` | from `GET /api/orders/form` |
| `idempotencyKey` | 16 to 64 of `A-Z a-z 0-9 _ -`, one per submission (see below) |
| `website` | the honeypot: always empty from a person |

| Answer | When |
| --- | --- |
| `201 { reference, statusToken, test? }` | stored, status **Submitted**. `reference` is `PMP-` + 5 characters with no 0/O, 1/I/L. `statusToken` opens `/order/status#<token>` (only its SHA-256 is stored). `test: true` outside production. Nothing personal is returned. |
| `400 { errors: { <field key>: message } }` | invalid details or photos. Keys match the form's: `email`, `paddles.0.front`, … Nothing is stored. `errors.form` means reload the page (missing, forged or day-old form token). |
| `413` | body over 60 MB, refused from `Content-Length` or while streaming |
| `415` | not `multipart/form-data` |
| `429 { message, retryAfter }` + `Retry-After` | a rate limit was hit |

**Idempotent:** a repeat with the same `idempotencyKey` within 24 hours answers with the original
reference (and a fresh status link to it) and creates nothing (double taps, flaky mobile
connections). **All or nothing:** the order, paddles, photos, first status and status token are
written in one transaction; photo files written before a failure are deleted again.

**Shared rules:** `src/orders/rules.ts` is the original; the site carries a byte-identical copy
(`src/lib/order-rules.ts`) and its unit tests fail if the two differ. Change it here first.

### `POST /api/orders/status`

JSON `{ token }`. `200` with the minimal view (reference, status in plain words, dated history,
paddles by brand and model, tracking number once posted back, `backInPostBy` (YYYY-MM-DD, In
queue and Re-gritted) and `paddlesAhead` (In queue), `test`), never name, address, phone, email or
photos. `queuePosition` is always null (reserved before SCRUM-73; kept for older site builds). Unknown, malformed, revoked and expired links all get the same `404`.
Links stop 90 days after **Completed**, 30 days after **Rejected** or **Lapsed**, and at once when
**Withdrawn** or deleted.

### `POST /api/orders/links`

JSON `{ email }`. Always `202` with the same message, whatever the address. With an email service
(SCRUM-69) it sends one email with a fresh link per live order and only then revokes the old
links. Until then it changes nothing, so no working link is ever lost.

### Photos (SCRUM-66)

- 10 MB per photo, 60 MB per request (the site shrinks photos to 2560 px before sending).
- The type is decided from the file's first bytes: JPEG, PNG or WebP only (HEIC is left to iOS).
- Each photo is decoded (at most 100 megapixels, checked from the header before decoding, and
  20 seconds) and re-encoded to a JPEG of at most 2560 px, upright, transparency on white, with
  **all** metadata removed (EXIF incl. GPS, XMP, IPTC, ICC).
- **Engine (`IMAGE_ENGINE`):** the image uses the **libvips command-line tools** from Alpine
  (`vips`). Alpine builds them for the baseline x86-64 CPU, so they run on home-server, whose
  processor predates x86-64-v2 (no SSE4.2). sharp's prebuilt binaries need x86-64-v2 and crashed
  the service there on 26 Oct 2026, so **sharp is a development dependency only** and is never in
  the image. On a Mac, `auto` uses the libvips tools if installed (`brew install vips`), otherwise
  sharp. The tests run every photo case against each engine available; CI installs the libvips
  tools and requires them (`REQUIRE_VIPS=1`).
- **Check native modules on amd64 and arm64.** The images run on both (production and staging). The
  old-CPU container test (an emulated Penryn, for the retired home-server) was retired by SCRUM-110.
- Only the re-encoded copy is written, under a random name in `PHOTO_DIR`, a private volume that
  nothing serves. The database keeps the path, size and dimensions, never the image.

### Abuse limits (SCRUM-67)

| Control | Default |
| --- | --- |
| Honeypot field filled, or submitted under `ORDER_MIN_FILL_SECONDS` (3) after the form loaded | normal-looking `201`, nothing stored, counted in the logs |
| Orders per IP | 5 per hour (`ORDER_LIMIT_PER_IP_HOUR`) |
| Orders per email address | 3 per 24 hours (`ORDER_LIMIT_PER_EMAIL_DAY`) |
| "Email me my links" | 3 per address per day, 10 per IP per hour |
| Discount-code checks (the form's, plus each submitted order that carries a code) | 20 per IP per hour (`DISCOUNT_CHECK_LIMIT_PER_IP_HOUR`) |
| Status and receipt page lookups (`/api/orders/status` and `/document`, one count; unknown tokens count too, SCRUM-128) | 120 per IP per hour (`STATUS_LIMIT_PER_IP_HOUR`); over it, a `429`, and the site tells the customer their link is fine and to try again shortly |
| Request timeout | 120 s |

The client IP is the socket peer, or the right-most `X-Forwarded-For` entry when the peer is in
`TRUSTED_PROXIES` (the gateway). Counts live in Postgres, so restarts don't reset them, and are
kept two days. Only salted hashes of IPs and emails are stored or logged. Staging may raise the
per-IP limit for its smoke traffic; **production refuses to start with any limit relaxed.**

### Smoke-test orders

Outside production, orders from `@example.com` addresses are smoke tests (SCRUM-68): stored like
any other, and deleted with their photos after 24 hours.

## Reviews (SCRUM-33, decided 28 Oct 2026)

The Posted back email asks for a short review and links to a form on the private status page
(`?review=1`). `POST /api/orders/review { token, quote, firstName, suburb, permission }` takes one
review per order, only with a live link and once the order is Posted back or Completed (the status
view's `review` field says `open` or `received`). `permission` must be an explicit true or false,
and is stored with its time; reviews without it stay private. First name and suburb are typed by
the customer, not pre-filled, because the status page never shows a name or address. Attila's
alert includes the review only when it may be quoted. Publishing is by hand: approved ones go into
the site's `src/data/testimonials.json` by pull request. Rate-limited per IP like the links form.

**One reminder (SCRUM-80, decided 29 Oct 2026).** The Posted back email's ask arrives before the
customer has played with the paddle, so the daily job sends **one** `review_reminder` email 10 days
after Posted back if no review has come in: only for orders that were posted back (Posted back or
Completed), never for smoke orders, and never twice (`orders.review_reminder_at` is set in the same
transaction that queues it). It carries a fresh status link to the form and says it is the only
reminder. On staging, the admin's **Send review reminder now (test)** sends it without waiting (no
such button or route in production). The admin marks reviewed orders ("Reviewed", or "Reviewed
(private)" without permission to quote), and HubSpot gets the same flag (below).

**No reward in the ask (SCRUM-87, decided 30 Oct 2026).** The Posted back email and the reminder never
mention a launch offer, reward or free re-grit (`tests/payments-paperwork.test.ts`). A testimonial from
someone who had a launch code gets a footnote on the site instead (`incentive` in the site's data).

## Order statuses (SCRUM-72, decided 26 Oct 2026)

Submitted → Questions → Accepted → Paid → In queue → Re-gritted → Posted back → Completed, plus the
end states Rejected, Withdrawn and Lapsed. `src/orders/transitions.ts` holds the only allowed moves
and who may make each (admin, Stripe, or the automatic jobs); anything else is refused with 409.
Rejected needs a reason (sent to the customer) and Posted back a tracking number (400 without).
Only Stripe sets Paid (SCRUM-82 removed staging's "Mark paid (test)"). Every change
writes a history row with who made it, and queues its email in the same transaction.

| From | To (by) | Email to the customer |
| --- | --- | --- |
| Submitted | Questions, Accepted, Rejected, Withdrawn (admin) | Accepted (re-grit, postage, total, GST line), Rejected (reason) |
| Questions | Accepted, Rejected, Withdrawn (admin); Lapsed (automatic, 30 days) | as above |
| Accepted | Paid (Stripe only, SCRUM-82); Withdrawn (admin); Lapsed (automatic, unpaid on day 30, SCRUM-83) | |
| Paid | In queue (admin, records the arrival day); Withdrawn (admin) | In queue ("back in the post by") |
| In queue | Re-gritted (admin) | |
| Re-gritted | Posted back (admin, tracking number required) | Posted back (tracking, review link) |
| Posted back | Completed (admin, or automatic after 10 days) | |

Questions sends nothing: Attila writes to the customer himself from info@.

**Queue and promise (SCRUM-73).** When an order enters In queue, its promise date is stored:
arrival + the order's turnaround (10 business days by default, `TURNAROUND_BUSINESS_DAYS` in `src/orders/dates.ts`, the one place to change it; Attila sets another number, 1 to 65, when he accepts the order, SCRUM-105: stored as `turnaround_days`, in the acceptance email and the payment email, and fixed once queued), skipping weekends and NSW public holidays (`src/orders/holidays.ts`,
from nsw.gov.au; the August Bank Holiday is a working day). The In queue email, the status page
("back in the post by", In queue and Re-gritted) and the admin all show that same date; the admin
flags it within 2 business days and once past. The status page also shows the paddles ahead in
the queue (In queue only): orders that arrived earlier, ties by reference, TEST orders counted
only among TEST orders. **Each year, add the next year's holidays** once NSW publishes them:
`tests/holidays.test.ts` fails from the day the list no longer covers the next 12 months. The automatic moves
(`src/orders/auto.ts`) run once a day, are idempotent, and are recorded as "system".

## Prices, postage and GST (SCRUM-81, decided 30 Oct 2026)

`src/pricing/` answers "what are the terms on this Sydney day?": A$60 a paddle (A$54 for clubs),
whether GST applies, and the return postage. **At Accept the order saves its terms**: re-grit,
discount (SCRUM-63), postage, total (`amount_cents`), GST included, the tax treatment and a terms
version. Later price, postage or GST changes never alter an accepted order, and the email, the
admin and HubSpot all show the saved figures.

- **Prices** live in `src/pricing/terms.ts` (`PRICE_LISTS`, dated). To change a price, add an entry
  dated from the change; never edit an old one.
- **GST:** `GST_REGISTERED_FROM` (a date, empty = not registered) and `BUSINESS_ABN`. Before the
  date, documents say "Invoice" and "No GST has been charged". From it, A$60 *includes* GST
  (A$5.45; GST = total ÷ 11 to the nearest cent) and documents become "Tax invoice". The issue
  date decides. Production needs the ABN once Stripe or GST is set up; staging may try a GST date
  without one.
- **Postage** is worked out from size and weight (`src/pricing/postage.ts`, data in
  `postage-data.ts`): the packing for the paddle count (a padded bag for 1–2, a box for 3–10), its
  size and weight, the chargeable weight (**actual weight for launch**, decided 2 Nov 2026; the
  table's `basis: 'cubic'` charges the greater of actual and cubic, m³ × 250), then Australia Post
  Parcel Post from Sydney (one national price up to 5 kg; over 5 kg by the destination zone from the
  return postcode). Packaging is **absorbed for a single paddle** and charged at cost from two
  paddles (`chargePackagingFromPaddles`). On today's figures: 1 paddle A$11.70, 2 A$18.00, 3–9
  A$23.75, 10 A$27.95, anywhere in Australia.
  Australia Post changes prices each July: **add a new dated table then**. The admin's Accept form
  shows the working and fills in the amount; a different amount needs a reason, which goes in the
  history. When nothing can be calculated (on cubic weight, a parcel over 5 kg to a postcode outside
  the zone table; or more than 10 paddles), Accept needs the amount and a reason.
- **`GET /api/pricing`** (public, cached 1 h) gives the website today's price, GST wording and
  postage per paddle count, so the wording changes on the GST date without a rebuild.

## Discount codes (SCRUM-63, decided 30 Oct and 2 Nov 2026)

Codes are managed in admin (**Discount codes** in the bar), with **one form** (redesigned 3 Nov
2026): a prefix (1 to 20 letters and digits), what the code gives, and the kind of code:
**one per person**, 1 to 100 unique codes `PREFIX-XXXXXXXX` (8 easy-read random characters), each
used once and once per email (the launch offer: 10 of them), or **shared**, one code that is
exactly the prefix (e.g. `SPRING10`) with its own total uses and once-per-email choice (marketing
campaigns). Either kind can give any benefit. Each code's note (who it went to) is editable; the
list filters by prefix and state (active, used up, expired, inactive). A code gives a **free re-grit for up to
N paddles**, **A$x off** or **x% off** the order's re-grit, never return postage, so every order
still pays something (Accept refuses an A$0 total). Direct orders only.

- **Format:** letters and digits, plus the hyphen in generated codes (3 to 32 long); matched ignoring
  case and spaces.
- **`POST /api/discount-codes/check`** `{ code, email? }` → `{ valid: true, code, kind, value,
  label }` or `{ valid: false, message }`. Every refusal (unknown, inactive, expired, used up,
  already used by this email) gets the same message. Rate-limited per IP; refusals are logged as
  `discount_refused` with the reason only, never the code.
- **At submit** the order's `discountCode` field is checked again with the code's row locked, and a
  use is **reserved** in the same transaction (two orders can't both take the last use). A refused
  code answers `400 { errors: { discountCode } }` and stores nothing. What the code gives is saved
  on the order (`discount_code`, `discount_kind`, `discount_value`), so changing or deactivating
  the code later never changes it. **At Accept** the discount is fixed in `discount_cents` with the
  other terms (SCRUM-81).
- **Uses:** reserved at submit, **consumed at Paid**, **released** when the order is Rejected,
  Withdrawn or Lapsed before paying (a paid order keeps its use). A deleted order's held use stops
  counting. The code page lists uses by order reference only.
- **Shown on:** the Submitted email ("code applied, confirmed when we accept"), the admin order
  page and Accept form, the Accepted email (a Discount line), the status page (`discount` in
  `/api/orders/status`) and the HubSpot deal amount (taken off the estimate before Accept; the
  saved total after). The receipt follows with SCRUM-84.
- The shared helpers (`discountCents`, `describeDiscount`, the code format) are in
  `src/orders/rules.ts`, so the website's estimate uses the same arithmetic.

## Payments (SCRUM-82, decided 30 Oct and 2 Nov 2026)

Cards are entered only on Stripe's own Checkout pages (PCI SAQ A); no card details reach us.

**No Stripe customers (SCRUM-87).** Checkout gets the customer's (or a club's billing) email only,
never `customer` or `customer_creation`, so erasure has no Stripe customer to delete; the privacy
policy and infra `runbooks/deletion.md` rely on it (`tests/payments-paperwork.test.ts`).

- **Pay now** is on the private status page, only while the order is Accepted. It posts the status
  token to **`POST /api/orders/pay`**, which makes a fresh Checkout Session for the total saved at
  Accept (expiring the order's earlier open ones) and returns Stripe's page. Emails never carry a
  Stripe link (they expire); the Accepted email's button opens the status page. The token never
  goes to Stripe: the site keeps it in the tab's sessionStorage for the return.
- **Line items:** "Re-grit, N paddles, both faces" and "Return postage", in AUD, adding up to the
  saved total. A discount code makes the re-grit line net, e.g. "… (code FREE-…: A$60 off)" at A$0
  (Checkout can't show a negative line; no Stripe coupons). Session metadata: the order id
  (`client_reference_id`) and reference; the customer's email is filled in.
- **Recognising a payment**, all through `applySession` (`src/payments/payments.ts`), idempotent on
  the session id, with the payment row and Paid (actor `stripe`) in one transaction:
  1. **Return:** Stripe sends the customer to `/order/paid?session_id=…`; the site posts it to
     **`POST /api/orders/paid`**, and the service fetches the session from Stripe and applies it.
  2. **Webhook `POST /api/stripe/webhook`**, production only (404 elsewhere): raw body, signature
     checked with `STRIPE_WEBHOOK_SECRET` (5-minute tolerance). Events: `checkout.session.completed`,
     `checkout.session.async_payment_succeeded`, `charge.refunded`.
  3. **Events poller** every 2 minutes (`GET /v1/events` for the same types since the last one seen;
     cursor in `job_state`): staging's only feed (Stripe can't reach home-server) and production's
     backstop. Each event is applied once (`stripe_events`).
- **Saved per payment** (`payments`): payment intent, amount, Stripe fee (from the balance
  transaction), paid at, how it arrived. An amount that isn't the saved total, or a payment for an
  order no longer Accepted, is saved with a `problem`, noted on the order and shown in admin; the
  status doesn't move. **Refunds** are made in the Stripe dashboard; `charge.refunded` records the
  refunded total and a note. Nothing refunds or changes status automatically.
- **Admin** shows the payment (amount, fee, time, refunds, problems) with an "Open in Stripe" link,
  or "Payments not configured" without a key.
- **The key** is a **restricted key** with only: Checkout Sessions **Write**; PaymentIntents,
  Charges, Balance and Events **Read**. Live keys are refused outside production, test keys in
  production. `STRIPE_WEBHOOK_SECRET` is required in production only.

## Unpaid orders (SCRUM-83, decided 30 Oct and 2 Nov 2026)

Days are Sydney calendar days from the Accepted time in the history (`src/orders/auto.ts`,
`src/orders/payment-reminder.ts`), run daily with the other jobs:

- **Day 14**, still Accepted: one **payment reminder** ("PMP-… is waiting for payment; it lapses on
  <date>", Pay now on the order page). Once only (`orders.payment_reminder_at`); smoke orders never.
- **Day 30**, still Accepted: **Accepted → Lapsed** (actor `system`, note "Automatic: unpaid 30 days
  after acceptance."), no email. Open Checkout Sessions are expired at Stripe; a discount code use is
  given back; Pay now disappears (409). Lapsed orders then follow the 12-month rule (SCRUM-75).
- **Late payments:** a payment for a Lapsed or Withdrawn order is recorded with its problem, never
  applied; Attila gets an `alert_payment` email (reference and admin link only) and the order shows
  in "Waiting on you" with a **Payment after lapse** badge. He either **reinstates** it (admin only,
  with a note: the order moves to Paid, the payment is marked reinstated by him, a discount code use
  is taken again) or refunds it in Stripe. Other payment problems (wrong amount, a second payment)
  alert the same way with **Check payment**. An order with any Stripe payment counts as paid for
  retention and erasure.
- The admin list shows "lapses in N days unless paid" for Accepted orders.
- **On staging:** `node dist/cli/backdate-order.js PMP-XXXXX 15d` then `node dist/cli/unpaid-run.js`
  sends the reminder; `31d` then `unpaid-run.js` lapses it.

## Order admin (SCRUM-71/72)

Attila works orders here; HubSpot only mirrors it. The admin is **never on the public internet**:

- It has **its own listener**, `ADMIN_PORT` (8081). The public app (`PORT`, 8080) has no admin
  routes, so `/admin` through the public gateway is a 404 whatever headers it carries.
- In the stacks, only the gateway's admin listener reaches it, over a private Docker network, and
  that listener is published on the host's loopback only, for **Tailscale Serve** (never Funnel):
  `tailnet device → Tailscale Serve (HTTPS) → 127.0.0.1 → gateway → integrations:8081`.
- **Identity:** Tailscale Serve strips any `Tailscale-User-*` headers a client sends and adds the
  signed-in user's. The admin believes them only from `ADMIN_TRUSTED_PROXIES` (the gateway's
  `admin-gateway` alias; this machine by default) and lets in only the logins in `ADMIN_LOGINS`
  (403 otherwise; 503 while the list is empty). Tagged devices have no login, so they can't get in.
- **Forgery and caching:** every form carries a CSRF token (an HMAC of the login under a key kept
  in the database), POSTs must be same-origin (`Sec-Fetch-Site`, or `Origin` matching `Host`), and
  every response is `no-store`, `X-Frame-Options: DENY`, with a CSP that allows scripts only from the
  admin itself (`script-src 'self'`, never inline) and `frame-ancestors 'none'`. The one script,
  `/admin/admin.js` (`src/admin/script.ts`), drives the Clubs list's "All clubs" box (SCRUM-111);
  everything else works without it.

Pages (plain HTML forms, made for a phone; the links are in a ☰ menu, a `<details>` element):

| Path | What |
| --- | --- |
| `GET /admin/orders?status=…` | The list. Default: waiting on Attila (Submitted, Questions, Paid, In queue, Re-gritted). Reference, date, paddles, days in status, TEST orders marked, and a flag once a Submitted order is past the 1-business-day reply promise. |
| `GET /admin/orders/:ref` | The order: customer, return address, front/back photos, the next allowed moves, notes, history, the emails and HubSpot syncs (with Retry for failed ones), and the review if one was left. |
| `POST /admin/orders/:ref/status` | A move (`to`, plus `reason`, `trackingNumber`, `arrivedOn`, `amount`, `note`). 400 for a missing reason or tracking number, 409 for a move the table doesn't allow. |
| `POST /admin/orders/:ref/mark-paid-test` | Outside production only (404 in production, and no button). |
| `POST /admin/orders/:ref/notes` | An internal note: never shown to the customer, never sent to HubSpot. |
| `POST /admin/outbox/:id/retry` | Queue a failed email or HubSpot sync again. |
| `GET /admin/photos/:id` | A paddle photo, only through the admin, `no-store`. |

Smoke-test orders never appear. Locally: set `ADMIN_LOGINS` in `.env`, run `pnpm dev`, and send
the header yourself, e.g. `curl -H 'Tailscale-User-Login: you@example.com' localhost:8081/admin/orders`
(a browser extension that adds the header works too).

`pnpm test:e2e` walks an order from Submitted to Completed in Chromium, at desktop and phone sizes,
against `tests/e2e/server.ts` (the admin over PGlite, with the identity headers added by
Playwright). CI runs it; `pnpm exec playwright install chromium` first on your Mac.

## Order emails (SCRUM-69)

Sent through Resend behind an `EmailSender` interface (`src/email/sender.ts`), From
`sales@picklemypaddle.com`, Reply-To `info@`. Customers get an email at the key moments only:
Submitted, Accepted, In queue, Posted back and Rejected (Questions are written by hand from info@).
Attila's new-order alert goes to sales@ and holds only the reference, paddle count and admin link.

- **Outbox:** emails are queued in the database in the same transaction as the order or status
  change, and a worker in the service sends them every 10 seconds, retrying after 1, 5 and 15 min,
  1, 3, 6 and 12 h. Then the email is `failed` (shown on the admin page, with a retry). A Resend
  outage never fails an order. A rejected request (bad key, invalid address) fails at once.
- **No tokens at rest:** emails are rendered when sent, and each email with a status link mints
  its own token for that send; only hashes are stored.
- **Outside production** mail reaches only `EMAIL_ALLOWLIST` (plus-addressing allowed); everything
  else is recorded as `suppressed`. Subjects start `[TEST]` and a banner says it's a test order.
  Smoke-test orders send nothing. Without `RESEND_API_KEY` (your Mac) nothing leaves at all.
  **A club's billing email follows the same rule** (SCRUM-85, after Attila's UAT of 5 Nov 2026): outside
  production the admin refuses one that isn't on `EMAIL_ALLOWLIST` (plus-addressing allowed) or at a
  reserved test domain (`example.com`, `.test`), so a real club's address is never saved on staging and
  can't reach the outbox, the HubSpot test portal or Stripe. Production takes any valid address.
- **Templates** (`src/email/templates.ts`) are written once and rendered as plain text and simple
  HTML (no remote images or tracking). `pnpm preview:emails` writes every template to
  `.email-previews/`; snapshot tests catch any unreviewed change. Facts not yet known are
  `[To confirm: …]`, and **production refuses to start while any remain**.

## HubSpot mirror (SCRUM-74)

A one-way copy of orders in HubSpot, so Attila gets a pipeline view and customer records; the
database stays the master and edits made in HubSpot are overwritten. Behind a `CrmAdapter`
interface (`src/crm/crm.ts`), with the HubSpot implementation in `src/crm/hubspot.ts`.

- **What goes across:** a contact (by email: first and last name, email, phone, suburb, state,
  postcode) and one deal per order (name = reference, `[TEST] ` prefixed outside production;
  amount = the total fixed at Accept, before that the re-grit estimate less any code's discount,
  always sent with two decimals; properties `pmp_reference`, `pmp_paddle_count`, `pmp_is_test`,
  `pmp_reviewed`, and how the amount is made up (3 Nov 2026): `pmp_regrit_aud` (before discount),
  `pmp_discount_code`, `pmp_discount_aud`, `pmp_postage_aud` and `pmp_gst_aud` (the last two empty
  until Accept)), whose stage mirrors the order status 1:1 in the default pipeline. The contact
  also gets `pmp_has_reviewed`: yes once any of that customer's orders has a review (SCRUM-80; a
  later discount for reviewers can key on it). A review queues a sync, so both flags follow. **Never** the street address,
  photos, paddle details or a status-link token; a test checks every request.
- **Sync:** every order and status change queues a `crm` job in the outbox (one waiting job per
  order at most), which the service runs every 30 s with the email backoff. HubSpot being down
  never blocks an order. Record IDs are kept on the order; a deal deleted in HubSpot is found
  again by reference or recreated.
- **Test addresses (10 Dec 2026):** an order or club whose email is on a reserved domain (`.test`,
  `example.com`…, `src/email/reserved.ts`) isn't synced: HubSpot refuses such a contact as an invalid
  email. Its job is "Not synced" (`test_address`). A refusal records HubSpot's category and error codes
  (`http:400:VALIDATION_ERROR:INVALID_EMAIL`), never its message, which can hold the address.
- **Test portal only outside production:** `HUBSPOT_PORTAL_ID` must equal `HUBSPOT_TEST_PORTAL_ID`
  or the service won't start, and before its first write the worker checks the key really
  belongs to that portal (`portal_mismatch` otherwise, and nothing is written).
- **Setup as code:** `node dist/cli/hubspot-setup.js --dry-run` shows what it would change (the
  property group and properties on deals, contacts and companies, and the 16 stages); without `--dry-run` it
  applies them, idempotently. Stages that aren't ours are listed and left alone. **Run it after
  any change that adds a property** (before the syncs that write it: HubSpot refuses unknown
  properties, and those syncs fail until it has run; retry them, or run `crm-resync.js`).
- **Clubs (SCRUM-85 AC8, 4 Nov 2026):** a club is a **company** (name, `[TEST] ` prefixed
  outside production; `pmp_club_id`, `pmp_is_test`) linked to its billing contact (name and email
  only, so a treasurer who is also a customer keeps their other details), and each batch a **deal**
  (`<PMPB-…> (<club>)`; amount = the invoice total once invoiced, before that the paddles to
  re-grit at the club price on the price list in force today (the invoice uses its issue date's list)
  plus the GST the invoice will add once `GST_REGISTERED_FROM` has come, A$0 if cancelled; `pmp_reference`, `pmp_paddle_count`, `pmp_is_test`) linked to
  both. The free plan has one deal pipeline, so batches use five stages after the order ones,
  "Club batch: collected / returned / invoiced / paid / cancelled" (a second pipeline is possible
  on Starter, SCRUM-98). One `crm` job per club (`outbox.club_id`) syncs the company, contact and
  every batch; it's queued when a club is added or edited and when a batch is recorded, returned,
  cancelled or paid. Records are found again by `pmp_club_id` / `pmp_reference` or recreated, as
  for orders. The club's admin page shows the latest sync, with Retry when it failed. The key
  needs the companies scopes (`.env.example`), then run `hubspot-setup.js`.
- **Resync:** `node dist/cli/crm-resync.js` queues every order and club (after an outage, or when
  production moves to its own portal).

## Retention and erasure (SCRUM-75)

What the privacy policy promises about keeping data, done by the service itself.

**The daily job** (`src/orders/retention.ts`, in the service's daily jobs). Each rule counts from
the Sydney day the order reached the status it starts from:

| Rule | When | What goes |
| --- | --- | --- |
| photos | 12 months after Completed | the paddle photos (files and rows); the order stays |
| enquiries | 12 months after Rejected, Withdrawn or Lapsed, never paid | the whole order, its HubSpot deal, and its contact if the customer has no other order |
| paid | 5 years after a paid order's end status (Completed, or Withdrawn after paying) | the whole order, the tax record included |

The ATO's 5 years run from when a record was made or the transaction completed, whichever is
later (checked 30 Oct 2026); nothing ties them to the financial year. Open orders are never
touched. Smoke-test orders go 24 hours after they're placed; Attila's own TEST orders follow the
rules above (decided 30 Oct 2026). HubSpot is cleaned up before the rows go; if it can't be
reached the order waits for the next run. Each run writes its counts to `retention_runs` and the
log, never who.

**Extensions.** From an order's page Attila can keep it longer (a date after today, at most 5
years on, and a reason such as a dispute). Every rule waits until after that date, then applies
again. The admin's **Retention** page lists what is due in the next 14 days by rule, the
extensions in force, the recent runs and the erasures.

**Erasure on request** (`src/orders/erasure.ts`; admin → Retention → Erase a customer). By email
address, with a preview of exactly what goes and a ticked confirmation:

- never-paid orders are deleted entirely;
- paid orders inside their 5 years keep only the reference, name, dates, statuses and amount
  (`orders.amount_cents`, set on Accepted; the payment reference arrives with SCRUM-9). Photos,
  email, phone, return address, paddle details, the review, internal notes, history notes,
  status links and queued emails go now, and the paid rule removes the rest later;
- HubSpot first: the contact is GDPR-deleted (permanent; found by email if its ID wasn't stored),
  deals are deleted, or stripped to reference and amount for kept orders. If HubSpot fails,
  nothing is erased. Erased orders are never synced again;
- refused while any of the customer's orders is still open (it would lose the return address);
- an `erasures` row records when, the counts and the categories, never who.

Gmail and Resend are outside the service: infra `runbooks/deletion.md`.

**Commands** (from `/opt/picklemypaddle/staging`, with `sudo docker compose -f compose.staging.yml exec integrations`):

- `node dist/cli/retention-run.js --dry-run` lists what is due now and in the next 14 days;
  without `--dry-run` it runs the job now.
- `node dist/cli/backdate-order.js PMP-XXXXX 13` (**test only**: refused in production and for
  non-TEST orders) moves every date on a TEST order back 13 months, to see a rule work.

## Clubs and batches (SCRUM-85, decided 30 Oct and 4 Nov 2026)

Clubs collect paddles from their members and hand them over in batches; the club keeps its
members' details, so only the club's name and billing details are held here.

- **Admin → Clubs:** add a club (name, billing contact and email, billing address, optional ABN,
  notes), edit it, make it inactive. **Record a batch collected** (date, paddle count).
- **A batch:** Collected → Returned → Invoiced → Paid, or Cancelled before it's returned.
  **Return and invoice** records the return date and any paddles returned unchanged (not
  charged), issues the invoice and queues its email, in one transaction. A batch returned
  entirely unchanged stays Returned, with nothing invoiced.
- **The invoice:** in the shared `PMP-INV-` sequence, a frozen snapshot like receipts. The amount is
  paddles re-gritted × the club price on the issue date (A$54, `src/pricing/terms.ts`). It's due
  `CLUB_PAYMENT_TERMS_DAYS` after issue (14 until Attila confirms; unused since SCRUM-102, see below). **GST for clubs is added on
  top** (decided 4 Nov 2026): before `GST_REGISTERED_FROM` it's an "Invoice" with no GST; from it,
  a "Tax invoice" showing the subtotal excluding GST, GST at 10% as its own line, and the total.
  Direct orders are unchanged: A$60 including GST.
- **The email** goes to the club's billing email, From sales@, **Reply-To attila@**, with a
  private link to the invoice's page (`/club/invoice?n=…#token`; a token per send, only its hash
  kept, valid for a year). The page asks `POST /api/clubs/invoice { token, number }`.
- **How to pay** (printed on the invoice): PayID to `BUSINESS_PAYID`, card from the invoice's
  page, or cash. Until `BUSINESS_PAYID` is set, invoices show `[To confirm: PayID]`, and
  production refuses to issue one.
- **Payments (part 2):** on a batch's page, **Record a PayID or cash payment** (amount, date,
  method, reference); payment is in full for each invoice (decided 6 Nov 2026): any other amount is refused. **By card:** where
  Stripe is set up, invoices offer "Pay by card" on their page: `POST /api/clubs/pay` makes a
  Checkout Session for what is still owing, which is the whole total (expiring older open ones), and the return
  (`/club/paid` → `POST /api/clubs/paid`), the events poller or the webhook apply it through the same
  idempotent `applySession`. A card payment that would take the invoice past its total, or arrives
  after it's paid, is recorded with a problem, not applied, and shown on the batch for a refund in
  Stripe. Once payments reach the total, the invoice shows "paid" (e.g. "by PayID and card") and the
  batch is Paid.
- **Refunds (SCRUM-101, decided 9 Dec 2026):** money paid back reopens the balance (owing = the
  total less payments plus refunds; one SQL rule in `src/clubs/balance.ts`). A card refund made in
  the Stripe dashboard arrives as `charge.refunded` and is recorded once per newly refunded amount
  (partial refunds add up); PayID or cash paid back is recorded by hand on the batch page, up to
  what was received and not already paid back. No credit note: the invoice is unchanged, but once
  money is owing again it is shown unpaid (its paid date stays as history). A Paid batch goes back
  to Invoiced; a Returned batch stays Returned, shows "Returned: A$x owing", stays on the open lists
  and can be paid again. Attila's alert ("Club refund recorded") says what was done. Refunds are
  never edited or deleted (a trigger). A goodwill refund is also written off (SCRUM-116).
- **Write-offs (SCRUM-116, decided 8 and 9 Dec 2026):** on a batch's page, **Write off part of the
  invoice**: an amount per line (any line with a charge, up to what is left of it, before GST once
  registered) and a reason (required, up to 500 characters). It issues an **adjustment note** (a
  "Credit note" before GST registration) from the PMP-CN series against the invoice, frozen like any
  document, whose lines read "Adjustment to: <the invoice line>"; GST is 10% of what is written off,
  and the last write-off takes exactly the GST left so the notes add up to the invoice. The balance
  counts the notes; the total can't go below zero (a postage allowance included). The club's billing
  contact is emailed the note's private link (`club_adjustment`), and the club's invoice page and club
  page list the notes. **The reason is Attila's only:** it is never on the note, in an email or in
  anything the club's pages receive. It shows on the batch page, in the club's "Disputed invoices"
  section and on the invoice's admin page (not printed); the Clubs list marks the club with an
  asterisk (with words for screen readers). Written off to nothing owing, the batch is Paid and the
  invoice reads "Settled in full by adjustment note"; already paid, the batch page shows the
  overpayment to refund. HubSpot's deal amount is what the club is charged. Write-offs are never
  edited or deleted (a trigger). The note's wording is `[To confirm with the accountant]` before the
  first real one goes to a club (tracked in SCRUM-116, not in the document).
- **After SCRUM-116's UAT (10 Dec 2026):**
  - A note issued after others on the same invoice lists them (number, date, amount, a link) and
    "Total credited on this invoice", frozen in its snapshot (`earlierNotes`, `totalCreditedCents`).
    First notes, and notes issued before this, have neither. Its email shows "Credit on this note",
    each earlier note, the total credited and what is owing. A note's emailed link also opens the
    other notes on the same invoice, and nothing else.
  - Batch rows (a club's page, Open batches) show invoiced, written off, charged, paid (less money
    paid back) and owing; a disputed invoice has a **Disputed** link to its entry on the club's page.
  - An invoice written off in full with nothing paid reads **Settled**, not Paid: admin, the Orders
    page and the club's page. The status is still `paid` and HubSpot still Closed won.
  - Money owing only because of a refund: the batch page asks. **Write off the refunded A$x** opens
    the write-off form filled in (before GST once registered); **The club owes this again** leaves it
    owing. Either answer is kept per refund (`club_refund_decisions`, migration 32; a write-off made
    from the question records its note), so the page stops asking until another refund. The forms
    carry the refunds they were shown: if another came in meanwhile, nothing is recorded and the page
    asks again. The "Club refund recorded" alert says the same.
- **Overdue:** an invoiced batch past its due date with something owing is flagged in the admin
  (batch list and page). Nothing chases the club automatically.
- The HubSpot company and deal come next. Clubs never get discount codes.

## Club leads and the pipeline (SCRUM-93, decided 4 and 9 Nov 2026)

- **The form:** the Clubs page's "Talk to us about your club" posts to `POST /api/clubs/lead`
  (`GET /api/clubs/lead/form` gives the form token). Club name, suburb, contact name, email and a
  rough size are required; phone, message and preferred times are optional. It has the order form's
  abuse protections: a honeypot (`website`), a 3-second minimum fill time (a bot gets a normal 201 and
  nothing is saved), and per-address (5 an hour) and per-email (3 a day, plus-addresses counted as one)
  limits. Nothing about members and no street address is asked for or kept, and the table has no
  such columns.
- **A lead is a club** (`clubs.status` lead, meeting, agreement_sent, then active or inactive), not a
  table of its own. Billing details are only required from Active on (a database check), so they are
  empty until Attila adds them. The migration leaves every existing club untouched.
- **Emails:** the contact gets an acknowledgement ("we'll reply within 1 business day with times"),
  Attila an alert with the club name and the admin link only, both from sales@ with Reply-To attila@.
  A club already on file (same name) gets no second record and no acknowledgement, but Attila is still
  alerted. Outside production the contact's address must be allow-listed or a reserved test domain (the
  rule for a club's billing email), so a real person's address never reaches staging, the outbox or HubSpot.
- **Admin:** Clubs lists leads by stage above the customers; a lead's page shows the enquiry, sets a
  meeting date and moves the lead one step along (or back, or out to Inactive). Active needs the
  billing details first.
- **HubSpot:** a lead is a company (with its "Club stage") and its contact, one-way like the rest.
- **Retention:** a club that never became a customer (no billing details, no batches) is deleted 12 months
  after its last activity, with its HubSpot company and contact (`runLeadRetention`, in the daily job
  and `retention-run`).

## The club agreement (SCRUM-94, decided 4 Nov 2026)

- **Versions** are numbered, dated texts in the repo (`src/clubs/agreements/`, registered in
  `agreement-versions.ts`). v0.1 is Claude's draft for Attila's approval: `approvedOn` stays null until
  he approves that exact text. **The live version** is the newest approved one; outside production the
  newest is live even if a draft, so staging can try it (every email says TEST). Production only sends an
  approved version and **refuses to start while the live version still has a `[To confirm: …]`**.
- **A version is never edited once sent.** A hash of the text is kept at its first send
  (`club_agreements.sha256`); a changed text with the same number is refused at send time, the database
  freezes a sent row (only the acceptance is filled in, once), and production refuses to start if a sent
  version was edited. A change is a new file and a new number.
- **Send** (club page in admin): to the club's contact (the enquiry's contact, else the billing contact),
  from sales@ with Reply-To attila@. The email has the full text, the Schedule (filled in from the club's
  record) and a private link to a printable page (`/club/agreement#token`, `POST /api/clubs/agreement`,
  like invoices: browser print, no PDF engine). A club at Meeting arranged moves to Agreement sent; a
  newer version can also go to an Active club, whose accepted version stays on record until it accepts the new one.
- **Becoming Active:** a club that came in through the form becomes Active only by recording its "I agree" reply (no move, no Reactivate); a club made in admin before agreements, or one with batches, is a customer already and can be reactivated.
- **Record the reply** by hand (replies are read in Gmail; nothing is parsed): version, date of the reply,
  who replied and a note. The club becomes Active (it needs its billing details first).
- **Pickups** (SCRUM-96) call `requireAcceptedAgreement(db, clubId)`: a club that hasn't accepted a
  version can't request one.
- v0.1 says payment is in full for each invoice (no part payments, decided 7 Nov 2026).

## Payment before return, and the postage allowance (SCRUM-102, decided 11 Nov 2026)

- A club pays before its batch goes back (agreement 7.3). The order is Collected → Invoiced → Paid →
  Returned (migration 21). "Re-gritted: invoice the club" issues the invoice and emails it; "Mark
  returned" (with the return date, and a tracking number for post) is only offered once it is paid. A
  batch where every paddle came back unchanged has nothing to invoice and goes back directly.
- The invoice has no due date (it is due before return), so the "overdue" flag no longer fires.
  `CLUB_PAYMENT_TERMS_DAYS` and the overdue check (`isOverdue`) are deliberately KEPT, unused (decided 11 Nov):
  clubs may insist on deferred payment. **Flagged for review after going to production**, when the
  negotiations with clubs have landed (Jira follow-up).
- A posted batch of 6 or more paddles gets a negative line, "Postage allowance", for the standard
  cost of the club's postage TO US (corrected 11 Nov: it is not the return leg): Australia Post's price
  for that many paddles at the club's venue postcode on the invoice date
  (`pricing/postage.ts`, postage only), or an amount entered when that can't be worked out. GST, once
  registered, is on the invoice after it. `[To confirm with the accountant: GST on the allowance.]`
  The postcode is the club's venue postcode (set on the club's page, "Venue"); a club added by hand has
  none, so it falls back to the postcode at the end of the billing address (`postcodeFromAddress`).
- A returned, invoiced batch stays a Closed-won deal in HubSpot.

## Clubs that post their paddles, and meeting times (SCRUM-94/96/93 UAT, decided 10 Nov 2026)

- **Post as well as pickup.** A club outside pickup range can post a box (we supply it) to the
  business address and we post the batch back. A batch has a `method` (`pickup` or `post`), one
  tracking number to us and one back (letters, digits, dashes, up to 60), and the existing free-text
  note. `collected_on` is the day it came into our hands either way; "Record a batch received" in admin.
- **Postage (as decided 11 Nov 2026, replacing the 10 Nov wording):** the club pays the postage to us; for a
  posted batch of 6 or more paddles (`POSTAGE_ALLOWANCE_MIN`) its standard cost comes off the invoice as
  its own line, so clubs are encouraged to send bigger batches. We pay the postage back to the
  club, for every batch (decided 11 Nov; agreement 0.3, 5.3).
- **Agreement 0.2** (0.1 was never sent): dead-spot check in 3.2, a new section 5 for post, custody 6.6,
  later sections renumbered. Liability in transit is `[To confirm]`: to be agreed with each club.
- **Meeting time and length** are optional and set after the date (migration 19). The meeting goes to the
  company's "Club meeting" property in HubSpot (run `hubspot-setup` once per portal after deploying).

## The local pickup service area (SCRUM-102, decided 10 Nov 2026)

- `service-area-suburbs.json` is the single source of truth for the area (never copy suburbs into
  code) and `service-area.ts` checks a venue against it. **The site owns both** (`src/lib/`: the map and
  the suburb list are public site content); they are copied byte-for-byte into `src/clubs/` here, and
  `tests/service-area-parity.test.ts` checks the copies against the site's `main`. Change the site first.
- Inside = suburb matches and (no postcode, or the postcode is one of its postcodes). A listed suburb
  with another postcode is outside and flagged for review (`area_review`); an unknown suburb is postal.
- The lead form takes the venue suburb and postcode (4 digits, required). The club stores the default
  (`fulfilment_default`), the list version (`area_version`), and any admin override
  (`fulfilment_override` + `_at`), so a later list change doesn't silently change existing clubs.
  Admin shows and overrides it; the batch form starts on it; HubSpot's company has "Club pickup or post".
- A new list version is a new JSON `version`; nothing is re-evaluated for existing clubs.
- Agreement 0.3 (0.2 was sent to a staging test club, so it is left as it was) carries Attila's UAT
  wording; the Schedule shows the venue, how batches travel and the list version.

## The club's private link (SCRUM-95, decided 11 Nov and 7 Dec 2026)

- One link per club (not per person), `/club#<token>`, and no login. The site's page posts the token to
  `POST /api/clubs/page` and shows the club's name and each batch (not cancelled ones): collected date,
  paddles, status, returned date, the expected return date, and its invoice (number, total, balance, "Due
  before return", Pay by card). Never members' data, contact details, notes or another club's batches.
- The token is 256-bit and only its hash is kept (`club_link_tokens`). A hash can't be sent again, so each
  send makes a new token; earlier ones keep working until Attila presses **Replace club link** in admin,
  which revokes them all at once, calls off any link email not yet gone (queued, retrying or failed), and
  sends a new one. A link email's token is made under a share lock on the club, so a send in progress
  during a Replace is either called off or revoked by it. A club that isn't Active gets `{ active: false }`
  ("this link is no longer active"), and the link works again if it is reactivated.
- **The club guide on the page (SCRUM-136, decided 21 Dec 2026):** the site's page also posts the token to
  `POST /api/clubs/guide` and shows the club guide and its one-page version, built from the Markdown in
  `docs/customer-guide/` (`club-guide.md`, `club-one-page.md`); the admin handbook is never served this way. Only
  those two pages can be served: they are fixed in `src/clubs/guide.ts`, and the request names no page. A wrong or
  replaced link gets the same 404 as `/page`; a club that isn't Active gets `{ active: false }`. If a page's HTML
  holds an image, script, handler, inline style or any `/admin` address, the guide is not served at all (404
  `no_guide`), so a mistake in the Markdown fails closed. The links between the two pages are sent as
  `#guide-<slug>`; the site keeps them on the page, because changing the address would lose the token.
  The route shares the club page's rate limit (`club-invoice-ip`, 120 an hour per address), and a visit now makes
  two requests (the page and the guide).
- The club's own token also opens its invoices (`/api/clubs/invoice`, `/pay`), so the page links to
  `/club/invoice?n=…#<club token>`; the invoice email's own link works as before.
- The link email (`club_link`) goes to the billing contact and the enquiry's contact (once if the same).
  It is sent from admin (**Send club link**), automatically with the welcome when the "I agree" that makes
  a club Active is recorded, and on "Email me my club link" (`POST /api/clubs/link { email }`): any Active
  club with that billing or enquiry address, to that club's contacts; always the same 202 answer, given
  before the lookup so the time taken doesn't tell either;
  limited like the order page's "Email me my links" (`LINKS_LIMIT_PER_IP_HOUR`, `LINKS_LIMIT_PER_EMAIL_DAY`).
- `club_link_events` records each send, replace, request and welcome with the club and the time, never the
  token or an address; the club's admin page lists them. Page views aren't recorded.
- **Turnaround on a batch:** `batches.turnaround_days` (1 to 65, default `TURNAROUND_BUSINESS_DAYS`), set
  on the admin's "Record a batch received" form and fixed after (as for orders, SCRUM-105). Expected back
  by = the day it came into our hands + that many NSW business days. Batches recorded before it use the default.
- Not yet: tags (SCRUM-97) and upcoming pickups (SCRUM-96).

## Club admin follow-ups (SCRUM-111, decided 8 Dec 2026)

- **Agreements on the Clubs list:** each club shows the version it last accepted and the date recorded,
  and a newer version sent with no reply yet ("0.5 sent 8 Dec 2026, no reply yet"). No time limit is
  coded: Attila decides when a club that hasn't replied is made Inactive.
- **Send latest agreement** (`POST /admin/agreements/send`, repeated `club` fields): a tick box for each
  Active or Agreement sent club that hasn't accepted the live version, and an "All clubs" box; all start
  unticked on every load. Each ticked club is sent in its own transaction through `sendAgreement`, so its
  status doesn't change (an Active club stays Active). Skipped clubs are listed with the reason. The
  result comes back by redirect (counts, club ids and fixed reason codes in the query), so a reload
  never sends again.
- **Pickup email:** recording a batch queues a `club_link` email with reason `batch` to the club's
  contacts: the batch reference, paddles, picked up (or received by post) date, expected back by, and
  the club link. It is the club's record that we have the paddles. Being a link email, a Replace calls it
  off like any other, and it is logged in `club_link_events` (kind `batch`).
- **Paid invoices:** once an invoice is paid in full, `shownNotes` leaves out the "Payment is due…",
  "How to pay…" and "Payment is in full…" notes and shows "Thank you for your business." (admin and the
  site's copy in `src/lib/document.ts`). The stored snapshot is never changed.
- **"Email me my club link" counters:** `club_link_request_counts` holds one number per Sydney day and
  outcome (emailed a club, no club matched, refused by the limit, not a valid address): never an address
  or a connection, so a flood adds to a number, not rows. The Clubs page shows the last 14 days; the
  daily job drops older ones.

## The Orders page: orders and club batches in one table (SCRUM-113, decided 8 Dec 2026)

- The admin Orders page lists individual orders **and** club batches. "Individuals" and "Clubs" tick
  boxes (both ticked by default) choose which.
- A batch counts under the closest order status in the status filters: Collected → In queue,
  Invoiced → Accepted, Paid → Paid, Returned → Completed, Cancelled → Withdrawn. "Waiting on you" also
  lists Collected batches (to re-grit) and Paid batches not yet back ("To take back"). The Status column
  shows the batch's own status. A batch paid after it came back (the flow before SCRUM-102) counts
  under Completed.
- Columns: Type, Reference, Customer or club, Paddles, Status, Created, Last action (the last status
  change), Flags. Newest first by default; every column heading sorts, and again reverses.
- 10 rows a page by default (3, 10, 25, 50 or 100: the same choice as every admin table, SCRUM-124),
  with page links. The warning lines count every order under
  the status filter, whatever the page, search or tick boxes, so a search never hides an alert.
- The search matches part of a reference, a customer's name or a club's name, ignoring case.
- Everything is in the URL (no script needed). A bad sort, size, page or tick-box value falls back to
  the default; an unknown status is still a 404. The rows are built and sorted in
  `src/admin/order-list.ts`.

## One table pattern, and the Documents page (SCRUM-124, decided 10 Dec 2026)

- **The pattern** (`src/admin/table.ts`): the table sits in a labelled, focusable box that scrolls both
  ways; the pager (page links, "Page x of y · n rows") and a **Rows** choice (3, 10, 25, 50 or 100)
  sit underneath; sortable headings are links; filters and a search, where a page has them, are a form
  above. Everything is in the URL and works without script. The Orders page, the club page's tables
  and the Documents page all use it; each page picks its own default size (Orders 10, Documents 25).
- **Documents** (`/admin/documents`): Number, Type, Date of issue, For (the order or club batch),
  Buyer, Total, GST and Refers to (for a credit note, the invoice it credits, linked). Newest first;
  every column except Buyer and Refers to sorts, and Number sorts by its digits within PMP-INV
  (receipts and invoices share it) and PMP-CN, so 9999 comes before 10000. Tick boxes for Receipts,
  Invoices and Credit notes, an issue-date range (both days included; a "from" after the "to" says so),
  and a search of a number, an order or batch reference or the buyer's name (a plain substring match:
  `%` and `_` mean themselves; a customer who was **erased** is never found by name and shows as
  "Erased", though the document is unchanged).
- **No cap:** the list is counted and paged in the database (`src/documents/document-list.ts`), so
  every document is reachable however many there are (the old list stopped at 500 with no warning).
  Smoke-test orders' documents are never listed (there is no flag on a document: `orders.is_smoke`;
  a smoke order never reaches Paid and is deleted after 24 hours).

## "Email me my club link": the request log (SCRUM-114, decided 8 Dec 2026)

- On the Clubs page the 14-day counters sit behind one line ("… N requests in the last 14 days"),
  closed by default; a Close button (admin.js) shuts the table again. Each day with requests links to
  `/admin/link-requests/<day>` (only the last 14 days; anything else is a 404).
- Each request is also logged with the address as typed (cut to 254 characters), its outcome and the
  club(s) matched (a NUL character is stored as �). Only the newest 20 of each Sydney day are kept, so a flood can never hold more than
  280 rows; the counts still count every request. The nightly job drops days past 14. No IP address.
- The privacy page mentions this log (site).

## Return postage on posted club batches (SCRUM-115, decided 8 Dec 2026)

- We pay the postage back to the club when at least 2 paddles in the batch were re-gritted. When fewer
  were (one, or none), the club pays it, unless it put a prepaid return label in the box. Pickup batches
  have no postage. The rule is `returnPostageCase` in `src/clubs/return-postage.ts`.
- Only for clubs that have accepted agreement **0.6** or later (its new 5.3A). Agreement 0.5 promised we
  pay for every batch, so a club still on it keeps that: its posted batches show a warning, and the
  latest agreement can be sent from the Clubs list. What counts is the version accepted on the day the
  batch reached us: a batch sent under 0.5 keeps free return postage even if 0.6 is accepted later.
- The invoice email shows the return postage; a postage-only invoice has its own subject and opening.
- "The club included a prepaid return label" is a tick box when recording a posted batch, shown on the
  batch page and changeable until the batch is invoiced or returned.
- With 1 paddle re-gritted, the invoice gets a "Return postage" line: Australia Post's standard price
  for the batch's paddles to the club's postcode on the invoice date. A different amount needs a reason,
  kept with the batch. The 6+ postage allowance still comes off the paddle.
- With none re-gritted, the invoice is for the return postage alone (no allowance), and the batch can't
  go back until it is paid. With a label it goes straight back, as before.

## Pickup requests (SCRUM-96, decided 11 Nov, 7 Dec and 8 Dec 2026)

- **Who can ask:** an Active club that has accepted an agreement and whose Method is local pickup
  (the service area's default, or Attila's override). A club set to post, or with no Method yet, sees
  why and is pointed to post (and to email if it is just outside the area).
- **The request** (`POST /api/clubs/pickup`, on the club's private link, rate-limited like the page):
  an estimated count of at least 5 paddles (agreement 4.2; fewer: email us), 1 to 5 preferred days
  from 3 business days ahead (agreement 4.1; NSW holidays skipped) up to 56 days out, Morning /
  Afternoon / Evening, and a note of up to 1000 characters. At most 3 open (waiting or confirmed) per
  club; the club row is locked while a request is added, so two at once can't pass the cap.
- **Emails:** Attila gets `alert_club_pickup` (reference and admin link only). **SCRUM-130:** each of
  the club's contacts (billing and enquiry contact, once each) also gets a `club_pickup` note that a
  request was made (reference, roughly how many paddles, the days and times asked for, and "if this
  wasn't you, reply and we'll replace the link"); never a link, a token or the club's own note, so a
  link in the wrong hands is noticed quickly. A refused request sends nothing. The page shows the
  request at once as "Waiting for us". When Attila accepts, rejects or cancels, `club_pickup` goes to
  the same contacts again.
- **A posted box (SCRUM-130):** announcing one sends Attila `alert_club_posted` and the contacts a
  `club_posted` note (batch, count, posting day, tracking number; same rules).
- **Replacing the club link (SCRUM-130):** saving a changed billing or enquiry email on an Active club
  with a working link offers a Replace button on the club page (never automatic: a save revokes
  nothing). The Club link section says when the link was last sent and last replaced.
- **Admin:** Pickups (menu) lists requests to answer, then confirmed ones; each request's page has
  Accept (date, the window as Attila types it, the batch's turnaround: default 10, 1 to 65), Reject
  (a reason the club sees as typed) and, once confirmed, Cancel (optional reason). A club's page
  lists its own requests.
- **Agreement 7.5:** when the club has an invoice still owing more than 5 business days after it was
  issued, the request page warns on Accept. Nothing is blocked.
- **At the visit:** "Record the batch" on a confirmed request makes the batch (picked up, the request's
  turnaround, the count made with the club) and closes the request as Picked up, linked to it, in one
  transaction; the club's contacts get their receipt as for any batch. A Picked up request no longer
  counts toward the cap.
- **"I've posted a box"** (`POST /api/clubs/posted`): any Active club with an accepted agreement (a
  pickup club too, agreement 5.1) gives the count (1 to 500), the day it posted (today or the last 14
  days), the tracking number and a note. That makes a batch in the new **Expected** status (posted,
  `posted_on` set; `collected_on` holds the posting day until arrival), and `alert_club_posted` goes to
  Attila (reference and admin link only). At most 3 on their way per club. The club's page shows it
  as "On its way to us".
- **Arrival:** on the batch page Attila confirms the day it arrived, the real count, the turnaround
  (counted from arrival) and any return label: the batch is Collected and the receipt goes to the
  club's contacts. A box that never comes, or wasn't agreed, he rejects with a reason (`club_posted`
  emails it to the contacts); the batch is Cancelled with the reason kept.
- **Elsewhere:** Expected boxes are in "Waiting on you" and under Submitted on the Orders page, which
  also flags pickup requests to answer. HubSpot doesn't mirror an Expected box (no new deal stage, so
  no setup run is needed); it becomes a deal once it has arrived.

## The admin club page and the Club Change Log (SCRUM-125, decided 10 Dec 2026)

- **Order:** the header and HubSpot line; Pipeline (only while Lead, Meeting arranged or Agreement
  sent); Edit the club's details (collapsed); Make inactive or Reactivate (an inactive club that never
  agreed is reopened as a lead); Pickup requests; Record a batch received; Batches; Agreement (UAT: a closed section whose line says where things
  stand, with a paged table, 3 a page, open while paged: `ap`/`an`); Club
  link; Disputed invoices; Club Change Log.
- **One details form** (`src/clubs/details.ts`): name, billing, ABN, contact, venue suburb and postcode,
  rough size, Method and notes, one Save. Billing is needed for an Active or Inactive club; a lead gives
  all three or none. A changed venue works out the service area's default again; the Method override
  still wins, and the page says so. The contact's email is held to the staging allow-list only when it
  changes, and a club with no billing email must keep a contact email (its emails go there). Whether a
  club came in through the enquiry form, and so needs its "I agree" before it is Active, is its own
  column (`from_enquiry`, migration 33), no longer read from `contact_email`, which can now be edited.
  The old `/venue` and `/fulfilment` routes are gone.
- **Tables:** Batches (10 a page), Disputed invoices (3) and the Change Log (3) scroll both ways in a
  focusable box, with page links and a Rows choice (3, 10, 25, 50, 100) in the address (`bp`/`bn`,
  `dp`/`dn`, `lp`/`ln`, `lq` for the search), so they work without the script. A batch's Disputed link
  (`?inv=PMP-INV-…`) shows the page its invoice is on, with its notes and reasons open.
- **Club Change Log** (`club_change_log`, migration 33; `src/clubs/change-log.ts`): type, time, who
  (admin, club or system) and details as JSONB, shown as one line of JSON with the key fields first.
  Written in the same transaction as the change: Lead received (the enquiry's words, by the club), Club
  details (from and to), Pickup or post method, Status, Meeting, Agreement sent and accepted, and the
  club link (sent, replaced, requested, welcome, and with a batch email). Never a name, an email address
  or a phone number: those, the billing address and the notes are logged as "changed" only, and an
  agreement's note isn't logged. One exception (Attila, 10 Dec 2026 UAT): "Agreement accepted" names who
  replied (`acceptedBy`; migration 34 added it to the entries already logged). Searchable by type, who and details. Entries go
  with the club (a lead deleted after 12 months). The migration backfilled the enquiry, link events,
  agreements sent and accepted, and each current Method override; earlier status moves and Method
  changes weren't recorded.
- **HubSpot:** the company's "Club enquiry message" and "Club preferred meeting times" (`hubspot-setup`
  makes them; run it, then a resync, after deploying). The admin page shows them only in the log's
  Lead received entry.

## The ledger for the accountant (SCRUM-86, decided 14 Dec 2026)

Admin → **Ledger** (`/admin/ledger`). Cash basis: an entry is dated the Sydney day the money moved, and
a financial year runs 1 July to 30 June. Entries are never edited or deleted (a database trigger);
a mistake is **reversed** by the exact opposite, dated the day you reverse it, with a reason, so a year
already sent to the accountant doesn't change.

- **Automatic entries** (`src/ledger/ledger.ts`) are derived from the payments, club payments and
  refunds, and credit notes the service already keeps, each under its own key, so each is written once
  and anything from before the ledger is filled in. A job runs every 2 minutes, and the page and files
  bring it up to date before they are shown. The payment code doesn't know the ledger exists.
- Every Stripe payment is **income** at the full amount, with Stripe's **fee** as its own entry
  (category "Payment fees"), a payment that was flagged and never applied included. A fee Stripe
  hasn't worked out yet is added when it has (the poller keeps asking, and the page says how many are
  missing). **Refunds** are negative entries, dated the day Stripe made them, however late the service
  hears of it (a credit note's "refunded on" date follows). A write-off moves no money, so has no entry.
- **GST:** 0 before `GST_REGISTERED_FROM`. After it, income and refunds take the share shown on the
  receipt or invoice; a fee takes the tax part Stripe reports (0 if it reports none:
  `[To confirm on staging/production: whether Stripe's balance shows the GST on its fee]`); an
  expense takes what you type from the supplier's tax invoice.
- **Expenses** are typed in admin. Categories: `LEDGER_EXPENSE_CATEGORIES` (comma-separated); unset,
  the list in `DEFAULT_EXPENSE_CATEGORIES`.
- **No customer details:** an order's reference or a club's name only, so erasure and retention leave
  the ledger alone. Kept at least 5 years: nothing deletes it. Don't type a customer's details into an
  expense or a reason.
- **Check against Stripe** (on demand, read only) compares the year's balance transactions with the
  same year's entries, lists anything without one, and lists **payouts** to the bank, which are not
  income. A charge of Stripe's own (not a payment's fee) is cleared by adding it as an expense with its
  `txn_…` id. `[To confirm on staging: the restricted key can list the balance and expand its charges and refunds]`

### The files

Amounts are dollars with two decimals; money out is negative; `net` is `total` less `gst`. Text that a
spreadsheet would run as a formula starts with an apostrophe.

`ledger-FY2026-27.csv`, every entry, oldest first:

| Column | What it is |
| --- | --- |
| `entry` | The entry's number |
| `date` | The day the money moved (YYYY-MM-DD, Sydney) |
| `type` | `income`, `refund`, `fee` or `expense` |
| `category` | Direct orders, Club batches, Payment fees, or the expense category |
| `description` | What it was |
| `reference` | Order or club batch reference (blank for expenses) |
| `method` | Card, PayID / bank, or Cash |
| `total`, `gst`, `net` | Including GST, the GST, and excluding it |
| `source` | The Stripe id, document number, or `manual` |
| `supplier`, `receipt_kept`, `receipt_location` | Expenses only |
| `entered_by` | `system`, or who typed it |
| `reverses_entry`, `reason` | On a reversal: the entry it cancels, and why |

`summary-FY2026-27.csv`: `financial_year, type, category, entries, total, gst, net`, one row for each
type and category, an `All` row for each type and for the year, and once registered `gst_collected`
(on income less refunds) and `gst_paid` (on expenses and fees) in the `gst` column.

`payouts-FY2026-27.csv` (from the Stripe check): `date, amount, stripe_id, type`.

## Database (SCRUM-64)

PostgreSQL 18, one server per app, never shared. `DATABASE_URL` is required and secret. Versioned
migrations (`src/db/migrations.ts`) run on startup before the service listens; a failure exits,
so the container never becomes healthy and staging rolls back. Migrations are additive only.

Tests run on PGlite (Postgres in WebAssembly, in-process) locally, and on a real Postgres 18 in
CI's container test, which leaves a "database tests ran on real Postgres" annotation. To run
them against your own Postgres: `TEST_DATABASE_URL=postgres://… pnpm test` (each test gets its
own schema, dropped afterwards).

## Logs

One JSON line per event, with references, counts, timings and hash prefixes only: never names,
emails, addresses, phone numbers or raw IPs. Errors are logged as type, code and stack frames,
because library messages can quote input values. A test checks this across the order flow.

## Settings and secrets (SCRUM-18)

All settings come from environment variables; see `.env.example` for the full list.

| Where | Values come from |
| --- | --- |
| Your Mac | `.env` (git-ignored), copied from `.env.example` |
| Staging (home-server) | `/etc/picklemypaddle/integrations.env`, root-only (`picklemypaddle-infra` runbook) |
| Production (OVH, later) | the same pattern on the OVH server |

- **Refuses to start** if a required setting is missing or invalid. The error names every
  problem setting, never its value, and the exit code is 78.
- **Stripe keys must be test-mode (`rk_test_…`/`sk_test_…`) outside production.** A live key on dev or
  staging stops the service, so staging can never charge a real card. A test key in production
  stops it too.
- **HubSpot** uses a separate test portal outside production.
- **GST and ABN** (SCRUM-81): a bad `GST_REGISTERED_FROM` date or an ABN that fails the ATO
  checksum stops the service.
- **Email:** outside production the service won't start without `EMAIL_ALLOWLIST`; in production
  it needs `RESEND_API_KEY` and ignores any allow-list. The allow-list is logged only as a count.
- Secret values are never logged. Startup logs show them only as `[set]`.
- The website only ever gets public values, such as the HubSpot portal ID. Private tokens stay
  in this service.

## CI

Every PR runs type-check, unit tests, build, the admin walk-through in Chromium (`test:e2e`) and a
gitleaks secret scan. CI also builds the
Docker image and, beside a real Postgres 18, checks that it:
- refuses to start without settings and names them (`DATABASE_URL` included);
- refuses a live Stripe key on staging, and an invalid `DATABASE_URL`, without printing either;
- never becomes healthy when the database can't be reached;
- passes the whole test suite against real Postgres (annotated);
- starts healthy as a non-root user, migrates and reports the database on `/api/status`;
- takes a real order end to end and stores a metadata-free 2560 px photo;
- contains no sharp, uses the libvips tools, and runs read-only like the stacks;
- refuses a 61 MB body with 413;
- passes Trivy (Alpine's libvips packages included).

Merges to `main` publish `ghcr.io/thehunfromoz/picklemypaddle-integrations:staging` and `:<sha>`.
