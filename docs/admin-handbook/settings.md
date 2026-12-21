# Settings: prices, postage, discount codes and business details

Only discount codes are managed in the admin. Everything else is a setting on the server or a change
to the code, so ask for it.

## Prices

| Price | Now | How it changes |
| --- | --- | --- |
| Re-grit, direct order | A$60 a paddle, both faces | A code change: a new dated price list. Orders already accepted keep their price. |
| Re-grit, club | A$54 a paddle | The same. Also a term of the club agreement. |
| Turnaround | 10 business days, or what you type when accepting | A setting in the code |

The website and the service each show prices; both are changed together.

## Return postage

Worked out from the paddle count and postcode, using a dated copy of Australia Post's prices. **A new
table is needed each July.** You can override the amount when you accept an order, with a reason
([how](troubleshooting.md#changing-the-postage)).

## Discount codes

**Create**

1. Open **☰ Menu → Discount codes → Create codes**.
2. Choose **One per person** (unique codes, used once each) or **Shared** (one code for many).
3. Type a **Prefix** (letters and digits), and choose what it gives: free re-grit for some paddles,
   dollars off, or percent off.
4. Set the uses, the last day and a note if you like, then click **Create codes**.

**Stop one:** open it and click **Deactivate**. Orders already placed keep their discount.
**Reactivate** turns it back on.

A code never reduces postage, and clubs don't get codes. Don't put a customer's name in a shared
code's note.

## Business details

| Setting | Used on |
| --- | --- |
| `BUSINESS_NAME` | Receipts, invoices, notes (empty = PickleMyPaddle) |
| `BUSINESS_ABN` | The same; needed to charge live payments |
| `BUSINESS_PAYID` | "How to pay" on club invoices; needed before a real club invoice |
| `GST_REGISTERED_FROM` | [The GST switch](payments.md#the-gst-switch-over-date) |

These live on the server. In production only you change them, on the server itself; the admin never
edits them and Claude can't reach them. The steps are in run-sheet 4 (the infra repo,
`runbooks/run-sheets.md`).

## What this section leaves out

| Left out | Why |
| --- | --- |
| Keys for email, Stripe and HubSpot | Set on the server; never typed into the admin or a chat |
| Website text, blog and reviews | Changed in the website, not here |
