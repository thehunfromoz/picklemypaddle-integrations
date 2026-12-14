# HubSpot: what is copied there

HubSpot is a **one-way copy** of orders and clubs, so you have a pipeline view. The admin is the
truth: **anything you edit in HubSpot is overwritten** the next time the record is copied.

## What goes across

| Thing | In HubSpot |
| --- | --- |
| Customer | A contact: name, email, phone, suburb, state, postcode |
| Order | A deal named by its reference, with the amount and paddle count; its stage follows the status |
| Club | A company, with its billing contact and club stage |
| Club batch | A deal |

**Never copied:** street addresses, photos, paddle details or private links. Test addresses (such as
those ending `.test`) are not copied, and show as "Not synced".

## When a copy fails

Copies retry by themselves. HubSpot being down never holds up an order.

1. Open the order or club. Its **Emails and HubSpot** box (orders) or HubSpot line (clubs) shows the
   state.
2. If it says **failed**, click **Retry**.

After a long outage, everything can be queued again with the `crm-resync` command on the server
([staging commands](something-wrong.md#commands-on-staging)).

## What this section leaves out

| Left out | Why |
| --- | --- |
| Setting up HubSpot's fields and stages (`hubspot-setup`) | A step when the software changes, not daily work |
| Reports and views inside HubSpot | HubSpot's own product |
