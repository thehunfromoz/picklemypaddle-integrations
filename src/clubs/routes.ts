/**
 * The clubs' public API (SCRUM-85):
 *
 *   POST /api/clubs/invoice { token, number } → a club invoice (with what's owing), for its printable page, or 404
 *   POST /api/clubs/pay     { token, number } → { url } of a fresh Stripe Checkout page for what's owing
 *   POST /api/clubs/agreement { token }       → the club agreement as it was sent, for its printable page, or 404 (SCRUM-94)
 *   POST /api/clubs/paid    { sessionId }      → { paid, number } once back from Checkout
 *   POST /api/clubs/page    { token }          → the club's private page (SCRUM-95): its batches and invoices,
 *                                                { active: false } for a club no longer Active, or 404
 *   POST /api/clubs/guide   { token }          → { active: true, pages: [{ slug, title, html }] }: the club guide for its
 *                                                private page (SCRUM-136), { active: false } for a club no longer
 *                                                Active, or 404. Only the two club guide pages, never other docs.
 *   POST /api/clubs/link    { email }          → 202, always the same answer: "Email me my club link" (SCRUM-95)
 *   POST /api/clubs/pickup  { token, paddles, days, windows, note } → 201 { reference } and Attila's alert,
 *                                                400 { errors }, 409 { error, message } when the club can't ask now,
 *                                                or 404 (SCRUM-96)
 *   POST /api/clubs/posted  { token, paddles, postedOn, tracking, note } → 201 { reference } of an Expected
 *                                                batch and Attila's alert, 400 { errors }, 409, or 404 (SCRUM-96)
 *   GET  /api/clubs/lead/form                  → { open, formToken } when the "Talk to us" form loads (SCRUM-93)
 *   POST /api/clubs/lead    { …form fields }   → 201 { ok: true } and a lead in admin, or 400 { errors }
 *
 * The token is the private link from the invoice email; a wrong token and a wrong number get the
 * same answer. Guessing is hopeless (256-bit tokens), but each address is still limited per hour,
 * like every other public route.
 */
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Db } from '../db/db.js';
import { clubDocumentForToken } from '../documents/documents.js';
import { applySession, PaymentError, type PaymentDeps } from '../payments/payments.js';
import { StripeError } from '../payments/stripe.js';
import { invoiceBalance, invoiceForToken, paymentsOfInvoice, refundsOfInvoice, startClubPayment, METHOD_LABELS } from './payments.js';
import { checkFormToken, checkLimit, clientIp, hashKey, issueFormToken, recordEvent, type AbuseKeys, type Limit, type TrustedProxies } from '../orders/abuse.js';
import { agreementForToken } from './agreements.js';
import { createLead, MAX_LEAD_MESSAGE, validateLead, type LeadForm } from './leads.js';
import { clubForLinkToken, clubPageForToken, recordLinkRequest, requestClubLink, trackClubLinkRequest } from './link.js';
import { pickupsSection, requestPickup, validatePickup } from './pickups.js';
import { announcePostedBox, postingSection, validatePosted } from './posted.js';
import { ClubError } from './clubs.js';
import { clubGuidePages } from './guide.js';
import type { DocsSource } from '../docs/source.js';
import { sydneyDate } from '../orders/dates.js';
import { log, logError } from '../log.js';

export interface ClubRouteDeps {
  db: Db;
  keys: AbuseKeys;
  trusted: TrustedProxies;
  /** Invoice lookups allowed per address per hour. */
  lookupsPerIpHour?: number;
  /** SCRUM-85: Stripe, when configured: card payments on club invoices. */
  payments?: PaymentDeps | null;
  /** The site's origins, for Checkout's return addresses. */
  siteOrigins?: readonly string[];
  /**
   * SCRUM-93: the "Talk to us" form. The same abuse protections as the order form (honeypot,
   * minimum fill time, per-address and per-email limits). Without it the routes aren't mounted.
   */
  lead?: { isProduction: boolean; emailAllowList: readonly string[]; perIpHour: number; perEmailDay: number; minFillSeconds: number };
  /** SCRUM-95: "Email me my club link" limits, as the order page's "Email me my links". */
  linkRequests?: { perIpHour: number; perEmailDay: number };
  /** SCRUM-136: the rendered documentation, for the club guide on the club page. Null or unset: the guide isn't offered. */
  docs?: DocsSource | null;
  /** Whether this is production (a test page banner otherwise). Defaults to production: the safe side. */
  isProduction?: boolean;
  now?: () => Date;
  peer?: (c: Context) => string;
}

export const CLUB_INVOICE_LOOKUPS_PER_IP_HOUR = 120;
const HOUR = 60 * 60 * 1000;
const nodePeer = (c: Context): string =>
  (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ?? '';

const INVALID_LINK = { error: 'invalid_link', message: 'This invoice link isn’t valid. Use the link in the latest invoice email, or reply to it and we’ll send a new one.' };
const INVALID_CLUB_LINK = { ...INVALID_LINK, message: 'This club link isn’t valid. It may have been replaced: use the link in the latest email, or ask for it again below.' };
const NOT_SET_UP = { error: 'payments_unavailable', message: 'Card payment isn’t available yet. Please pay by PayID or cash, or email attila@picklemypaddle.com.' };
const RATE_MESSAGE = 'We’ve received a lot of requests from you recently. Please try again later, or email attila@picklemypaddle.com.';

export function clubRoutes(deps: ClubRouteDeps) {
  const now = deps.now ?? (() => new Date());
  const peer = deps.peer ?? nodePeer;
  const limit: Limit = { bucket: 'club-invoice-ip', max: deps.lookupsPerIpHour ?? CLUB_INVOICE_LOOKUPS_PER_IP_HOUR, windowMs: HOUR };
  const app = new Hono();
  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  /** Counts the request against the address's hourly limit; a Response when it's over. */
  const limited = async (c: Context, at: Date) => {
    const ipKey = hashKey(deps.keys.pepper, await clientIp(peer(c), c.req.header('x-forwarded-for'), deps.trusted));
    const r = await checkLimit(deps.db, limit, ipKey, at);
    if (!r.ok) {
      log('rate_limited', { bucket: limit.bucket, key: ipKey.slice(0, 12) });
      c.header('Retry-After', String(r.retryAfterSeconds));
      return c.json({ error: 'rate_limited', message: RATE_MESSAGE, retryAfter: r.retryAfterSeconds }, 429);
    }
    await recordEvent(deps.db, limit.bucket, ipKey, at);
    return null;
  };
  const small = bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });
  // A pickup request's note is up to 1000 characters, each up to 4 bytes, with the rest of the form.
  const pickupBody = bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) });

  if (deps.lead) mountLeadRoutes(app, deps, deps.lead, now, peer);

  app.post('/invoice', small, async (c) => {
    const at = now();
    const over = await limited(c, at);
    if (over) return over;
    const body = (await c.req.json().catch(() => null)) as { token?: unknown; number?: unknown } | null;
    const doc = await clubDocumentForToken(deps.db, body?.token, body?.number, at);
    if (!doc) return c.json(INVALID_LINK, 404);
    const inv = await invoiceForToken(deps.db, body?.token, body?.number, at);
    if (!inv) return c.json(doc); // a credit note: nothing to pay
    const balance = await invoiceBalance(deps.db, inv.id);
    const payments = (await paymentsOfInvoice(deps.db, inv.id)).map((p) => ({ method: METHOD_LABELS[p.method], amountCents: p.amountCents, paidOn: p.paidOn }));
    // SCRUM-101: money paid back, so the club sees why a paid invoice is owing again.
    const refunds = (await refundsOfInvoice(deps.db, inv.id)).map((r) => ({ method: METHOD_LABELS[r.method], amountCents: r.amountCents, refundedOn: r.refundedOn }));
    // SCRUM-116: adjustment notes against it, by number and amount only (Attila's reasons are never sent).
    const { rows: notes } = await deps.db.query<{ number: string; issued_on: string; total_cents: number }>(
      `SELECT number, issued_on::text AS issued_on, total_cents FROM documents WHERE refers_to = $1 AND kind = 'credit_note' ORDER BY id`,
      [inv.id],
    );
    const adjustments = notes.map((n) => ({ number: n.number, issuedOn: n.issued_on, totalCents: Number(n.total_cents) }));
    return c.json({ ...doc, balanceCents: balance.balanceCents, payments, refunds, adjustments, canPayByCard: !!deps.payments && balance.balanceCents > 0 });
  });

  // SCRUM-94: the printable page of the agreement a club was emailed. A wrong, revoked or old link gets the same answer.
  app.post('/agreement', small, async (c) => {
    const at = now();
    const over = await limited(c, at);
    if (over) return over;
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const view = await agreementForToken(deps.db, body?.token, at, { isProduction: deps.isProduction ?? true });
    return view ? c.json(view) : c.json({ ...INVALID_LINK, message: 'This agreement link isn’t valid. Use the link in the latest agreement email, or reply to it and we’ll send a new one.' }, 404);
  });

  // SCRUM-95: the club's private page. A wrong or replaced link gets the invoice page's answer; a club
  // that is no longer Active gets { active: false } and the page says the link is no longer active.
  app.post('/page', small, async (c) => {
    const at = now();
    const over = await limited(c, at);
    if (over) return over;
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const view = await clubPageForToken(deps.db, body?.token, { isProduction: deps.isProduction ?? true, canPayByCard: !!deps.payments });
    if (!view) return c.json(INVALID_CLUB_LINK, 404);
    if (!view.active) return c.json(view);
    // SCRUM-96: the pickups part (the token is checked again: still the same club).
    const club = await clubForLinkToken(deps.db, body?.token);
    return c.json({ ...view, pickups: club ? await pickupsSection(deps.db, club.id, at) : null, posting: club ? await postingSection(deps.db, club.id, at) : null });
  });

  // SCRUM-136: the club guide, for a club with a valid, active link. A wrong or replaced link gets the page's answer.
  app.post('/guide', small, async (c) => {
    const at = now();
    const over = await limited(c, at);
    if (over) return over;
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const club = await clubForLinkToken(deps.db, body?.token);
    if (!club) return c.json(INVALID_CLUB_LINK, 404);
    if (club.status !== 'active') return c.json({ active: false });
    const pages = clubGuidePages(deps.docs);
    if (!pages) return c.json({ error: 'no_guide' }, 404);
    return c.json({ active: true, pages });
  });

  // SCRUM-96: the club asks for a pickup. Only an Active club with an accepted agreement, set to local
  // pickup, with fewer than 3 open requests; the rest are told why (the same words the page shows).
  app.post('/pickup', pickupBody, async (c) => {
    const at = now();
    const over = await limited(c, at);
    if (over) return over;
    const body = (await c.req.json().catch(() => null)) as { token?: unknown; paddles?: unknown; days?: unknown; windows?: unknown; note?: unknown } | null;
    const club = await clubForLinkToken(deps.db, body?.token);
    if (!club) return c.json(INVALID_CLUB_LINK, 404);
    if (club.status !== 'active') return c.json({ error: 'club_inactive', message: 'This club link is no longer active.' }, 409);
    const checked = validatePickup({ paddles: body?.paddles, days: body?.days, windows: body?.windows, note: body?.note }, sydneyDate(at));
    if (!checked.ok) return c.json({ errors: checked.errors }, 400);
    try {
      const { reference } = await requestPickup(deps.db, club.id, checked.value, at);
      log('club_pickup_requested', { reference });
      return c.json({ reference }, 201);
    } catch (err) {
      if (err instanceof ClubError) return c.json({ error: err.code, message: err.message }, 409);
      throw err;
    }
  });

  // SCRUM-95: "Email me my club link". Whether the address belongs to a club must never show.
  const linkIp: Limit = { bucket: 'club-link-ip', max: deps.linkRequests?.perIpHour ?? 5, windowMs: HOUR };
  const linkEmail: Limit = { bucket: 'club-link-email', max: deps.linkRequests?.perEmailDay ?? 3, windowMs: 24 * HOUR };
  app.post('/link', small, async (c) => {
    const at = now();
    const body = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      await recordLinkRequest(deps.db, { outcome: 'invalid', at, email }); // SCRUM-114: as typed, cut to 254
      return c.json({ errors: { email: 'Enter a valid email address.' } }, 400);
    }
    const ipKey = hashKey(deps.keys.pepper, await clientIp(peer(c), c.req.header('x-forwarded-for'), deps.trusted));
    const emailKey = hashKey(deps.keys.pepper, email.toLowerCase().replace(/\+.*@/, '@'));
    for (const [lim, key] of [[linkIp, ipKey], [linkEmail, emailKey]] as const) {
      const r = await checkLimit(deps.db, lim, key, at);
      if (!r.ok) {
        log('rate_limited', { bucket: lim.bucket, key: key.slice(0, 12) });
        await recordLinkRequest(deps.db, { outcome: 'limited', at, email });
        c.header('Retry-After', String(r.retryAfterSeconds));
        return c.json({ error: 'rate_limited', message: RATE_MESSAGE, retryAfter: r.retryAfterSeconds }, 429);
      }
    }
    await recordEvent(deps.db, linkIp.bucket, ipKey, at);
    await recordEvent(deps.db, linkEmail.bucket, emailKey, at);
    // Answered before the lookup, so a club's address and anyone else's take the same time.
    trackClubLinkRequest(
      requestClubLink(deps.db, email, at)
        .then((outcome) => log('club_link_requested', { clubs: outcome.clubs }))
        .catch((err) => logError('club_link_request_failed', err)),
    );
    return c.json({ message: 'If that address belongs to one of our clubs, we’ve emailed the club’s link to its contacts.' }, 202);
  });

  // SCRUM-96: "I've posted a box": an Expected batch until Attila confirms it arrived. Any Active club
  // with an accepted agreement (a pickup club too, agreement 5.1); at most 3 boxes on their way.
  app.post('/posted', pickupBody, async (c) => {
    const at = now();
    const over = await limited(c, at);
    if (over) return over;
    const body = (await c.req.json().catch(() => null)) as { token?: unknown; paddles?: unknown; postedOn?: unknown; tracking?: unknown; note?: unknown } | null;
    const club = await clubForLinkToken(deps.db, body?.token);
    if (!club) return c.json(INVALID_CLUB_LINK, 404);
    if (club.status !== 'active') return c.json({ error: 'club_inactive', message: 'This club link is no longer active.' }, 409);
    const checked = validatePosted({ paddles: body?.paddles, postedOn: body?.postedOn, tracking: body?.tracking, note: body?.note }, sydneyDate(at));
    if (!checked.ok) return c.json({ errors: checked.errors }, 400);
    try {
      const { reference } = await announcePostedBox(deps.db, club.id, checked.value, at);
      log('club_box_posted', { reference });
      return c.json({ reference }, 201);
    } catch (err) {
      if (err instanceof ClubError) return c.json({ error: err.code, message: err.message }, 409);
      throw err;
    }
  });

  app.post('/pay', small, async (c) => {
    const at = now();
    const over = await limited(c, at);
    if (over) return over;
    const body = (await c.req.json().catch(() => null)) as { token?: unknown; number?: unknown } | null;
    const inv = await invoiceForToken(deps.db, body?.token, body?.number, at);
    if (!inv) return c.json(INVALID_LINK, 404);
    const origins = deps.siteOrigins ?? [];
    const origin = origins.find((o) => o === c.req.header('origin')) ?? origins[0];
    if (!deps.payments || !origin) return c.json(NOT_SET_UP, 503);
    try {
      return c.json(await startClubPayment(deps.payments, inv, origin));
    } catch (err) {
      if (err instanceof PaymentError) return c.json({ error: err.code, message: err.message }, err.httpStatus);
      if (err instanceof StripeError) {
        log('club_payment_start_failed', { code: err.code });
        return c.json({ error: 'stripe_unavailable', message: 'We couldn’t start the payment just now. Please try again in a minute.' }, 502);
      }
      throw err;
    }
  });

  // Back from Checkout: the service asks Stripe itself and applies the session at once (the
  // poller and webhook would get there too).
  app.post('/paid', small, async (c) => {
    const at = now();
    const over = await limited(c, at);
    if (over) return over;
    if (!deps.payments) return c.json(NOT_SET_UP, 503);
    const body = (await c.req.json().catch(() => null)) as { sessionId?: unknown } | null;
    const sessionId = typeof body?.sessionId === 'string' && /^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(body.sessionId) ? body.sessionId : null;
    if (!sessionId) return c.json({ paid: false }, 404);
    try {
      const session = await deps.payments.stripe.getCheckoutSession(sessionId);
      const outcome = await applySession(deps.payments, session, 'return');
      const { rows } = await deps.db.query<{ number: string }>(
        `SELECT d.number FROM payments p JOIN documents d ON d.id = p.document_id WHERE p.checkout_session_id = $1 AND p.problem IS NULL`,
        [sessionId],
      );
      return c.json(rows[0] ? { paid: true, number: rows[0].number } : { paid: false, ...(outcome === 'flagged' ? { review: true } : {}) });
    } catch (err) {
      if (err instanceof StripeError) {
        log('club_payment_return_failed', { code: err.code });
        return c.json({ paid: false }, err.status === 404 ? 404 : 502);
      }
      throw err;
    }
  });
  return app;
}

const DAY = 24 * HOUR;

/** The Clubs page's form (SCRUM-93). */
function mountLeadRoutes(
  app: Hono,
  deps: ClubRouteDeps,
  cfg: NonNullable<ClubRouteDeps['lead']>,
  now: () => Date,
  peer: (c: Context) => string,
) {
  const ipLimit: Limit = { bucket: 'lead-ip', max: cfg.perIpHour, windowMs: HOUR };
  const emailLimit: Limit = { bucket: 'lead-email', max: cfg.perEmailDay, windowMs: DAY };
  const limitedResponse = (c: Context, retryAfterSeconds: number, bucket: string, keyHash: string) => {
    log('rate_limited', { bucket, key: keyHash.slice(0, 12) });
    c.header('Retry-After', String(retryAfterSeconds));
    return c.json({ error: 'rate_limited', message: RATE_MESSAGE, retryAfter: retryAfterSeconds }, 429);
  };
  const FIELDS = ['clubName', 'suburb', 'postcode', 'contactName', 'contactEmail', 'contactPhone', 'memberCount', 'message', 'preferredTimes'] as const;

  app.get('/lead/form', (c) => c.json({ open: true, formToken: issueFormToken(deps.keys.formKey, now()) }));

  // The longest text is the message; the rest of the fields are short.
  const maxBytes = (MAX_LEAD_MESSAGE + 1200) * 4 + 2048;
  app.post('/lead', bodyLimit({ maxSize: maxBytes, onError: (c) => c.json({ error: 'too_large' }, 413) }), async (c) => {
    const at = now();
    const ipKey = hashKey(deps.keys.pepper, await clientIp(peer(c), c.req.header('x-forwarded-for'), deps.trusted));
    const ipCheck = await checkLimit(deps.db, ipLimit, ipKey, at);
    if (!ipCheck.ok) return limitedResponse(c, ipCheck.retryAfterSeconds, ipLimit.bucket, ipKey);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'bad_request', errors: { form: 'We couldn’t read that. Please reload the page and try again.' } }, 400);
    const text = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : typeof body[k] === 'number' ? String(body[k]) : '');

    // Bots: a filled honeypot or an implausibly fast submit gets a normal-looking answer and nothing is saved.
    const token = checkFormToken(deps.keys.formKey, text('formToken') || undefined, at);
    const tooFast = token.ok && token.ageMs < cfg.minFillSeconds * 1000;
    if (text('website').trim() !== '' || tooFast) {
      await recordEvent(deps.db, ipLimit.bucket, ipKey, at);
      log('club_lead_bot_suspected', { reason: tooFast ? 'too_fast' : 'honeypot', ip: ipKey.slice(0, 12) });
      return c.json({ ok: true, ...(cfg.isProduction ? {} : { test: true }) }, 201);
    }
    if (!token.ok) return c.json({ errors: { form: 'This page has been open a long time. Please reload it and send your details again.' } }, 400);

    const form: LeadForm = Object.fromEntries(FIELDS.map((k) => [k, text(k)]));
    const checked = validateLead(form, { isProduction: cfg.isProduction, allowList: cfg.emailAllowList });
    if (!checked.ok) return c.json({ errors: checked.errors }, 400);

    const emailKey = hashKey(deps.keys.pepper, checked.input.contactEmail.replace(/\+.*@/, '@'));
    const emailCheck = await checkLimit(deps.db, emailLimit, emailKey, at);
    if (!emailCheck.ok) return limitedResponse(c, emailCheck.retryAfterSeconds, emailLimit.bucket, emailKey);

    const lead = await createLead(deps.db, checked.input, { isProduction: cfg.isProduction, now: at });
    await recordEvent(deps.db, ipLimit.bucket, ipKey, at);
    await recordEvent(deps.db, emailLimit.bucket, emailKey, at);
    log(lead.created ? 'club_lead_created' : 'club_lead_repeated', { test: !cfg.isProduction });
    return c.json({ ok: true, ...(cfg.isProduction ? {} : { test: true }) }, 201);
  });
}
