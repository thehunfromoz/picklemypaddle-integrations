# Signing in

The admin is **not on the public internet**. You reach it only through **Tailscale**, a private
network: there is no password to type, because Tailscale says who you are.

## On a new phone or computer

1. Install Tailscale and sign in with your own account.
2. Turn Tailscale on.
3. Open the admin's address from your bookmarks or your password manager. It is deliberately not
   written here: it needs your Tailscale login, but it isn't advertised.
4. On a phone, use **Share → Add to Home Screen**.

The bottom of the **☰ Menu** shows who you are signed in as.

## Let someone else in, or remove them

Two things must both be true: their device is on your Tailscale network, and their login is in the
admin's list.

1. Invite them in the Tailscale admin console, or remove their device or user there.
2. Change the list, `ADMIN_LOGINS`, on the server. On staging:
   `sudo ./staging/install.sh --set-admin-logins` (run on the server itself). On production, only
   you can do it, on the server: edit the `ADMIN_LOGINS` line in the service's settings file and
   restart the service. The steps are in run-sheet 4 (the infra repo, `runbooks/run-sheets.md`).

Removing someone from either place locks them out. Do both.

## If it won't open

| You see | Do this |
| --- | --- |
| Nothing loads | Check Tailscale is on. |
| "this Tailscale login may not use the admin" | You are signed in to Tailscale as someone else, or your login isn't in the list. |
| "no Tailscale identity" | You opened it from a shared or tagged device. |
| "reachable only through Tailscale" | You used another address, or Tailscale is off. Use the saved address. |
| "The admin is not set up yet" | The list is empty: set it, as above. |

## What this section leaves out

| Left out | Why |
| --- | --- |
| Setting up Tailscale on the server | The server runbooks |
| Signing in to Stripe, HubSpot and the mailbox | Their own logins, kept in your password manager |
