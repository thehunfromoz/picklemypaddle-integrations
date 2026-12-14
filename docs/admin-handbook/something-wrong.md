# When something looks wrong

| If… | Go to |
| --- | --- |
| An order doesn't follow the usual path | [Direct orders](troubleshooting.md) |
| Something with a club | [Clubs](clubs-troubleshooting.md) |
| An email didn't go | [Emails](#an-email-didnt-go) |
| A payment shows "Check payment" | [Payments](troubleshooting.md#a-payment-wasnt-applied) |
| A HubSpot copy failed | [HubSpot](hubspot.md#when-a-copy-fails) |
| The admin won't open | [Signing in](signing-in.md#if-it-wont-open) |

## An email didn't go

Each order and batch page lists its emails with a state.

| State | Meaning |
| --- | --- |
| **Queued**, **pending**, **sending** | It goes within a minute or so, and retries for several hours if the email service is down. |
| **failed** | It gave up. Click **Retry**. |
| **suppressed**, **Not sent** | Deliberate. Normal on staging, which mails only a short list of addresses. |

If an email failed, tell the person yourself if it matters today.

## The site or the admin is down

[To confirm: the production steps, with the run-sheets (SCRUM-44, not yet written).]

## Commands on staging

These work on the **staging** copy only, over `ssh pmp-staging`:

| Command | What it does |
| --- | --- |
| `ssh pmp-staging status` | What is running |
| `ssh pmp-staging cli crm-resync` | Queue every order and club for HubSpot again |
| `ssh pmp-staging cli unpaid-run` | Run the payment reminders and lapses now |
| `ssh pmp-staging cli retention-run --dry-run` | List what is due for deletion |
| `ssh pmp-staging cli backdate-order PMP-XXXXX 15d` | Age a **test** order, to see the rules work |

Production has no such shortcut yet. [To confirm: the production equivalents.]

## What this page leaves out

| Left out | Why |
| --- | --- |
| Restoring from backup, redeploying | The run-sheets (SCRUM-44) |
| Reading the service's logs | For whoever maintains the software |
