# A direct order, start to finish

A **direct order** is one from an individual who posts their paddle(s) in, as opposed to a club
batch. This section follows the usual path from the moment an order arrives to the moment it
completes. When it goes differently, see [Troubleshooting](troubleshooting.md).

> Written from the code (`src/orders/transitions.ts`, the admin routes and the
> email templates) and checked by running real test orders on staging. Unknown facts are marked
> **[To confirm: …]**.

**What the customer sees and gets** at each step is in the
[customer guide](../customer-guide/your-order.md), which has its own step numbers. Each step here
has a short **Customer view** that names the matching step there, with its email and picture.

## The main path

```
Submitted ──► Accepted ──► Paid ──► In queue ──► Re-gritted ──► Posted back ──► Completed
```

You move an order along with the **Next step** buttons on its order page. Two moves are never
yours to make: **Paid** (Stripe sets it when the customer pays) and **Refunded** (Stripe sets it when a
refund is made). The system makes two moves for you: **Completed** (10 days after posting back) and
**Lapsed**.

---

## 1. A new order arrives

The customer sends the order form: their details, the brand and model of each paddle, and a front
and a back photo of each.

**You get an email:** "New order PMP-… (1 paddle)", with an **Open it in admin** button. It has only
the reference and the number of paddles: no names and no photos.

**Customer view:** a confirmation, a "We've got your order" email, and the page *Received: we're
checking your photos*. We promise to reply **within 1 business day**. See customer guide, step 1.

## 2. Find the order

1. Open the admin and choose **Orders** from the **☰ Menu**. You land on **Waiting on you**.
2. New orders are at the top.
3. Click the order's reference.

![The Orders list, filtered to one new order](images/01-orders-waiting.png)

*The Search box holds the order's reference here, so one row shows. You will normally see every order waiting on you.*

**Waiting on you** lists orders in Submitted, Questions, Paid, In queue and Re-gritted, plus any
order with a payment to check. A row can carry these flags:

| Flag | Meaning |
| --- | --- |
| **Reply overdue** | You are past the 1-business-day reply promise. |
| **Due soon** | The order is due back in the post within 2 business days. |
| **Past promise** | The "back in the post by" date has passed. |
| **Check payment**, **Payment after lapse** | A Stripe payment wasn't applied. See [Payment problems](troubleshooting.md#a-payment-wasnt-applied). |

## 3. Check the order

On the order page, from the top:

1. **Next step** lists the moves open to you from the order's current status.
2. **Customer** shows name, email, phone, return address and the price.
3. **Paddles** shows each paddle's front and back photo. Click a photo to open it full size.
4. **Notes** is for you only. Use **Add a note** to leave yourself a message.
5. **History** records every move: when, and who made it (customer, you, Stripe or automatic).
6. **Emails and HubSpot** lists every email and HubSpot update for the order and whether it went.

![An order page in Submitted](images/02-order-submitted.png)

*The photos are drawn stand-ins. Real photos appear in the same place.*

Look at the photos, then choose. From **Submitted** you can:

| Move | Use it when |
| --- | --- |
| **Move to Accepted** | You can re-grit the paddle. This is the main path, so it's step 4. |
| **Move to Questions** | The photos are unclear and you need to ask the customer something. [How](troubleshooting.md#you-need-to-ask-the-customer-something) |
| **Move to Rejected** | You can't re-grit it. [How](troubleshooting.md#rejecting-an-order) |
| **Move to Withdrawn** | The order should simply be closed. [How](troubleshooting.md#cancelling-an-order-withdrawn) |

## 4. Accept the order

1. Click **Move to Accepted**. The form opens.
2. Read the figures: re-grit (A$60 a paddle), any discount code, the **calculated return postage**, and the total.
3. Leave **Return postage** as calculated unless you have a reason to change it ([how](troubleshooting.md#changing-the-postage)).
4. Check **Turnaround**: the number of business days, from the day the paddle arrives, that you promise to have it back in the post. It starts at 10 and can be 1 to 65 ([how](troubleshooting.md#changing-the-turnaround)).
5. Add an **Internal note** if you like. The customer never sees it.
6. Click **Move to Accepted**.

![The Move to Accepted form](images/03-accept-form.png)

The price is **fixed at this moment**. Later changes to prices or postage don't alter it. If the
customer used a discount code, it shows as a line off the re-grit price. Codes never reduce postage,
so the total is never A$0.

**Customer view:** the acceptance email (with the price, a **Pay now** button and the turnaround) and the
page *Accepted: ready to pay*. See customer guide, step 3.

> **Gap found: [To confirm: postal address and packing tips].** The acceptance email still has this
> placeholder where the customer expects the address to post their paddle to. The "payment received"
> email has the same one. Real wording is needed before the first live order.

## 5. Wait for the customer to pay

**You do:** nothing. The order page says *"Waiting for the customer to pay: Stripe sets Paid when they
do."* You can't mark an order paid yourself.

When the customer pays by card, Stripe tells us and the order moves to **Paid** by itself, within a
few seconds or a couple of minutes. Then:

- **You see:** status **Paid**; History shows "Paid … by Stripe"; a **Payment** section with the amount, the Stripe fee once known and an **Open in Stripe** link; a **Receipts and credit notes** section with the receipt.
- **Customer view:** a "Payment received" email with the receipt, and the page *Paid: waiting for your paddle to arrive*. See customer guide, step 4.

If they don't pay, see [Payment not made](troubleshooting.md#payment-not-made).

## 6. The paddle arrives

1. Open the order and click **Move to In queue**.
2. Check **Day the paddles arrived**. It starts as today. Change it if it arrived earlier. It can't be a future date.
3. Click **Move to In queue**.

**What this fixes:** the **back in the post by** date is the arrival day plus the turnaround you set,
counted in business days. From now the admin flags the order **Due soon** in the last 2 business
days, and **Past promise** after it.

**Customer view:** a "Your paddle arrived" email with that date, and the page *Arrived: in the re-grit queue*
with how many paddles are ahead. See customer guide, step 6.

## 7. Re-grit the paddle

When the work is done, click **Move to Re-gritted**.

**Customer view:** no email. The page changes to *Re-gritted: getting ready to post back*.

## 8. Post it back

1. Post the paddle and note the tracking number.
2. Click **Move to Posted back**.
3. Type the **Tracking number**. It is required: letters, digits, spaces and dashes only, up to 64 characters.
4. Click **Move to Posted back**.

![The Move to Posted back form](images/04-posted-back-form.png)

**Customer view:** a "Your paddle is on the way back" email with the tracking number and a review link,
and the page *Posted back to you* with a review form. See customer guide, step 7.

## 9. The order completes

**You do:** nothing. **Ten days after you post it back**, the system moves the order to
**Completed** (History says "Automatic: 10 days after posting back"). To close it sooner, click
**Move to Completed**. No email goes to the customer.

If the customer hasn't left a review, they get one reminder email 10 days after posting back. If they
do review, you get an email: it shows the review if they allowed quoting, and otherwise tells you to read
it in the admin. The review is also on the order page under **Review**. To use one on the website, add
it to the site's testimonials file by pull request.

---

## The other statuses

You will see these less often. What each means, and what the customer is told:

| Status | What it means | Who sets it | Customer gets an email? | Customer's page says |
| --- | --- | --- | --- | --- |
| **Questions** | You asked the customer something. | You | **No** | We have a question: please check your email |
| **Rejected** | You can't re-grit it. Closed. | You | Yes, with your reason | Not accepted: see our email for why |
| **Withdrawn** | Closed without re-gritting (for example a cancellation). | You | **No** | Withdrawn |
| **Lapsed** | Closed automatically: 30 days in Questions with no change, or 30 days Accepted without payment. | Automatic | **No** | Closed: no reply received, or Closed: not paid within 30 days of acceptance |
| **Refunded** | A full refund was made in Stripe. Closed. | Stripe | Yes, with a credit note | Refunded: see our email for details |

"No email" means the system sends nothing. For **Questions** and **Withdrawn** that means *you*
need to write to the customer yourself.

See [Troubleshooting](troubleshooting.md) for what to do in each case.

---

## What this section leaves out

So that nothing in the order code is silently missing:

| Left out | Where it is | Why |
| --- | --- | --- |
| Club batches, pickups, agreements, club refunds and write-offs | Admin: Open batches, Clubs, Pickups | [Clubs](clubs.md) and [payments](payments.md) |
| Discount codes page (create, switch off, notes) | `/admin/codes` | [Settings](settings.md) |
| Documents list (all receipts, invoices, credit notes) | `/admin/documents` | [Payments](payments.md) |
| Retention, **Keep it longer**, and erasing a customer on request | `/admin/retention`, `/admin/erase`, the order page's Retention box | [Privacy](privacy.md) |
| "Email me my links" (customer asks for fresh links) | The customer's page; the "links" email | [Customer guide](../customer-guide/your-order.md) mentions it |
| HubSpot stages and resync | The CRM sync, `crm-resync` | [HubSpot](hubspot.md) |
| **Send review reminder now (test)** | Order page, staging only | Test tool; not in production |
| Who may sign in to the admin | Tailscale | [Signing in](signing-in.md) |
