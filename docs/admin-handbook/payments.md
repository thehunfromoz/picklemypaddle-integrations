# Payments, receipts and invoices

Card payments go through Stripe. Clubs can also pay by PayID or cash. Every receipt, invoice and
note has a number and is kept exactly as it was issued: **☰ Menu → Documents** lists them all, with
a search, type boxes and a date range.

## Direct orders

The customer pays by card from their order page. You never mark an order paid. A numbered
**receipt** (`PMP-INV-…`, the same run of numbers as club invoices) is issued and emailed.

**To refund:** use the **Stripe dashboard** (the order page's **Payment** section has **Open in
Stripe**). The admin picks it up by itself, issues a **credit note** (`PMP-CN-…`) and emails the
customer. A full refund moves the order to **Refunded**. More in
[troubleshooting](troubleshooting.md#refunds).

## Club money

**The rule:** the invoice says what the club owes. **Payments and refunds only record money moving.
Only a write-off changes what the club owes.**

```
owing = invoice − write-offs − payments + refunds
```

### Record a payment

Card payments record themselves. For PayID or cash, use **Record a PayID or cash payment** on the
batch page ([step 8](clubs.md#8-get-paid)).

### Refund a club

- **Card:** make it in the Stripe dashboard. It appears on the batch by itself.
- **PayID or cash:** pay it, then **Record PayID or cash paid back to the club** and **Record
  refund**. You can't record more than was received.

**A refund on its own makes the club owe the money again.** A Paid batch goes back to Invoiced.

### Write off part of an invoice

1. On the batch page choose **Write off part of the invoice**.
2. Type an amount against each line you are reducing (before GST, once registered).
3. Type the **Reason**. It is for you only: the club never sees it.
4. Click **Write off and issue the note**.

![An invoiced batch with its payments and write-off form](images/11-batch-money.png)

*An invoiced batch: Payments and Write-offs.*

The club is emailed an **adjustment note** (a "credit note" before GST registration). Earlier notes
and the total credited are listed on each later one. Notes can't be edited or deleted.

### Giving money back as a goodwill gesture

1. **Write off first**, with your reason.
2. **Then refund** the overpayment (card in Stripe, or PayID or cash recorded by hand).

The balance ends at zero. If you refunded first, the batch page asks which you meant: **Write off
the refunded** amount, or **The club owes this again**.

### Less common cases

| What happened | What to do |
| --- | --- |
| The club paid twice | Refund the duplicate. A card payment that would overpay is flagged and not applied. |
| Refunded by mistake | Ask the club to pay again, and record it. |
| Money owing again after the paddles went back | The batch shows "Returned: A$… owing" and stays on the open list until paid or written off. |
| The whole invoice written off, nothing paid | It reads **Settled**. |
| Paid in full, then a reduction agreed | Write off, then refund the overpayment. |

The history is on the batch page (**Payments**, **Write-offs**) and, per club, under **Disputed
invoices** and the **Club Change Log**.

## The GST switch-over date

We are not registered for GST until a date is set (the setting `GST_REGISTERED_FROM`, which needs a
change on the server).

| | Before the date | From the date |
| --- | --- | --- |
| Direct order, A$60 a paddle | No GST; "Invoice" | A$60 **includes** GST |
| Club invoice, A$54 a paddle | No GST | GST is **added** on top, on its own line; "Tax invoice" |

The **issue date** decides, so nothing already issued changes.
[To confirm with the accountant: the issue-date rule, before registering.]

## What this section leaves out

| Left out | Why |
| --- | --- |
| Stripe's own dashboard screens (refunds, payouts, disputes) | Stripe's product; [To confirm: how you want a disputed card charge handled] |
| Issuing a document by hand | Not possible: documents come from payments, invoices and write-offs |
| The wording of adjustment notes | [To confirm with the accountant, before the first real one] |
