# PickleMyPaddle admin handbook

How to run PickleMyPaddle from the admin, written for the owner and organised by **task**, not by
screen. Each section follows one job from start to finish and says, at every step:

- **You do:** what to click and type in the admin.
- **Customer view:** a short pointer to the matching step in the
  [customer guide](../customer-guide/index.md), which shows the email the customer gets and the
  order-status page they see.

The usual path is documented in full. Statuses and events that are less common are listed in a table
with what each means, and what to do about them is in the troubleshooting page.

> **Who sees what (planned).** The **customer guide** is for customers and for you. This **admin
> handbook** is for you only. Both are to be reachable from a Documentation entry in the admin's
> menu; customers see only the customer guide on the website. This pilot is the Markdown. See the
> pull request for how the HTML is proposed to follow.

> **Status: pilot.** Only the first section is written. It is here so the level of detail and the
> style can be agreed before the rest is written (SCRUM-121, in the documentation epic SCRUM-118).
> Anything marked **[To confirm: …]** is a fact the code or staging could not settle.

## Sections

| # | Section | State |
| --- | --- | --- |
| 1 | [A direct order, start to finish](direct-order.md) | Pilot, for review |
| 1b | [Troubleshooting: direct orders](troubleshooting.md) | Pilot, for review |
| 2 | Daily and weekly routine | Not yet written |
| 3 | Clubs: from first contact to a returned batch | Not yet written (depends on the club programme, SCRUM-95/96) |
| 4 | Payments, receipts and invoices | Not yet written |
| 5 | Settings: pricing, postage, discount codes, business details | Not yet written |
| 6 | HubSpot: what is mirrored, and how to resync | Not yet written |
| 7 | Privacy: deletion requests and retention | Not yet written |
| 8 | When something looks wrong | Not yet written |
| 9 | Signing in: the admin is reachable only over Tailscale | Not yet written |

The list follows the scope of SCRUM-121. **[To confirm: Attila]** whether the order and the
grouping suit you.

## How to read the screenshots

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

**[To confirm: Attila]** how this is checked. SCRUM-121 asks for the method to be recorded in
`picklemypaddle-infra/docs/qa-gates.md`, and the upkeep story (SCRUM-122) is still in Backlog.
Nothing in this pilot changes `qa-gates.md`.
