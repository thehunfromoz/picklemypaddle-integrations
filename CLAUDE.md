# picklemypaddle-integrations

TypeScript / Node 22 service (Hono, zod, Postgres): orders, admin, emails, HubSpot mirror, Stripe,
documents. How we work, and the rules for every repo: `../picklemypaddle-infra/docs/working-with-claude.md`.
Which tests guard what: `../picklemypaddle-infra/docs/qa-gates.md`. Decisions per feature are in
this repo's `README.md`.

## Checks (the same as CI)

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test && pnpm build && pnpm test:e2e
bash ci/container-test.sh     # the image under QEMU -cpu Penryn with a real Postgres 18 (Docker)
```

`pnpm test` runs on PGlite. Stripe and HubSpot are faked at the HTTP boundary
(`tests/helpers/fake-stripe.ts`, `tests/helpers/fake-hubspot.ts`); tests never call the real APIs.

## Rules for this repo

- **Status changes go through `src/orders/transitions.ts`**, which also queues the email and the CRM sync.
- `src/orders/rules.ts` is copied byte-for-byte into the site; change both, this one first.
- **Images run on amd64 (production) and arm64 (staging, home-vps1):** check any new native dependency
  or base image on both, and on the old Penryn CPU until SCRUM-110 retires that container test.
- A new required setting also goes in infra CI's "Real site image runs behind the gateway" job and
  in `docs/as-built.md`'s secrets table.
- Dummy secrets in tests are assembled at runtime, so push protection doesn't reject them.
- On staging, try the jobs with `ssh pmp-staging cli <name> …` (backdate-order, unpaid-run,
  retention-run, crm-resync, hubspot-setup) and look with `ssh pmp-staging sql "select …"`.
- **A sent agreement version is frozen** (`src/clubs/agreements/`, hash pinned in a test). Add a
  new version file; never edit an old one.
- **Turnaround:** `TURNAROUND_BUSINESS_DAYS` in `src/orders/dates.ts` is the one default; the site's
  copy is compared by a test. Per-order value is `orders.turnaround_days`, fixed once queued.
- Staging emails all carry a "TEST INVOICE…" banner, club emails included: expected, not a bug.
- **Documentation (SCRUM-121):** guides are Markdown in `docs/<guide>/` (an `index.md` makes the guide), rendered
  by `pnpm build` into `dist/guides` and shown in the admin at `/admin/docs`. A broken link, image or `#heading`
  fails the build. A guide is **admin-only unless its index.md has `<!-- audience: customer -->`**. The customer
  guide is also copied into the site repo (its parity test compares with this repo's `main`): change it here first.
