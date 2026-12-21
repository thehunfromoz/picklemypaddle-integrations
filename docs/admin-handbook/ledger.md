# The ledger and the accountant's files

**☰ Menu → Ledger** is one list of money in and out, for each financial year (1 July to 30 June).
Money is counted the day it moves.

**Filled in for you:** card payments and Stripe's fee on each, refunds, and club payments you record.
**Typed by you:** expenses.

![The ledger with a direct payment, its fee and an expense](images/13-ledger.png)

*Totals first, then every entry.*

## Add an expense

1. Open **☰ Menu → Ledger**, then **Add an expense**.
2. Enter the **Date paid**, **Supplier**, **Category**, **Amount paid** and **How it was paid**.
3. **GST paid** is 0 until we are registered; after that, as on the supplier's tax invoice.
4. Tick **Tax invoice or receipt kept** and say where it is.
5. Click **Add expense**.

![The Add an expense form](images/12-add-expense.png)

*Add an expense.*

Don't type a customer's name or details anywhere here: the ledger is kept even after a customer is
erased.

## Fix a mistake

Entries are never edited or deleted.

1. Click the entry's number.
2. Choose **Reverse this entry** and type the reason.
3. Confirm with the **Reverse entry** button.

The reversal is dated today, so a year you have already sent doesn't change. Then add the correct
entry.

## Check against Stripe

1. Choose the **Financial year**, then click **Show**.
2. At the bottom of the page click **Check against Stripe**.

You want "All … accounted for". Otherwise it lists what Stripe has that the ledger doesn't. A charge
of Stripe's own is cleared by adding it as an expense with its **Stripe id** (`txn_…`). Run the check
again before acting on a payment made in the last few minutes.

The same check lists **transfers to the bank** (payouts). They are your own money moving, not income.

A yellow line saying some card payments have **no Stripe fee yet** clears by itself.

## Send the accountant the year

1. Choose the **Financial year**, then **Show**.
2. Download **ledger-FY….csv** (every entry) and **summary-FY….csv** (totals by type and category).
3. After **Check against Stripe**, download **payouts-FY….csv** if they ask for bank transfers.

Keep the tax invoices and receipts themselves: the files only say where they are.

Your accountant confirmed this treatment of card sales, Stripe fees and categories (reported 20 Dec
2026). If it changes once you are live, update this page and the ledger together.

## What this section leaves out

| Left out | Why |
| --- | --- |
| Lodging a BAS or tax return | Your accountant's work |
| Changing the expense categories | A server setting, `LEDGER_EXPENSE_CATEGORIES` |
| Matching bank statements | Not built |
