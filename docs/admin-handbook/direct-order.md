# A direct order, start to finish

A **direct order** is one from an individual who posts their paddle(s) in, as opposed to a club
batch. This section follows one order from the moment it arrives to the moment it completes, then
covers what can go wrong.

> **Pilot section.** Written from the code (`src/orders/transitions.ts`, the admin routes and the
> email templates) and checked by running a real test order on staging. Unknown facts are marked
> **[To confirm: …]**.

## The path in one picture

```
Submitted ──► Accepted ──► Paid ──► In queue ──► Re-gritted ──► Posted back ──► Completed
   │  ▲          │          │
   ▼  │          ▼          ▼
Questions     Lapsed     Withdrawn          Closed ends: Rejected, Withdrawn, Lapsed, Refunded
   │
   ▼
Rejected
```

(From Submitted you can also go straight to Rejected or Withdrawn. From Questions you can go to
Accepted, Rejected or Withdrawn, and Questions lapses if nobody replies. Accepted can also be
Withdrawn.)

You move an order along with the **Next step** buttons on its order page. Two moves are never
yours: **Paid** is set by Stripe when the customer pays, and **Refunded** by Stripe when a refund is
made. The system makes two moves for you: **Lapsed** and **Completed**.

### What the customer is told at each status

| Status | Customer gets an email? | Their status page says |
| --- | --- | --- |
| Submitted | Yes: "We've got your order" | Received: we're checking your photos |
| Questions | **No** | We have a question: please check your email |
| Accepted | Yes: "…accepted: how to pay and post your paddle" | Accepted: payment link sent, with **Pay now** |
| Paid | Yes: "Payment received…", with the receipt | Paid: waiting for your paddle to arrive |
| In queue | Yes: "Your paddle arrived" | Arrived: in the re-grit queue |
| Re-gritted | **No** | Re-gritted: getting ready to post back |
| Posted back | Yes: "Your paddle is on the way back" | Posted back to you |
| Completed | **No** | Completed |
| Rejected | Yes: "About your order…" | Not accepted: see our email for why |
| Withdrawn | **No** | Withdrawn |
| Lapsed | **No** | Closed: no reply received (after Questions) or Closed: not paid within 30 days of acceptance (after Accepted) |
| Refunded | Yes: "Refund for…", with a credit note | Refunded: see our email for details |

"No email" means the system sends nothing. Where that matters, the step says so.

---

## 1. A new order arrives

The customer fills in the order form on the website: their details, the brand and model of each
paddle, and a front and a back photo of each.

**You do:** nothing yet. You get an email.

**You get:** "New order PMP-… (1 paddle)", with an **Open it in admin** button. It holds only the
reference and the number of paddles: no names and no photos.

**The customer gets:** "We've got your order PMP-…". It lists their paddles, says we will reply
**within 1 business day**, says there is nothing to pay yet, and gives their private status link.

**The customer sees:** the confirmation on the form, and later their status page, which says
*Received: we're checking your photos*.

![The confirmation the customer sees after sending the order](images/01-customer-order-confirmation.png)

*The confirmation shows their reference and a private link. (The link is hidden in this picture.)*

The 1-business-day reply is a promise to the customer. The admin warns you when you are past it
(step 2).

## 2. Find the order in the admin

1. Open the admin.
2. Choose **Orders** from the **☰ Menu**. You land on **Waiting on you**.
3. Find the order. New orders are at the top: the list is sorted by when they were created.
4. Click its reference (for example `PMP-Q3SXS`).

![The Orders list, filtered to one new order](images/02-admin-orders-waiting.png)

*In this picture the Search box holds the order's reference, so only one row shows. You will normally see every order waiting on you.*

**Waiting on you** shows orders in Submitted, Questions, Paid, In queue and Re-gritted. It also shows
any order with a payment to check. The row for an order can carry these flags:

| Flag | Meaning |
| --- | --- |
| **Reply overdue** | You are past the 1-business-day reply promise. |
| **Due soon** | The order is due back in the post within 2 business days. |
| **Past promise** | The "back in the post by" date has passed. |
| **Check payment** / **Payment after lapse** | A Stripe payment was not applied. See "Payment not made" below. |

The row also says "lapses in N days unless paid" for an Accepted order.

At the top of the list you may also see "N pickup requests to answer". That is for clubs and is not
covered here.

## 3. Check the order

On the order page, from the top:

1. **Next step** lists the moves open to you from the order's status.
2. **Customer** shows name, email, phone, return address and the price.
3. **Paddles** shows each paddle's front and back photo. Click a photo to open it full size.
4. **Notes** is for you only: use **Add a note** for anything you want to remember. The customer never sees notes.
5. **History** records every move, when, and who made it (the customer, you, Stripe, or automatic).
6. **Emails and HubSpot** lists every email and HubSpot update for the order, and whether it went.

![An order page in Submitted: the Next step buttons, the customer's details and the paddle photos](images/03-admin-order-submitted.png)

*The photos here are drawn stand-ins. Real photos appear in the same place.*

Look at the photos and decide. From **Submitted** you have four choices:

| Move | Use it when | The customer gets |
| --- | --- | --- |
| **Move to Accepted** | You can re-grit the paddle | The acceptance email, with the price |
| **Move to Questions** | The photos are unclear and you need to ask something | **Nothing from the system** |
| **Move to Rejected** | You can't re-grit it | An email with your reason |
| **Move to Withdrawn** | The order should simply be closed (for example, the customer asked to cancel) | **Nothing from the system** |

## 4. Accept the order

1. Click **Move to Accepted**. The form opens.
2. Read the figures it shows: re-grit (A$60 a paddle), any discount code, the **calculated return postage**, and the total.
3. Leave **Return postage** as calculated, unless you have a reason to change it (see "Postage override").
4. Check **Turnaround**. It starts at the default of 10 business days (see "Turnaround override").
5. Add an **Internal note** if you want one. The customer never sees it.
6. Click **Move to Accepted**.

![The Move to Accepted form](images/04-admin-accept-form.png)

The price is **fixed at this moment** and saved on the order. Later changes to prices or postage do
not alter it.

**The customer gets:** an email "PMP-… accepted: how to pay and post your paddle". It shows the
re-grit, any discount, return postage, total and GST wording, a **Pay now on your order page**
button, and when the paddle will be back in the post.

![The acceptance email](images/05-email-accepted.png)

> **Gap found: [To confirm: postal address and packing tips].** The email still contains this
> placeholder where the customer expects the address to post their paddle to. The "payment
> received" email has the same placeholder. The payment confirmation page tells the customer the
> address is "in your acceptance email". This needs real wording before the first live order.

**The customer sees:** *Accepted: payment link sent*, the amount to pay, and a **Pay now** button.
(The status is labelled "payment link sent", but there is no link in the email to a payment page.
The button sits on their status page and opens Stripe.)

![The status page once the order is accepted](images/06-customer-status-accepted.png)

### Postage override

The form works out postage from the paddle count and the customer's postcode. To charge something
else:

1. Type the new amount in **Return postage (A$)**, in dollars (for example `15.00`).
2. Fill in **Reason**. It is required once the amount differs from the calculated one. It is kept in
   the history and **never shown to the customer**.
3. Click **Move to Accepted**.

If you leave the reason out, the page refuses with *"Say why the postage isn't the calculated
A$11.70."* and nothing changes. When it works, the order page shows *"Postage overridden
(calculated A$11.70): your reason"* and the history records the old and new amounts.

If postage can't be calculated for an address, the box is empty and the reason is required.
The postage must be between A$0 and A$1,000.

### Turnaround override

**Turnaround** is the number of business days, counted from the day the paddle arrives, that you
promise to have it back in the post. It must be a whole number from 1 to 65.

- It goes into the acceptance email ("back in the post within N business days of arriving").
- It sets the "back in the post by" date, which is worked out when you mark the paddle as arrived (step 6).
- **It can't be changed after the order reaches In queue**, so set it right here.

### A discount code

If the customer entered a discount code, the form shows it as a line off the re-grit price. Codes
never reduce postage, so the total is never A$0. If a code would make the total A$0, the page
refuses and tells you to charge the return postage.

## 5. Wait for the customer to pay

**You do:** nothing. The order page says *"Waiting for the customer to pay: Stripe sets Paid when
they do."* You can't mark it paid yourself.

**The customer** clicks **Pay now** on their status page. That opens Stripe's own payment page,
where they pay by card. Their card details go to Stripe and never to us. **[To confirm: Attila]**
Stripe's page also offered Klarna and Zip on staging, while the site says "pay by card". Say if
those are meant to be on.

When Stripe confirms the payment (a few seconds if the customer returns to the site; otherwise
within a couple of minutes), the order moves to **Paid** by itself.

**The customer gets:** "Payment received for PMP-…: now post your paddle", with the receipt number
and a link to view or print it. It carries the same **[To confirm: postal address and packing
tips]** placeholder as the acceptance email.

**The customer sees:** *Paid: waiting for your paddle to arrive*, "Paid A$71.70 on 9 December",
and a **Receipts** line with a link to the receipt (numbered like `PMP-INV-0015`).

**You see:** on the order page the status is Paid, History shows "Paid … by Stripe", a **Payment**
section shows the amount, the Stripe fee once known and an **Open in Stripe** link, and a **Receipts
and credit notes** section lists the receipt.

*No screenshot of this step: the customer's page is the one in step 4 with the "Paid" line and the
receipt link added (compare the picture in step 6), and the admin's Payment section shows Stripe's
payment ID, which must not be published.*

## 6. The paddle arrives

When the paddle reaches you:

1. Open the order and click **Move to In queue**.
2. Check **Day the paddles arrived**. It starts as today. Change it if the paddle arrived earlier.
   It can't be in the future.
3. Click **Move to In queue**.

*No screenshot of the form: it is a single date box and a button.*

**The customer gets:** "Your paddle arrived (PMP-…)". It gives the arrival date and **Back in the
post by** a date: the arrival day plus the turnaround you set, counted in business days. It also
shows the receipt link again, for anyone who missed it.

**The customer sees:** *Arrived: in the re-grit queue*, the "back in the post by" date, and how
many paddles are ahead of theirs ("Yours is next in the queue").

![The status page while the paddle is in the queue](images/07-customer-status-in-queue.png)

That date is now a promise. The admin flags the order as **Due soon** in the last 2 business days
and **Past promise** after it.

## 7. Re-grit the paddle

When the work is done, open the order and click **Move to Re-gritted**.

**The customer gets:** nothing.

**The customer sees:** *Re-gritted: getting ready to post back*, with the same "back in the post
by" date.

*No screenshot: only one line of text changes on the page from step 6.*

## 8. Post it back

1. Post the paddle and note the tracking number.
2. Open the order and click **Move to Posted back**.
3. Type the **Tracking number**. It is required. Use letters, digits, spaces and dashes only, up to 64 characters.
4. Click **Move to Posted back**.

![The Move to Posted back form](images/08-admin-posted-back-form.png)

**The customer gets:** "Your paddle is on the way back (PMP-…)". It shows the tracking number and
asks for a short review, with a **Leave a short review** button.

**The customer sees:** *Posted back to you*, the tracking number, and a review form ("How did we
do?") under their order history. The review form is open from now.

![The status page after posting back](images/09-customer-status-posted-back.png)

## 9. The order completes

**You do:** nothing. **Ten days after you posted it back** the system moves the order to
**Completed** by itself (the history says "Automatic: 10 days after posting back"). If you want to
close it sooner, click **Move to Completed**.

**The customer gets:** nothing for Completed.

**Review reminder:** if the customer has not left a review, one reminder email goes 10 days after
posting back. It is the only reminder.

**If they review:** you get an email. If they allowed quoting, it shows the review; if not, it tells
you to read it in the admin. The review also appears on the order page under **Review**. To use a
review on the website, add it to the site's testimonials file by pull request.

That is the whole path. Everything below is what happens when it goes differently.

---

# When something goes wrong

## You need to ask the customer something (Questions)

1. On a Submitted order, click **Move to Questions**. You can add an internal note.
2. **Write to the customer yourself**, from your own mailbox, using the email on the order page.
   **The system sends no email** for this move.

The customer's status page says *We have a question: please check your email*. They are relying on
you to have sent one.

From Questions you can **Accept**, **Reject** or **Withdraw**. If nothing changes for **30 days** the
order **lapses** by itself: the customer's page says *Closed: no reply received*, and they get no
email.

## Rejecting an order

1. On a Submitted or Questions order, click **Move to Rejected**.
2. Type the **Reason**. It is required. **It is sent to the customer exactly as you type it**, so
   write it as you would write to them.
3. Click **Move to Rejected**. The button is red because this closes the order.

![The Move to Rejected form](images/10-admin-reject-form.png)

**The customer gets:** "About your order PMP-…": "Unfortunately we can't re-grit it:" followed by
your reason in quotes, then "You haven't been charged anything." and an invitation to reply.

**The customer sees:** only *Not accepted: see our email for why*. **Your reason is not on their
page**, so it matters that the email arrives.

A rejected order is closed: it has no buttons. You can reject only while an order is Submitted or
Questions. After you accept, use **Withdrawn** instead.

*No screenshot of the customer's page: it is the same layout as step 4, with the line above.*

## Payment not made

If the customer does not pay after you accept:

| When | What happens |
| --- | --- |
| Day 14 after acceptance | The customer gets one email, "PMP-… is waiting for payment". It gives the date the order lapses and a **Pay now on your order page** button. |
| Day 30 | The order **lapses** by itself. The customer gets **no email**. Their page says *Closed: not paid within 30 days of acceptance*. Any open Stripe payment page for it is expired. |

Days are counted as Sydney calendar days from the acceptance. Until then, the order's row in the
list says "lapses in N days unless paid".

**If the customer pays after the order has lapsed or been withdrawn**, the payment is *not*
applied. You see a **Check payment** or **Payment after lapse** flag, and you get an email "Payment
to check". Open the order, then choose one:

1. **Reinstate as paid:** type why in the required box and click **Reinstate as paid**. The order
   moves to Paid and the payment becomes its payment. Your note is kept in the history.
2. **Refund it** in the Stripe dashboard (see "Refunds").

The same flag appears for a payment of the wrong amount, or a second payment for an order that is
already paid. Those are never applied automatically. Check them in Stripe and refund there if needed.

**Trying it on staging:** this can be tested without waiting a month. **[To confirm: Attila]** which
of the staging commands below you want the handbook to name, and what the production equivalent is.
`ssh pmp-staging cli backdate-order PMP-XXXXX 15d`, then `ssh pmp-staging cli unpaid-run`, queues the
day-14 reminder. Moving it back another 16 days and running `unpaid-run` again lapses it. Both only
work on test orders.

## Cancelling (Withdrawn)

Use **Move to Withdrawn** when an order should be closed at the customer's request or for any reason
other than "we can't re-grit it". It is open from Submitted, Questions, Accepted and Paid, and it
closes the order.

- **The system sends no email.** Tell the customer yourself.
- **If they had already paid**, you must also refund them in Stripe. Withdrawing does not refund.
- **If they pay later**, the payment is flagged. See "Payment not made".

After the paddle has arrived (In queue and later) there is no Withdraw button. **[To confirm:
Attila]** what to do if a customer cancels after that. Today the only route is a refund in Stripe.

## Refunds

**There is no refund button in the admin for a direct order.** Refunds are made in the **Stripe
dashboard**. The order page's **Payment** section has an **Open in Stripe** link.

Once you refund there, the admin picks it up by itself (on staging within about 2 minutes **[To
confirm: how fast on production, where Stripe tells us directly]**) and then:

1. The refunded amount shows on the order page, with a note "Refund recorded from Stripe".
2. A numbered **credit note** (`PMP-CN-…`) is issued against the receipt.
3. **The customer gets** "Refund for PMP-…" with the credit note and the line "Refunds usually take
   5 to 10 business days to show on your statement".
4. If it was a **full** refund, the order moves to **Refunded**. The customer's page then says
   *Refunded: see our email for details*. This works from Paid, In queue, Re-gritted, Posted back,
   Completed and Withdrawn. A **partial** refund gets a credit note and an email but the status
   does not change.

*Not run on staging for this pilot: I could not make a refund without the Stripe dashboard. This
part comes from the code (`src/payments/payments.ts`). **[To confirm: Attila]** a staging refund to
check the email and credit note.*

## An email or a HubSpot update did not go

The **Emails and HubSpot** box on every order page shows each item as one of:

| State | Meaning |
| --- | --- |
| pending / sending | Queued. It goes within about a minute. |
| sent | Delivered to the email provider. |
| suppressed | Deliberately not sent. On **staging this is normal**: only a short list of addresses receives mail there, and a test customer shows "not_allow_listed". |
| failed | It did not go. A **Retry** button appears next to it. |

Click **Retry** on a failed item to queue it again.

On staging, every HubSpot update on the test orders in this pilot showed *failed · http:400*.
**[To confirm: Attila]** why. It may be the made-up `.test` addresses, or a HubSpot setting.

## Other things you can do on an order

- **Add a note** (any time): for you only.
- **Move to Withdrawn** (see above).
- **Keep it longer** (under **Retention**): keeps the order's data past its normal deletion date,
  until a date you choose, with a reason (for example a dispute). Not covered further in this section.

---

## What this section leaves out

Everything in the order code that is not described above, so nothing is silently missing:

| Left out | Where it is | Why |
| --- | --- | --- |
| Club batches, pickups, agreements, club refunds and write-offs | Admin: Open batches, Clubs, Pickups | Club sections (not this pilot) |
| Discount codes page (create, switch off, notes) | `/admin/codes` | Settings section |
| Documents list (all receipts, invoices, credit notes) | `/admin/documents` | Payments section |
| Retention, **Keep it longer**, and erasing a customer on request | `/admin/retention`, `/admin/erase` | Privacy section |
| "Email me my links": a customer asks for fresh links to their orders | Customer's status page; the "links" email | Customer help (SCRUM-119) |
| HubSpot stages and resync | The CRM sync and `crm-resync` | HubSpot section |
| **Send review reminder now (test)** | Order page, staging only | Test tool; not in production |
| Test orders placed from `@example.com` | Intake rule | See below |
| Where the admin is reached and who may sign in | Tailscale | Signing-in section |
| What the status labels read in code vs in the admin | `STATUS_LABELS`, `ADMIN_LABELS` | Reference table, later |

**A trap when testing:** an order placed with an `@example.com` email address on staging is treated
as an automatic **smoke test**. It is hidden from the admin, sends no emails, is not copied to
HubSpot, and is deleted after 24 hours. To test a full order in the admin on staging, use a different
made-up address, such as one ending `.test`.
