# PickleMyPaddle admin handbook

How to run PickleMyPaddle from the admin, written for the owner and organised by **task**, not by
screen. Each section follows one job from start to finish and says, at every step:

- **You do:** what to click and type in the admin.
- **Customer view:** a short pointer to the matching step in the
  [customer guide](../customer-guide/index.md), which shows the email the customer gets and the
  order-status page they see.

The usual path is documented in full. Statuses and events that are less common are listed in a table
with what each means, and what to do about them is in the troubleshooting page.

> The **customer guide** is for customers and for you. This **admin handbook** is for you only.
> Anything marked **[To confirm: …]** is a fact the code or staging could not settle.

## Sections

| # | Section |
| --- | --- |
| 1 | [A direct order, start to finish](direct-order.md) |
| 1b | [Troubleshooting: direct orders](troubleshooting.md) |
| 2 | [Daily and weekly routine](routine.md) |
| 3 | [Clubs: from first contact to a returned batch](clubs.md) |
| 3b | [Troubleshooting: clubs](clubs-troubleshooting.md) |
| 4 | [Payments, receipts and invoices](payments.md) |
| 5 | [The ledger and the accountant's files](ledger.md) |
| 6 | [Settings: prices, postage, discount codes, business details](settings.md) |
| 7 | [HubSpot: what is copied there](hubspot.md) |
| 8 | [Privacy: deletion requests and retention](privacy.md) |
| 9 | [When something looks wrong](something-wrong.md) |
| 10 | [Signing in](signing-in.md) |

## How to read the screenshots

- The pictures in the direct-order pages are from **staging**; those in the other sections are from a
  local copy of the admin with made-up data.
- Every screenshot is from the **staging** site with **test data**: a made-up customer, a drawn
  stand-in for a paddle photo, and Stripe's test card. Nothing here is a real order.
- Staging pages carry a yellow "Preview" bar, "TEST" badges and a "TEST order" notice. The live site
  and the live admin do not.
- Order references (like `PMP-Q3SXS`) differ from picture to picture because several test orders
  were used. Yours will be different again.
- Pictures of what the customer sees are in the [customer guide](../customer-guide/your-order.md), not here.
- Emails are shown as the real email templates render them. Staging does not deliver mail to test
  addresses, so these are not photographs of an inbox.
- Pictures show a moment in time. If a button or a word has changed, the words in the text are the
  ones to trust, and the picture needs retaking.

## Terms used

| Word | Meaning |
| --- | --- |
| **Order page** | The admin page for one order. |
| **Status page** | The private page the customer opens from their link. It shows their order's progress, never their name or address. |
| **Status** | Where an order is: Submitted, Questions, Accepted, Paid, In queue, Re-gritted, Posted back, Completed, and the closed ones: Rejected, Withdrawn, Lapsed, Refunded. |
| **Business day** | A weekday that is not a public holiday. |

## Keeping the handbook true

Automatic tests fail if the admin gains a screen or a button, or an order, batch or club gains a
status, that this handbook doesn't cover, and if a button the handbook names is renamed. They can't
tell that a description has gone out of date: that is checked when a feature changes.
