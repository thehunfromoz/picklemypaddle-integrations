# Troubleshooting: direct orders

What to do when an order doesn't follow the [usual path](direct-order.md). Each item says what you
see, what to do, and what the customer is told.

> **Pilot section.** From the code and from test orders run on staging. Where something was not run
> on staging, it says so. **[To confirm: …]** marks facts still to settle.

| If… | Go to |
| --- | --- |
| The photos are unclear | [Ask the customer something](#you-need-to-ask-the-customer-something) |
| You can't re-grit the paddle | [Rejecting an order](#rejecting-an-order) |
| The postage or the turnaround should differ | [Postage](#changing-the-postage), [turnaround](#changing-the-turnaround) |
| The customer hasn't paid | [Payment not made](#payment-not-made) |
| A payment shows "Check payment" | [A payment wasn't applied](#a-payment-wasnt-applied) |
| The customer wants to cancel | [Cancelling](#cancelling-an-order-withdrawn) |
| A refund is due | [Refunds](#refunds) |
| An email or HubSpot update isn't showing as sent | [Emails and HubSpot](#an-email-or-hubspot-update-didnt-go) |
| You're testing on staging and the order is missing | [Testing on staging](#testing-on-staging) |

---

## You need to ask the customer something

1. On a Submitted order, click **Move to Questions**. You can add an internal note.
2. **Write to the customer yourself**, from your own mailbox, using the email on the order page.
   **The system sends no email** for this move.

**Customer sees:** *We have a question: please check your email*. They are relying on you to have
written.

From Questions you can **Accept**, **Reject** or **Withdraw**. If nothing changes for **30 days** the
order **lapses** by itself. The customer's page then says *Closed: no reply received*, and they get
no email.

## Rejecting an order

1. On a Submitted or Questions order, click **Move to Rejected**.
2. Type the **Reason**. It is required, and **it is sent to the customer exactly as you type it**, so
   write it as you would write to them.
3. Click **Move to Rejected**. The button is red because this closes the order.

![The Move to Rejected form](images/05-reject-form.png)

**Customer gets:** "About your order PMP-…": "Unfortunately we can't re-grit it:", your reason in
quotes, then "You haven't been charged anything." and an invitation to reply.

**Customer sees:** only *Not accepted: see our email for why*. **Your reason isn't on their page**, so
the email matters.

A rejected order is closed and has no buttons. You can reject only while it is Submitted or
Questions. After you have accepted it, use [Withdrawn](#cancelling-an-order-withdrawn).

## Changing the postage

The Accept form works out return postage from the paddle count and the customer's postcode. To charge
something else:

1. Type the new amount in **Return postage (A$)**, in dollars (for example `15.00`).
2. Fill in **Reason**. It is required whenever the amount differs from the calculated one. It is kept
   in the history and **never shown to the customer**.
3. Click **Move to Accepted**.

If you leave the reason out, nothing changes and the page says so:

![The error when the postage is changed without a reason](images/06-postage-reason-error.png)

When it works, the order page shows *"Postage overridden (calculated A$11.70): your reason"*, and
History records the old and new amounts. The customer sees only the final postage and total.

If postage can't be calculated for an address, the box is empty and the reason is required. The
amount must be between A$0 and A$1,000.

## Changing the turnaround

**Turnaround** is set on the Accept form: a whole number of business days, 1 to 65, counted from the
day the paddle arrives. The default is 10.

- It goes in the acceptance email ("back in the post within N business days of arriving").
- It sets the "back in the post by" date when you mark the paddle as arrived.
- **It can't be changed once the order reaches In queue**, so set it right when you accept.
- If it isn't the default, History records "Turnaround set to N business days".

## Payment not made

If the customer doesn't pay after you accept:

| When | What happens |
| --- | --- |
| Day 14 after acceptance | The customer gets one email, "PMP-… is waiting for payment", with the date the order lapses and a **Pay now** button. |
| Day 30 | The order **lapses** by itself. The customer gets **no email**. Their page says *Closed: not paid within 30 days of acceptance*. Any open Stripe payment page for it is expired. |

Days are Sydney calendar days counted from acceptance. Until then, the order's row says "lapses in N
days unless paid". You don't need to do anything.

If the customer pays after the order has lapsed, see the next item.

## A payment wasn't applied

A Stripe payment is **not applied** if it arrives:

- **after the order lapsed or was withdrawn**,
- **for the wrong amount**, or
- **a second time** for an order that is already paid.

You see a **Check payment** or **Payment after lapse** flag on the order's row, a red note on the order
page, and you get an email "Payment to check". The order itself doesn't move and nothing is refunded.

For a payment after a lapse or withdrawal you can:

1. **Reinstate as paid:** type why (required) and click **Reinstate as paid**. The order moves to Paid and the
   late payment becomes its payment. Your note is kept in History, never shown to the customer.
2. **Refund it** in the Stripe dashboard (see [Refunds](#refunds)).

For a wrong amount or a second payment, check it in Stripe and refund there if needed.

## Cancelling an order (Withdrawn)

Use **Move to Withdrawn** to close an order at the customer's request, or for any reason other than
"we can't re-grit it". It is open from Submitted, Questions, Accepted and Paid, and it closes the order.

- **The system sends no email.** Tell the customer yourself.
- **If they have already paid**, refund them in Stripe too. Withdrawing doesn't refund.
- **If they pay later**, the payment is flagged ([see above](#a-payment-wasnt-applied)).

There is no Withdraw button once the paddle has arrived (In queue and later). **[To confirm: Attila]**
what to do then. Today the only route is a refund in Stripe.

## Refunds

**A direct order has no refund button in the admin.** Make the refund in the **Stripe dashboard**; the
order page's **Payment** section has an **Open in Stripe** link.

The admin then picks it up by itself (on staging within about 2 minutes; **[To confirm: how fast on
production]**), and:

1. The order page shows the refunded amount, with a note "Refund recorded from Stripe".
2. A numbered **credit note** (`PMP-CN-…`) is issued against the receipt.
3. **The customer gets** "Refund for PMP-…" with the credit note, and the line "Refunds usually take
   5 to 10 business days to show on your statement".
4. If the refund is **full**, the order moves to **Refunded** and the customer's page says *Refunded:
   see our email for details*. This works from Paid, In queue, Re-gritted, Posted back, Completed and
   Withdrawn. A **partial** refund gets a credit note and an email, but the status stays.

*Not run on staging for this pilot, because it needs the Stripe dashboard. This part is from the code
(`src/payments/payments.ts`). **[To confirm: Attila]** a staging refund, to check the email and credit
note.*

## An email or HubSpot update didn't go

The **Emails and HubSpot** box on each order page lists every email and HubSpot update, with a state:

![The Emails and HubSpot box](images/07-emails-and-hubspot.png)

| State | Meaning |
| --- | --- |
| **pending**, **sending** | Queued. It goes within about a minute. |
| **sent** | Delivered to the email provider. |
| **suppressed** | Deliberately not sent. **On staging this is normal**: only a short list of addresses receives mail there, and a test customer shows `not_allow_listed`. |
| **failed** | It didn't go. A **Retry** button appears beside it. |

Click **Retry** on a failed item to queue it again.

**HubSpot on staging:** every HubSpot update on the pilot's test orders showed *failed · http:400*, as
in the picture. **[To confirm: Attila]** why. It may be the made-up `.test` addresses, or a HubSpot
setting.

## Testing on staging

- **Orders from `@example.com` are hidden.** On staging, an order placed with an `@example.com`
  address is treated as an automatic **smoke test**: hidden from the admin, no emails, not copied to
  HubSpot, and deleted after 24 hours. To test a full order in the admin, use another made-up address,
  such as one ending `.test`.
- **No waiting 30 days.** To see the payment reminder and the lapse, move a *test* order's dates back
  and run the job: `ssh pmp-staging cli backdate-order PMP-XXXXX 15d`, then
  `ssh pmp-staging cli unpaid-run` queues the day-14 reminder. Move it back another 16 days and run
  `unpaid-run` again to lapse it. **[To confirm: Attila]** whether the handbook should name these
  commands, and what the production equivalent is (these work only on test orders).
- **Pay with Stripe's test card** `4242 4242 4242 4242`, any future date, any CVC. The staging order
  page says so.
