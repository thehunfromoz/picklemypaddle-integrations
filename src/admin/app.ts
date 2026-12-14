/**
 * The order admin (SCRUM-71 and SCRUM-72), served ONLY on the admin listener (ADMIN_PORT).
 * The public app (src/app.ts) has no admin routes at all, so /admin through the public gateway
 * is a 404 whatever headers it carries.
 *
 *   GET  /admin                              → /admin/orders
 *   GET  /admin/orders?status=…              the list (default: waiting on Attila)
 *   GET  /admin/orders/:ref                  one order
 *   POST /admin/orders/:ref/status           move it (to, reason, trackingNumber, arrivedOn, amount, note)
 *   POST /admin/orders/:ref/reinstate        Lapsed/Withdrawn with a late payment → Paid, with a note (SCRUM-83)
 *   POST /admin/orders/:ref/review-reminder-test  staging only: the one review reminder now (404 in production)
 *   POST /admin/orders/:ref/notes            an internal note
 *   POST /admin/outbox/:id/retry             put a failed email or HubSpot sync back in the queue
 *   POST /admin/orders/:ref/retention        extend (until, reason) or clear an order's retention (SCRUM-75)
 *   GET  /admin/retention                    due for deletion soon, extensions, runs, erasures (SCRUM-75)
 *   GET  /admin/erase · POST /admin/erase/preview · POST /admin/erase/confirm   erasure on request (SCRUM-75)
 *   GET  /admin/codes · POST /admin/codes       discount codes: list, create or generate (SCRUM-63)
 *   GET  /admin/codes/:id · POST /admin/codes/:id/active · POST /admin/codes/:id/note   one code: uses, (de)activate, note
 *   GET  /admin/clubs · POST /admin/clubs      clubs: list, add (SCRUM-85)
 *   GET  /admin/clubs/:id · POST /admin/clubs/:id · POST /admin/clubs/:id/active   one club: batches, edit, (de)activate
 *   POST /admin/clubs/:id/stage · /meeting    the club pipeline: move a lead along, set its meeting date (SCRUM-93)
 *   POST /admin/clubs/:id/agreement/send · /accept   send the club agreement; record the "I agree" reply (SCRUM-94)
 *   POST /admin/clubs/:id/batches             record a batch collected
 *   GET  /admin/batches?all=1                 open (or all) batches
 *   GET  /admin/batches/:ref · POST …/return · POST …/cancel · POST …/notes   one batch: return and invoice, cancel, notes
 *   GET  /admin/photos/:id                   a paddle photo (authorised, never cached)
 *   GET  /admin/docs · /admin/docs/:guide · /admin/docs/:guide/:page · /admin/docs/:guide/images/:file   the Documentation guides (SCRUM-121)
 *   GET  /admin/ledger · POST /admin/ledger/expenses   the ledger for the accountant: a financial year, add an expense (SCRUM-86)
 *   GET  /admin/ledger/entries/:id · POST …/reverse   one entry; reverse it with a reason
 *   GET  /admin/ledger/{ledger,summary,payouts}-FY2026-27.csv   the files for the accountant
 *   GET  /admin/admin.css
 */
import type { TaxSettings } from '../pricing/terms.js';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { retryCrmJob, type CrmDeps } from '../crm/sync.js';
import { ErasureError, eraseCustomer, planErasure, recentErasures } from '../orders/erasure.js';
import { activeExtensions, recentRuns, RetentionError, setExtension, upcomingDeletions } from '../orders/retention.js';
import { erasePage, erasePreviewPage, eraseDonePage, orderRetentionSection, retentionPage } from './retention-pages.js';
import type { Db } from '../db/db.js';
import { retryEmail } from '../email/outbox.js';
import { log, logError } from '../log.js';
import type { TrustedProxies } from '../orders/abuse.js';
import { REFERENCE_RE, STATUSES, type OrderStatus } from '../orders/model.js';
import type { PhotoStore } from '../orders/photos.js';
import { queueReviewReminder } from '../orders/review-reminder.js';
import { TransitionError, transitionOrder, type TransitionRequest } from '../orders/transitions.js';
import { codePage, codesPage } from './codes-pages.js';
import { reinstateLatePayment } from '../payments/payments.js';
import { DEFAULT_SELLER, documentByNumber, documentsOf, type Seller } from '../documents/documents.js';
import { parseDocListQuery, searchDocuments } from '../documents/document-list.js';
import { DOCUMENT_NUMBER_RE } from '../orders/status.js';
import { documentListPage, documentPage, documentsSection } from './document-pages.js';
import { html } from './html.js';
import type { DocsSource } from '../docs/source.js';
import { docsIndexPage, docsNotFoundPage, docsPage } from './docs-pages.js';
import { CODE_STATES, codePrefixes, createCodes, DiscountCodeError, findCode, listCodes, setCodeActive, setCodeNote, usesOf, type CodeState } from '../orders/discounts.js';
import type { DiscountKind } from '../orders/rules.js';
import { parseTurnaround, sydneyDate, TURNAROUND_BUSINESS_DAYS, TURNAROUND_MAX, TURNAROUND_MIN } from '../orders/dates.js';
import { addNote, listBatchesForOrders, listOrders, loadOrder, MAX_NOTE, outboxRow, photoPath } from './data.js';
import { adminGuard, type AdminIdentity } from './guard.js';
import { parseListQuery } from './order-list.js';
import { detailPage, filterStatuses, listPage, notFoundPage, parseFilter, type Flash, type PageContext } from './pages.js';
import { ADMIN_CSS } from './style.js';
import { ADMIN_JS } from './script.js';
import { pickupPage, pickupsPage } from './pickup-pages.js';
import { confirmArrival, rejectPostedBox } from '../clubs/posted.js';
import { acceptPickup, cancelPickup, collectPickup, findPickup, hasOverdueInvoice, openPickups, pickupsOfClub, rejectPickup } from '../clubs/pickups.js';
import { batchesPage, batchPage, clubPage, clubsPage, linkRequestDayPage, parseClubPageQuery, type ClubsPageExtras } from './club-pages.js';
import { liveAgreement } from '../clubs/agreement-versions.js';
import { agreementsOfClub, agreementStandings, BULK_SKIP_REASONS, recordAcceptance, sendAgreement, sendAgreementToClubs, type BulkSkip } from '../clubs/agreements.js';
import { clubLinkFacts, linkRequestCounts, linkRequestLog, sendClubLink } from '../clubs/link.js';
import { moveClub, setMeeting } from '../clubs/leads.js';
import { DETAIL_FIELDS, saveClubDetails, type DetailsForm } from '../clubs/details.js';
import { clubChangeLog } from '../clubs/change-log.js';
import { flaggedCardPayments, paymentsOfInvoice, recordClubPayment, markRefundsOwedAgain, parseRefundIds, recordClubRefund, refundQuestionCents, refundsOfInvoice, undecidedRefundIds } from '../clubs/payments.js';
import { disputedClubIds, disputedInvoices, invoiceLineStandings, writeOffCapacity, writeOffInvoiceLines, writeOffsOfInvoice, writeOffSuggestion } from '../clubs/write-offs.js';
import {
  batchEmails, cancelBatch, clubCrmSync, ClubError, createBatch, createClub, findBatch, findClub, invoiceBatch, listBatches, listClubs, returnBatch, returnPostageFacts, setBatchNote, setReturnLabel, setClubActive, validateClub,
  type Club, type ClubInput,
} from '../clubs/clubs.js';
import { ledgerEntryPage, ledgerPage, parseLedgerQuery, type ExpenseForm } from './ledger-pages.js';
import { ledgerCsv, payoutsCsv, summaryCsv } from '../ledger/csv.js';
import { addExpense, DEFAULT_EXPENSE_CATEGORIES, entriesOfYear, financialYearOf, findEntry, LedgerError, ledgerYears, paymentsWithoutFee, reverseEntry, syncLedger } from '../ledger/ledger.js';
import { checkAgainstStripe, type StripeCheck } from '../ledger/stripe-check.js';
import { StripeError, type StripeApi } from '../payments/stripe.js';

export interface AdminDeps {
  db: Db;
  photos: PhotoStore;
  isProduction: boolean;
  /** EMAIL_ALLOWLIST: outside production a club's billing email has to be on it (or a test domain). */
  emailAllowList: readonly string[];
  /** ADMIN_LOGINS: the Tailscale logins allowed in. Empty or unset = the admin answers 503. */
  logins: readonly string[] | undefined;
  /** ADMIN_TRUSTED_PROXIES: who may connect and vouch for the identity headers. */
  trusted: TrustedProxies;
  /** Keys the CSRF tokens (a service secret kept in the database). */
  csrfKey: Buffer;
  now?: () => Date;
  /** The TCP peer's address. Overridable for tests. */
  peer?: (c: Context) => string;
  /** SCRUM-75: HubSpot, for erasure. Null when it isn't configured here. */
  crm?: CrmDeps | null;
  /** SCRUM-81: GST_REGISTERED_FROM. Default: not registered. */
  tax?: TaxSettings;
  /** SCRUM-82: whether a Stripe key is set here (otherwise "Payments not configured"). */
  paymentsConfigured?: boolean;
  /** SCRUM-84: who issues receipts (a reinstated late payment issues one), and SCRUM-85's club invoices. */
  seller?: Seller;
  /** SCRUM-85: CLUB_PAYMENT_TERMS_DAYS, days a club has to pay an invoice. Unused while payment is due before return; review after going to production. */
  clubPaymentTermsDays?: number;
  /** SCRUM-121: the rendered documentation guides (src/docs). Null or unset when they weren't built into this copy. */
  docs?: DocsSource | null;
  /** SCRUM-86: read only, for the ledger's check and payouts. Null without a key. */
  stripe?: StripeApi | null;
  /** SCRUM-86: LEDGER_EXPENSE_CATEGORIES. Default: the ticket's list. */
  expenseCategories?: readonly string[];
}

type Env = { Variables: { admin: AdminIdentity } };

const nodePeer = (c: Context): string =>
  (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ?? '';

/**
 * The admin's CSP: scripts, styles and images from itself only (SCRUM-111: one script, /admin/admin.js,
 * for the Clubs list's "All clubs" box; never inline), never framed.
 */
export const ADMIN_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** Status flash messages carried across the redirect after a POST (fixed texts only). */
const DONE: Record<string, string> = {
  expense: 'Expense added.',
  reversed: 'Entry reversed.',
  moved: 'Done. The order has moved on.',
  note: 'Note saved.',
  retry: 'Queued again; it will be sent within a minute.',
  reminder: 'Review reminder queued; it goes out within a minute.',
  extended: 'Extension saved: the retention rules wait for it.',
  cleared: 'Extension removed: the retention rules apply again.',
  created: 'Code created. Copy it from the heading.',
  deactivated: 'Deactivated: new orders can’t use it.',
  reactivated: 'Reactivated.',
  generated: 'Codes created: the list shows just this prefix.',
  noted: 'Note saved.',
  reinstated: 'Reinstated: the order is Paid, with the late payment as its payment.',
  club_created: 'Club added.',
  club_saved: 'Club details saved.',
  stage_moved: 'Moved along the pipeline.',
  agreement_sent: 'The agreement is queued: its email goes out within a minute.',
  agreement_accepted: 'Acceptance recorded.',
  agreement_accepted_active: 'Acceptance recorded: the club is now Active, and its contacts are emailed the club link.',
  link_sent: 'The club link is queued: its email goes out within a minute.',
  link_replaced: 'Replaced: every earlier club link has stopped working, and the new one is queued to the club’s contacts.',
  meeting_saved: 'Meeting saved.',
  club_saved_venue: 'Club details saved. The venue changed, so the pickup-or-post default was worked out again.',
  club_saved_override: 'Club details saved. The venue changed, so the pickup-or-post default was worked out again, but this club has your own override, which still applies: set Method to “Use the service area’s default” to follow the new venue.',
  club_inactive: 'The club is now inactive.',
  club_active: 'The club is active again.',
  club_reopened: 'Reopened as a lead.',
  batch_created: 'Batch recorded.',
  return_label: 'Return label saved.',
  batch_invoiced: 'Invoiced: the invoice email goes out within a minute. The batch goes back once the club has paid.',
  batch_returned: 'Marked returned.',
  batch_cancelled: 'Batch cancelled.',
  batch_noted: 'Notes saved.',
  payment_recorded: 'Payment recorded.',
  payment_paid: 'Payment recorded: the invoice is paid in full and the batch is Paid.',
  refund_recorded: 'Refund recorded. The balance below now counts it.',
  owed_again: 'Noted: the club owes this again. It stays owing until it is paid.',
  written_off: 'Written off: the adjustment note is issued and emailed to the club. The balance below counts it.',
  pickup_accepted: 'Accepted: the club’s contacts are emailed within a minute.',
  pickup_rejected: 'Rejected: the club’s contacts are emailed within a minute.',
  pickup_cancelled: 'Cancelled: the club’s contacts are emailed within a minute.',
  box_arrived: 'Arrival confirmed: the batch is Collected, and the club’s contacts are emailed their receipt.',
  box_rejected: 'Rejected: the batch is cancelled, and the club’s contacts are emailed the reason.',
};

/** "60", "60.5", "60.50" → cents. Anything else → undefined (bad input). */
export function parseAmount(value: string): number | undefined {
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(value)) return undefined;
  const [whole, frac = ''] = value.split('.') as [string, string?];
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

/**
 * SCRUM-111: the summary after "Send latest agreement", rebuilt from the redirect's query (counts,
 * club ids and fixed reason codes only), so a reload never sends again. Names come from the database.
 */
function bulkFlash(c: Context<Env>, clubs: readonly Club[]): Flash | undefined {
  if (c.req.query('done') !== 'agreements') return undefined;
  const sent = Number(c.req.query('sent'));
  const label = c.req.query('v') ?? '';
  if (!Number.isInteger(sent) || sent < 0 || !/^[\w.]{1,10}$/.test(label)) return undefined;
  const skipped = (c.req.queries('skip') ?? []).flatMap((s) => {
    const [id, why] = s.split('.') as [string, string | undefined];
    const club = clubs.find((x) => x.id === id);
    return club && why && Object.hasOwn(BULK_SKIP_REASONS, why) ? [`${club.name} (${BULK_SKIP_REASONS[why as BulkSkip]})`] : [];
  });
  const head = sent === 0 ? `Agreement ${label} wasn’t sent to any club.` : `Agreement ${label} is queued to ${sent === 1 ? '1 club' : `${sent} clubs`}: the emails go out within a minute.`;
  return { kind: skipped.length ? 'warn' : 'done', text: skipped.length ? `${head} Skipped: ${skipped.join('; ')}.` : head };
}

export function createAdminApp(deps: AdminDeps) {
  const now = deps.now ?? (() => new Date());
  const app = new Hono<Env>();

  // Headers on everything the admin sends, refusals included (SCRUM-71 AC5).
  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', ADMIN_CSP);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
  });
  app.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.text('Too large.', 413) }));
  app.use('*', adminGuard({ logins: deps.logins, trusted: deps.trusted, peer: deps.peer ?? nodePeer, csrfKey: deps.csrfKey }));

  const tax: TaxSettings = deps.tax ?? { gstRegisteredFrom: null };
  const ctx = (c: Context<Env>): PageContext => ({
    admin: c.get('admin'), isProduction: deps.isProduction, now: now(), tax, paymentsConfigured: deps.paymentsConfigured ?? false,
  });
  const back = (c: Context<Env>, reference: string, done: keyof typeof DONE) => c.redirect(`/admin/orders/${reference}?done=${done}`, 303);

  app.get('/admin/admin.css', (c) => {
    c.header('Content-Type', 'text/css; charset=utf-8');
    return c.body(ADMIN_CSS);
  });
  app.get('/admin/admin.js', (c) => {
    c.header('Content-Type', 'text/javascript; charset=utf-8');
    return c.body(ADMIN_JS);
  });

  // ── Documentation (SCRUM-121) ─────────────────────────────────────────────
  // The admin reads every guide, customer ones included. Lookups are by name in memory (src/docs/source.ts).
  app.get('/admin/docs', (c) => c.html(docsIndexPage(ctx(c), deps.docs ? deps.docs.guides() : null)));
  app.get('/admin/docs/:guide', (c) => {
    const guide = deps.docs?.guide(c.req.param('guide'));
    const fragment = guide && deps.docs?.page(guide.id, 'index');
    return guide && fragment ? c.html(docsPage(ctx(c), guide, 'index', fragment)) : c.html(docsNotFoundPage(ctx(c)), 404);
  });
  app.get('/admin/docs/:guide/images/:file', (c) => {
    const image = deps.docs?.image(c.req.param('guide'), c.req.param('file'));
    if (!image) return c.html(docsNotFoundPage(ctx(c)), 404);
    c.header('Content-Type', image.type);
    return c.body(new Uint8Array(image.bytes));
  });
  app.get('/admin/docs/:guide/:page', (c) => {
    const guide = deps.docs?.guide(c.req.param('guide'));
    const fragment = guide && deps.docs?.page(guide.id, c.req.param('page'));
    return guide && fragment ? c.html(docsPage(ctx(c), guide, c.req.param('page'), fragment)) : c.html(docsNotFoundPage(ctx(c)), 404);
  });

  app.get('/admin', (c) => c.redirect('/admin/orders', 302));
  app.get('/admin/', (c) => c.redirect('/admin/orders', 302));

  app.get('/admin/orders', async (c) => {
    const filter = parseFilter(c.req.query('status'));
    if (!filter) return c.html(notFoundPage(ctx(c), 'There is no such status.'), 404);
    // SCRUM-83: "Waiting on you" also lists orders with a payment to check, whatever their status.
    // SCRUM-113: individual orders and club batches in one table (who-filter, sort, paging, search).
    const orders = await listOrders(deps.db, filterStatuses(filter), now(), { withPaymentProblems: filter === 'waiting' });
    const batches = await listBatchesForOrders(deps.db, filter, now());
    // SCRUM-96: pickup requests waiting for an answer are flagged on every Orders view.
    const toAnswer = (await openPickups(deps.db)).filter((p) => p.status === 'requested').length;
    return c.html(listPage(ctx(c), filter, parseListQuery((n) => c.req.query(n)), orders, batches, toAnswer));
  });

  const showOrder = async (c: Context<Env>, reference: string, flash?: Flash, status: 200 | 400 | 404 | 409 = 200) => {
    const order = REFERENCE_RE.test(reference) ? await loadOrder(deps.db, reference, now()) : null;
    if (!order) return c.html(notFoundPage(ctx(c), `No order ${reference}.`), 404);
    const docs = await documentsOf(deps.db, order.id);
    return c.html(detailPage(ctx(c), order, flash, html`${documentsSection(docs)}${orderRetentionSection(ctx(c), order)}`), status);
  };

  app.get('/admin/orders/:ref', async (c) => {
    const done = DONE[c.req.query('done') ?? ''];
    return showOrder(c, c.req.param('ref'), done ? { kind: 'done', text: done } : undefined);
  });

  const move = async (c: Context<Env>, req: TransitionRequest) => {
    try {
      const result = await transitionOrder({ db: deps.db, isProduction: deps.isProduction, now: now(), tax }, req);
      log('admin_status_changed', { reference: result.reference, from: result.from, to: result.to });
      return back(c, req.reference, 'moved');
    } catch (err) {
      if (err instanceof TransitionError) {
        if (err.httpStatus === 404) return showOrder(c, req.reference);
        return showOrder(c, req.reference, { kind: 'error', text: err.message }, err.httpStatus);
      }
      throw err;
    }
  };

  const field = (body: Record<string, unknown>, name: string): string | undefined => {
    const v = body[name];
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
  };

  app.post('/admin/orders/:ref/status', async (c) => {
    const reference = c.req.param('ref');
    if (!REFERENCE_RE.test(reference)) return showOrder(c, reference);
    const body = await c.req.parseBody();
    const to = field(body, 'to');
    // Only Stripe sets Paid (SCRUM-82).
    if (!to || !(STATUSES as readonly string[]).includes(to) || to === 'paid') {
      return showOrder(c, reference, { kind: 'error', text: 'That isn’t a status this form can set.' }, 400);
    }
    // SCRUM-81: the form arrives with the calculated postage filled in; a different amount needs a reason.
    const postage = field(body, 'postage');
    let postageCents: number | undefined;
    if (to === 'accepted' && postage !== undefined) {
      postageCents = parseAmount(postage.replace(/^A?\$/, ''));
      if (postageCents === undefined) return showOrder(c, reference, { kind: 'error', text: 'The postage must be dollars, like 20 or 22.25.' }, 400);
    }
    // SCRUM-105: the turnaround Attila sets when he accepts (a whole number of business days, 1 to 65).
    let turnaroundDays: number | undefined;
    if (to === 'accepted') {
      const t = field(body, 'turnaround');
      if (t !== undefined) {
        const n = parseTurnaround(t);
        if (n === null) return showOrder(c, reference, { kind: 'error', text: `The turnaround is a whole number of business days, ${TURNAROUND_MIN} to ${TURNAROUND_MAX}.` }, 400);
        turnaroundDays = n;
      }
    }
    return move(c, {
      reference,
      to: to as OrderStatus,
      actor: 'admin',
      reason: field(body, 'reason'),
      trackingNumber: field(body, 'trackingNumber'),
      arrivedOn: field(body, 'arrivedOn'),
      postageCents,
      postageReason: to === 'accepted' ? field(body, 'postageReason') : undefined,
      turnaroundDays,
      note: field(body, 'note'),
    });
  });

  // SCRUM-83: reinstate a late payment (Lapsed or Withdrawn → Paid), with a note.
  app.post('/admin/orders/:ref/reinstate', async (c) => {
    const reference = c.req.param('ref');
    if (!REFERENCE_RE.test(reference)) return showOrder(c, reference);
    try {
      await reinstateLatePayment(deps.db, reference, c.get('admin').login, field(await c.req.parseBody(), 'note') ?? '', {
        isProduction: deps.isProduction, now: now(), seller: deps.seller ?? DEFAULT_SELLER,
      });
    } catch (err) {
      if (err instanceof TransitionError) {
        if (err.httpStatus === 404) return showOrder(c, reference);
        return showOrder(c, reference, { kind: 'error', text: err.message }, err.httpStatus);
      }
      throw err;
    }
    log('admin_payment_reinstated', { reference });
    return back(c, reference, 'reinstated');
  });

  // ── Documents (SCRUM-84) ──────────────────────────────────────────────────
  app.get('/admin/documents', async (c) => {
    const query = parseDocListQuery((name) => c.req.query(name));
    return c.html(documentListPage(ctx(c), await searchDocuments(deps.db, query), query));
  });
  app.get('/admin/documents/:number', async (c) => {
    const number = c.req.param('number');
    const doc = DOCUMENT_NUMBER_RE.test(number) ? await documentByNumber(deps.db, number) : null;
    if (!doc) return c.html(notFoundPage(ctx(c), `No document ${number}.`), 404);
    // SCRUM-116: a club invoice's page shows what was written off and why (for Attila only; not printed).
    const { rows } = await deps.db.query<{ id: string }>(`SELECT id FROM documents WHERE number = $1 AND kind = 'invoice' AND batch_id IS NOT NULL`, [number]);
    const disputed = rows[0] ? (await disputedInvoices(deps.db, { invoiceId: String(rows[0].id) }))[0] ?? null : null;
    return c.html(documentPage(ctx(c), doc, disputed));
  });

  // SCRUM-82 removed "Mark paid (test)": Stripe test cards pay staging orders.
  if (!deps.isProduction) {
    // SCRUM-80: send the one review reminder now rather than 10 days after posting back.
    app.post('/admin/orders/:ref/review-reminder-test', async (c) => {
      const reference = c.req.param('ref');
      if (!REFERENCE_RE.test(reference)) return showOrder(c, reference);
      const { rows } = await deps.db.query<{ id: string }>('SELECT id FROM orders WHERE reference = $1 AND NOT is_smoke', [reference]);
      if (!rows[0]) return showOrder(c, reference);
      const queued = await deps.db.tx((q) => queueReviewReminder(q, rows[0]!.id, now()));
      if (!queued) {
        return showOrder(c, reference, { kind: 'error', text: 'Only an order that has been posted back, with no review and no reminder yet, can get one.' }, 409);
      }
      log('admin_review_reminder_test', { reference });
      return back(c, reference, 'reminder');
    });
  }

  // ── Retention (SCRUM-75) ──────────────────────────────────────────────────
  const retentionDeps = { db: deps.db, photos: deps.photos, crm: deps.crm ?? null };

  app.post('/admin/orders/:ref/retention', async (c) => {
    const reference = c.req.param('ref');
    if (!REFERENCE_RE.test(reference)) return showOrder(c, reference);
    const body = await c.req.parseBody();
    const clear = field(body, 'action') === 'clear';
    try {
      await setExtension(deps.db, reference, clear ? null : { until: field(body, 'until') ?? '', reason: field(body, 'reason') ?? '' }, now());
    } catch (err) {
      if (err instanceof RetentionError) {
        if (err.httpStatus === 404) return showOrder(c, reference);
        return showOrder(c, reference, { kind: 'error', text: err.message }, 400);
      }
      throw err;
    }
    log('admin_retention_extension', { reference, cleared: clear });
    return back(c, reference, clear ? 'cleared' : 'extended');
  });

  app.get('/admin/retention', async (c) =>
    c.html(
      retentionPage(ctx(c), {
        upcoming: await upcomingDeletions(deps.db, now()),
        extensions: await activeExtensions(deps.db, now()),
        runs: await recentRuns(deps.db),
        erasures: await recentErasures(retentionDeps),
      }),
    ),
  );

  app.get('/admin/erase', (c) => c.html(erasePage(ctx(c))));

  const emailField = (body: Record<string, unknown>) => {
    const email = field(body, 'email');
    return email && /^[^\s@]+@[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
  };

  app.post('/admin/erase/preview', async (c) => {
    const email = emailField(await c.req.parseBody());
    if (!email) return c.html(erasePage(ctx(c), { kind: 'error', text: 'Enter the customer’s email address.' }), 400);
    return c.html(erasePreviewPage(ctx(c), await planErasure(retentionDeps, email, now()), !!deps.crm?.adapter));
  });

  app.post('/admin/erase/confirm', async (c) => {
    const body = await c.req.parseBody();
    const email = emailField(body);
    if (!email) return c.html(erasePage(ctx(c), { kind: 'error', text: 'Enter the customer’s email address.' }), 400);
    if (field(body, 'confirm') !== 'erase') {
      return c.html(erasePreviewPage(ctx(c), await planErasure(retentionDeps, email, now()), !!deps.crm?.adapter, { kind: 'error', text: 'Tick the box to confirm.' }), 400);
    }
    try {
      const result = await eraseCustomer(retentionDeps, email, field(body, 'fingerprint') ?? '', now());
      return c.html(eraseDonePage(ctx(c), result));
    } catch (err) {
      if (err instanceof ErasureError) {
        const status = err.code === 'crm_unavailable' ? 502 : 409;
        return c.html(erasePreviewPage(ctx(c), await planErasure(retentionDeps, email, now()), !!deps.crm?.adapter, { kind: 'error', text: err.message }), status);
      }
      throw err;
    }
  });

  app.post('/admin/orders/:ref/notes', async (c) => {
    const reference = c.req.param('ref');
    if (!REFERENCE_RE.test(reference)) return showOrder(c, reference);
    const note = field(await c.req.parseBody(), 'note');
    if (!note) return showOrder(c, reference, { kind: 'error', text: 'Write the note first.' }, 400);
    if (note.length > MAX_NOTE) return showOrder(c, reference, { kind: 'error', text: `Keep notes under ${MAX_NOTE} characters.` }, 400);
    if (!(await addNote(deps.db, reference, c.get('admin').login, note, now()))) return showOrder(c, reference);
    return back(c, reference, 'note');
  });

  app.post('/admin/outbox/:id/retry', async (c) => {
    const row = await outboxRow(deps.db, c.req.param('id'));
    if (!row) return c.html(notFoundPage(ctx(c), 'No such email or sync.'), 404);
    const retried = row.kind === 'email' ? await retryEmail(deps.db, c.req.param('id'), now()) : await retryCrmJob(deps.db, c.req.param('id'), now());
    const isBatch = row.reference.startsWith('PMPB-');
    const clubId = row.reference.startsWith('club:') ? row.reference.slice(5) : null;
    if (clubId) {
      const club = await findClub(deps.db, clubId);
      if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
      if (!retried) return clubPageFor(c, club, { kind: 'error', text: 'Only a failed sync can be retried (it may already be queued again).' }, 400);
      log('admin_retry', { outbox: Number(c.req.param('id')), kind: row.kind });
      return c.redirect(`/admin/clubs/${clubId}?done=retry`, 303);
    }
    if (!retried) {
      const text = 'Only a failed email or sync can be retried (it may already be queued again).';
      return isBatch ? batchPageFor(c, row.reference, { kind: 'error', text }, 409) : showOrder(c, row.reference, { kind: 'error', text }, 409);
    }
    log('admin_retry', { outbox: Number(c.req.param('id')), kind: row.kind });
    return isBatch ? c.redirect(`/admin/batches/${row.reference}?done=retry`, 303) : back(c, row.reference, 'retry');
  });

  // ── Discount codes (SCRUM-63) ─────────────────────────────────────────────
  const codesList = async (c: Context<Env>, flash?: Flash, status: 200 | 400 = 200) => {
    const today = sydneyDate(now());
    const prefix = (c.req.query('prefix') ?? '').toUpperCase();
    const st = c.req.query('state') ?? '';
    const filter = { prefix: /^[A-Z0-9]{1,20}$/.test(prefix) ? prefix : '', state: (CODE_STATES as readonly string[]).includes(st) ? (st as CodeState) : ('' as const) };
    const codes = await listCodes(deps.db, { prefix: filter.prefix, state: filter.state || undefined, today });
    return c.html(codesPage(ctx(c), codes, today, filter, await codePrefixes(deps.db), flash), status);
  };

  app.get('/admin/codes', (c) => {
    const done = DONE[c.req.query('done') ?? ''];
    return codesList(c, done ? { kind: 'done', text: done } : undefined);
  });

  // SCRUM-63, redesigned 3 Nov 2026: one form for one-per-person batches and shared codes.
  app.post('/admin/codes', async (c) => {
    const body = await c.req.parseBody();
    const mode = field(body, 'mode') === 'shared' ? 'shared' : 'personal';
    const kind = field(body, 'kind');
    if (kind !== 'free' && kind !== 'amount' && kind !== 'percent') return codesList(c, { kind: 'error', text: 'Choose what the code gives.' }, 400);
    const rawValue = field(body, 'value') ?? '';
    const value = kind === 'amount' ? parseAmount(rawValue.replace(/^A?\$/, '')) : /^\d{1,5}$/.test(rawValue) ? Number(rawValue) : undefined;
    if (value === undefined) {
      return codesList(c, { kind: 'error', text: kind === 'amount' ? 'The amount must be dollars, like 10 or 12.50.' : 'How much must be a whole number.' }, 400);
    }
    const whole = (name: string, fallback: number) => {
      const v = field(body, name);
      return v === undefined ? fallback : /^\d{1,5}$/.test(v) ? Number(v) : NaN;
    };
    try {
      const made = await createCodes(
        deps.db,
        {
          mode,
          prefix: field(body, 'prefix') ?? '',
          count: whole('count', 1),
          kind,
          value,
          maxUses: whole('maxUses', 1),
          onePerEmail: field(body, 'onePerEmail') === 'yes',
          expiresOn: field(body, 'expiresOn') ?? null,
          note: field(body, 'note') ?? null,
        },
        c.get('admin').login,
        now(),
      );
      log('admin_discount_codes_created', { mode, count: made.length, kind });
      if (made.length === 1) return c.redirect(`/admin/codes/${made[0]!.id}?done=created`, 303);
      const prefix = made[0]!.code.split('-')[0]!;
      return c.redirect(`/admin/codes?prefix=${encodeURIComponent(prefix)}&done=generated`, 303);
    } catch (err) {
      if (err instanceof DiscountCodeError) return codesList(c, { kind: 'error', text: err.message }, 400);
      throw err;
    }
  });

  app.get('/admin/codes/:id', async (c) => {
    const code = await findCode(deps.db, c.req.param('id'));
    if (!code) return c.html(notFoundPage(ctx(c), 'No such code.'), 404);
    const done = DONE[c.req.query('done') ?? ''];
    return c.html(codePage(ctx(c), code, await usesOf(deps.db, code.id), sydneyDate(now()), done ? { kind: 'done', text: done } : undefined));
  });

  app.post('/admin/codes/:id/active', async (c) => {
    const active = field(await c.req.parseBody(), 'active') === 'yes';
    if (!(await setCodeActive(deps.db, c.req.param('id'), active))) return c.html(notFoundPage(ctx(c), 'No such code.'), 404);
    log('admin_discount_code_active', { id: Number(c.req.param('id')), active });
    return c.redirect(`/admin/codes/${c.req.param('id')}?done=${active ? 'reactivated' : 'deactivated'}`, 303);
  });

  app.post('/admin/codes/:id/note', async (c) => {
    try {
      if (!(await setCodeNote(deps.db, c.req.param('id'), field(await c.req.parseBody(), 'note') ?? null))) {
        return c.html(notFoundPage(ctx(c), 'No such code.'), 404);
      }
    } catch (err) {
      if (!(err instanceof DiscountCodeError)) throw err;
      const code = await findCode(deps.db, c.req.param('id'));
      if (!code) return c.html(notFoundPage(ctx(c), 'No such code.'), 404);
      return c.html(codePage(ctx(c), code, await usesOf(deps.db, code.id), sydneyDate(now()), { kind: 'error', text: err.message }), 400);
    }
    return c.redirect(`/admin/codes/${c.req.param('id')}?done=noted`, 303);
  });

  // ── Ledger (SCRUM-86) ─────────────────────────────────────────────────────
  const categories = deps.expenseCategories ?? DEFAULT_EXPENSE_CATEGORIES;
  /** Brought up to date before anything reads it (the job does it too). */
  const sync = () => syncLedger(deps.db, tax, now());

  const showLedger = async (c: Context<Env>, flash?: Flash, status: 200 | 400 = 200, form?: ExpenseForm) => {
    await sync();
    const today = sydneyDate(now());
    const query = parseLedgerQuery((name) => c.req.query(name), financialYearOf(today));
    let check: StripeCheck | undefined;
    let checkError: string | undefined;
    if (c.req.query('check') === 'stripe' && deps.stripe) {
      try {
        check = await checkAgainstStripe(deps.db, deps.stripe, query.fy);
      } catch (err) {
        if (!(err instanceof StripeError)) throw err;
        logError('ledger_stripe_check_failed', err);
        checkError = `Stripe couldn’t be checked (${err.code}). Nothing was changed: try again.`;
      }
    }
    const data = {
      query, years: await ledgerYears(deps.db, today), entries: await entriesOfYear(deps.db, query.fy), categories, today, stripeConfigured: !!deps.stripe, check, checkError, form,
      noFee: await paymentsWithoutFee(deps.db, query.fy),
    };
    return c.html(ledgerPage(ctx(c), data, flash), status);
  };

  app.get('/admin/ledger', (c) => {
    const done = DONE[c.req.query('done') ?? ''];
    return showLedger(c, done ? { kind: 'done', text: done } : undefined);
  });

  app.post('/admin/ledger/expenses', async (c) => {
    const body = await c.req.parseBody();
    const values = Object.fromEntries(Object.entries(body).filter((e): e is [string, string] => typeof e[1] === 'string' && e[0] !== '_csrf'));
    const cents = (v: string | undefined) => parseAmount((v ?? '').trim().replace(/^A?\$/, ''));
    const gst = (values.gst ?? '').trim();
    try {
      await addExpense(
        deps.db,
        {
          date: values.date ?? '', supplier: values.supplier ?? '', category: values.category ?? '', description: values.description ?? '',
          amountCents: cents(values.amount), gstCents: gst === '' ? 0 : cents(gst) ?? Number.NaN, method: values.method ?? '',
          receiptKept: values.receiptKept === 'yes', receiptLocation: values.receiptLocation ?? '', stripeId: values.stripeId ?? '',
        },
        { categories, tax, by: c.get('admin').login, now: now() },
      );
    } catch (err) {
      if (!(err instanceof LedgerError)) throw err;
      return showLedger(c, { kind: 'error', text: err.message }, 400, { values });
    }
    log('admin_ledger_expense_added');
    return c.redirect(`/admin/ledger?fy=${financialYearOf(values.date!)}&done=expense`, 303);
  });

  app.get('/admin/ledger/entries/:id', async (c) => {
    await sync();
    const e = await findEntry(deps.db, c.req.param('id'));
    if (!e) return c.html(notFoundPage(ctx(c), 'No such ledger entry.'), 404);
    const done = DONE[c.req.query('done') ?? ''];
    return c.html(ledgerEntryPage(ctx(c), e, financialYearOf(e.date), done ? { kind: 'done', text: done } : undefined));
  });

  app.post('/admin/ledger/entries/:id/reverse', async (c) => {
    const id = c.req.param('id');
    const reason = field(await c.req.parseBody(), 'reason') ?? '';
    let made: string;
    try {
      made = await reverseEntry(deps.db, { id, reason, by: c.get('admin').login, now: now() });
    } catch (err) {
      if (!(err instanceof LedgerError)) throw err;
      const e = await findEntry(deps.db, id);
      if (!e) return c.html(notFoundPage(ctx(c), 'No such ledger entry.'), 404);
      return c.html(ledgerEntryPage(ctx(c), e, financialYearOf(e.date), { kind: 'error', text: err.message }), 400);
    }
    log('admin_ledger_entry_reversed');
    return c.redirect(`/admin/ledger/entries/${made}?done=reversed`, 303);
  });

  app.get('/admin/ledger/:file', async (c) => {
    const m = /^(ledger|summary|payouts)-FY(20\d\d)-(\d\d)\.csv$/.exec(c.req.param('file'));
    const fy = m ? Number(m[2]) : 0;
    if (!m || Number(m[3]) !== (fy + 1) % 100) return c.html(notFoundPage(ctx(c), 'No such file.'), 404);
    await sync();
    let csv: string;
    if (m[1] === 'payouts') {
      if (!deps.stripe) return c.html(notFoundPage(ctx(c), 'Payments aren’t set up here.'), 404);
      try {
        csv = payoutsCsv((await checkAgainstStripe(deps.db, deps.stripe, fy)).payouts);
      } catch (err) {
        if (!(err instanceof StripeError)) throw err;
        logError('ledger_stripe_check_failed', err);
        return c.text(`Stripe couldn’t be checked (${err.code}). Try again.`, 502);
      }
    } else {
      const entries = await entriesOfYear(deps.db, fy);
      csv = m[1] === 'ledger' ? ledgerCsv(entries) : summaryCsv(fy, entries, tax);
    }
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${m[0]}"`);
    return c.body(csv);
  });

  // ── Clubs and batches (SCRUM-85) ──────────────────────────────────────────
  const flashOf = (c: Context<Env>): Flash | undefined => {
    const done = DONE[c.req.query('done') ?? ''];
    return done ? { kind: 'done', text: done } : undefined;
  };
  const clubForm = (body: Record<string, unknown>): Partial<Record<keyof ClubInput, string | null>> => ({
    name: field(body, 'name') ?? '',
    billingName: field(body, 'billingName') ?? '',
    billingEmail: field(body, 'billingEmail') ?? '',
    billingAddress: field(body, 'billingAddress') ?? '',
    abn: field(body, 'abn') ?? null,
    notes: field(body, 'notes') ?? null,
  });
  /** `openEdit`: an error from one of the Edit section's actions (SCRUM-130 UAT), so the section is drawn open. */
  const clubPageFor = async (c: Context<Env>, club: Club, flash?: Flash, status: 200 | 400 = 200, form?: DetailsForm, openEdit = false) =>
    c.html(
      clubPage(ctx(c), club, {
        batches: await listBatches(deps.db, { clubId: club.id }),
        today: sydneyDate(now()),
        sync: await clubCrmSync(deps.db, club.id),
        agreements: await agreementsOfClub(deps.db, club.id),
        live: liveAgreement(deps.isProduction),
        pickups: await pickupsOfClub(deps.db, club.id),
        disputed: await disputedInvoices(deps.db, { clubId: club.id }),
        log: await clubChangeLog(deps.db, club.id),
        link: await clubLinkFacts(deps.db, club.id),
        query: parseClubPageQuery((name) => c.req.query(name)),
        openEdit,
      }, flash, form),
      status,
    );
  const seller = deps.seller ?? DEFAULT_SELLER;

  const clubsExtras = async (): Promise<ClubsPageExtras> => ({
    standings: await agreementStandings(deps.db),
    live: liveAgreement(deps.isProduction),
    linkRequests: await linkRequestCounts(deps.db, now()),
    disputed: await disputedClubIds(deps.db),
  });
  // SCRUM-96: pickup requests, and the answers to them.
  app.get('/admin/pickups', async (c) => c.html(pickupsPage(ctx(c), await openPickups(deps.db))));
  const pickupPageFor = async (c: Context<Env>, reference: string, flash?: Flash, status: 200 | 400 = 200) => {
    const p = await findPickup(deps.db, reference);
    if (!p) return c.html(notFoundPage(ctx(c), 'No such pickup request.'), 404);
    const today = sydneyDate(now());
    return c.html(pickupPage(ctx(c), p, { today, overdueInvoice: p.status === 'requested' && (await hasOverdueInvoice(deps.db, p.clubId, today)) }, flash), status);
  };
  app.get('/admin/pickups/:ref', async (c) => pickupPageFor(c, c.req.param('ref'), flashOf(c)));
  const pickupAction = (path: string, done: string, act: (reference: string, body: Record<string, unknown>) => Promise<void>) =>
    app.post(`/admin/pickups/:ref/${path}`, async (c) => {
      const reference = c.req.param('ref');
      if (!(await findPickup(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such pickup request.'), 404);
      const body = await c.req.parseBody();
      try {
        await act(reference, body);
        log(`admin_pickup_${path}`, { reference });
        return c.redirect(`/admin/pickups/${reference}?done=${done}`, 303);
      } catch (err) {
        if (!(err instanceof ClubError)) throw err;
        return pickupPageFor(c, reference, { kind: 'error', text: err.message }, 400);
      }
    });
  pickupAction('accept', 'pickup_accepted', (reference, body) => {
    const t = parseTurnaround(field(body, 'turnaround') ?? '');
    return acceptPickup(deps.db, { reference, pickupOn: field(body, 'pickupOn') ?? '', window: field(body, 'window') ?? '', turnaroundDays: t ?? NaN, now: now() });
  });
  pickupAction('reject', 'pickup_rejected', (reference, body) => rejectPickup(deps.db, { reference, reason: field(body, 'reason') ?? '', now: now() }));
  // At the visit: the batch, made from the request (its turnaround), and the request closed.
  app.post('/admin/pickups/:ref/collect', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findPickup(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such pickup request.'), 404);
    const body = await c.req.parseBody();
    const count = field(body, 'paddleCount') ?? '';
    try {
      const batch = await collectPickup(deps.db, {
        reference, collectedOn: field(body, 'collectedOn') ?? '', paddleCount: /^\d{1,3}$/.test(count) ? Number(count) : NaN, notes: field(body, 'notes') ?? null, now: now(),
      });
      log('admin_pickup_collected', { reference, batch: batch.reference });
      return c.redirect(`/admin/batches/${batch.reference}?done=batch_created`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return pickupPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  pickupAction('cancel', 'pickup_cancelled', (reference, body) => cancelPickup(deps.db, { reference, reason: field(body, 'reason') ?? null, now: now() }));

  // SCRUM-114: one day's logged "Email me my club link" requests: only the days the Clubs page shows
  // (nothing older is kept); anything else, including a date that isn't one, is a 404.
  app.get('/admin/link-requests/:day', async (c) => {
    const day = c.req.param('day');
    const counted = (await linkRequestCounts(deps.db, now())).find((d) => d.day === day);
    if (!counted) return c.html(notFoundPage(ctx(c), 'There is no such day in the last 14 days.'), 404);
    const total = counted.emailed + counted.unmatched + counted.limited + counted.invalid;
    return c.html(linkRequestDayPage(ctx(c), day, await linkRequestLog(deps.db, day), total));
  });
  app.get('/admin/clubs', async (c) => {
    const clubs = await listClubs(deps.db);
    return c.html(clubsPage(ctx(c), clubs, await clubsExtras(), bulkFlash(c, clubs) ?? flashOf(c)));
  });
  // SCRUM-111: the latest agreement to the ticked clubs. Back to the Clubs list with what happened.
  app.post('/admin/agreements/send', async (c) => {
    const body = await c.req.parseBody({ all: true });
    const raw = body.club;
    const clubIds = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).filter((v): v is string => typeof v === 'string');
    try {
      const r = await sendAgreementToClubs(deps.db, { clubIds, isProduction: deps.isProduction, now: now() });
      log('admin_agreements_sent', { version: r.label, sent: r.sent.length, skipped: r.skipped.length });
      const q = new URLSearchParams({ done: 'agreements', v: r.label, sent: String(r.sent.length) });
      for (const k of r.skipped) q.append('skip', `${k.id}.${k.why}`);
      return c.redirect(`/admin/clubs?${q}`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return c.html(clubsPage(ctx(c), await listClubs(deps.db), await clubsExtras(), { kind: 'error', text: err.message }), 400);
    }
  });
  app.post('/admin/clubs', async (c) => {
    const raw = clubForm(await c.req.parseBody());
    try {
      const club = await createClub(deps.db, validateClub(raw, { isProduction: deps.isProduction, allowList: deps.emailAllowList }), { isProduction: deps.isProduction, now: now() });
      log('admin_club_created', { club: club.id });
      return c.redirect(`/admin/clubs/${club.id}?done=club_created`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return c.html(clubsPage(ctx(c), await listClubs(deps.db), await clubsExtras(), { kind: 'error', text: err.message }, raw as Partial<Club>), 400);
    }
  });
  app.get('/admin/clubs/:id', async (c) => {
    const club = await findClub(deps.db, c.req.param('id'));
    if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
    return clubPageFor(c, club, flashOf(c));
  });
  app.post('/admin/clubs/:id', async (c) => {
    const club = await findClub(deps.db, c.req.param('id'));
    if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
    // SCRUM-125: one form for the details, contact, venue, size and Method.
    const body = await c.req.parseBody();
    const form: DetailsForm = Object.fromEntries(DETAIL_FIELDS.map((k) => [k, field(body, k) ?? null]));
    try {
      const saved = await saveClubDetails(deps.db, club.id, form, { isProduction: deps.isProduction, allowList: deps.emailAllowList }, now());
      if (!saved) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
      log('admin_club_saved', { club: club.id });
      const done = saved.venueChanged ? (saved.overridden ? 'club_saved_override' : 'club_saved_venue') : 'club_saved';
      // SCRUM-130: an offer to Replace the link, only when a contact's email changed on an Active club with a working link.
      // The save has already happened: if the link can't be looked up, skip the offer rather than fail the page.
      const offerReplace =
        saved.contactEmailChanged && club.status === 'active' &&
        (await clubLinkFacts(deps.db, club.id).then((f) => f.working, (e) => (logError('club_link_facts_failed', e, { club: club.id }), false)));
      // SCRUM-130 UAT: the prompt sits right under Save; the fragment brings it on screen.
      return c.redirect(`/admin/clubs/${club.id}?done=${done}${offerReplace ? '&replace=1#replace-prompt' : ''}`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return clubPageFor(c, club, { kind: 'error', text: err.message }, 400, form);
    }
  });
  app.post('/admin/clubs/:id/active', async (c) => {
    const club = await findClub(deps.db, c.req.param('id'));
    if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
    const active = field(await c.req.parseBody(), 'active') === 'yes';
    if (!(await setClubActive(deps.db, club.id, active, now()))) {
      return clubPageFor(c, club, { kind: 'error', text: active ? 'A club becomes Active when you record its “I agree” reply, and it needs its billing details first.' : 'Only an Active club can be made inactive here.' }, 400, undefined, true);
    }
    log('admin_club_active', { club: club.id, active });
    return c.redirect(`/admin/clubs/${club.id}?done=${active ? 'club_active' : 'club_inactive'}`, 303);
  });
  // SCRUM-93: the pipeline. Moves that aren't allowed come back with the reason.
  app.post('/admin/clubs/:id/stage', async (c) => {
    const club = await findClub(deps.db, c.req.param('id'));
    if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
    try {
      const moved = await moveClub(deps.db, club.id, field(await c.req.parseBody(), 'to') ?? '', now());
      log('admin_club_moved', { club: club.id, from: moved.from, to: moved.to });
      // SCRUM-130 UAT: Reopen is in the Edit section (the pipeline moves are not), so it has its own result.
      return c.redirect(`/admin/clubs/${club.id}?done=${moved.from === 'inactive' ? 'club_reopened' : 'stage_moved'}`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return clubPageFor(c, club, { kind: 'error', text: err.message }, 400, undefined, club.status === 'inactive');
    }
  });
  app.post('/admin/clubs/:id/meeting', async (c) => {
    const club = await findClub(deps.db, c.req.param('id'));
    if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
    try {
      const body = await c.req.parseBody();
      await setMeeting(deps.db, club.id, { meetingOn: field(body, 'meetingOn') ?? '', meetingTime: field(body, 'meetingTime') ?? '', meetingMinutes: field(body, 'meetingMinutes') ?? '' }, now());
      return c.redirect(`/admin/clubs/${club.id}?done=meeting_saved`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return clubPageFor(c, club, { kind: 'error', text: err.message }, 400);
    }
  });
  // SCRUM-94: send the agreement, and record the "I agree" reply.
  app.post('/admin/clubs/:id/agreement/send', async (c) => {
    const club = await findClub(deps.db, c.req.param('id'));
    if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
    try {
      const sent = await sendAgreement(deps.db, { clubId: club.id, isProduction: deps.isProduction, now: now() });
      log('admin_agreement_sent', { club: club.id, version: sent.label, resent: sent.resent });
      return c.redirect(`/admin/clubs/${club.id}?done=agreement_sent`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return clubPageFor(c, club, { kind: 'error', text: err.message }, 400, undefined, true);
    }
  });
  app.post('/admin/clubs/:id/agreement/accept', async (c) => {
    const club = await findClub(deps.db, c.req.param('id'));
    if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
    const body = await c.req.parseBody();
    try {
      const r = await recordAcceptance(deps.db, {
        clubId: club.id, version: field(body, 'version') ?? '', acceptedOn: field(body, 'acceptedOn') ?? '', acceptedBy: field(body, 'acceptedBy') ?? '', note: field(body, 'note') ?? '', now: now(),
      });
      log('admin_agreement_accepted', { club: club.id, active: r.becameActive });
      return c.redirect(`/admin/clubs/${club.id}?done=${r.becameActive ? 'agreement_accepted_active' : 'agreement_accepted'}`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return clubPageFor(c, club, { kind: 'error', text: err.message }, 400, undefined, true);
    }
  });
  // SCRUM-95: the club's private link. Send makes a new link (earlier ones keep working); Replace stops them all first.
  for (const kind of ['send', 'replace'] as const) {
    app.post(`/admin/clubs/:id/link/${kind}`, async (c) => {
      const club = await findClub(deps.db, c.req.param('id'));
      if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
      try {
        const r = await sendClubLink(deps.db, club.id, { replace: kind === 'replace', now: now() });
        log('admin_club_link', { club: club.id, kind, recipients: r.recipients });
        return c.redirect(`/admin/clubs/${club.id}?done=${kind === 'replace' ? 'link_replaced' : 'link_sent'}`, 303);
      } catch (err) {
        if (!(err instanceof ClubError)) throw err;
        return clubPageFor(c, club, { kind: 'error', text: err.message }, 400, undefined, true);
      }
    });
  }
  app.post('/admin/clubs/:id/batches', async (c) => {
    const club = await findClub(deps.db, c.req.param('id'));
    if (!club) return c.html(notFoundPage(ctx(c), 'No such club.'), 404);
    const body = await c.req.parseBody();
    const count = field(body, 'paddleCount') ?? '';
    // SCRUM-95: the batch's turnaround, fixed once recorded (SCRUM-105's rule for orders).
    const turnaroundField = field(body, 'turnaround');
    const turnaround = turnaroundField === undefined ? TURNAROUND_BUSINESS_DAYS : parseTurnaround(turnaroundField);
    if (turnaround === null) return clubPageFor(c, club, { kind: 'error', text: `The turnaround is a whole number of business days, ${TURNAROUND_MIN} to ${TURNAROUND_MAX}.` }, 400);
    try {
      const batch = await createBatch(deps.db, {
        clubId: club.id,
        collectedOn: field(body, 'collectedOn') ?? '',
        method: field(body, 'method') ?? 'pickup',
        inboundTracking: field(body, 'inboundTracking') ?? null,
        paddleCount: /^\d{1,3}$/.test(count) ? Number(count) : NaN,
        notes: field(body, 'notes') ?? null,
        turnaroundDays: turnaround,
        returnLabel: field(body, 'returnLabel') === 'yes',
        now: now(),
      });
      log('admin_batch_created', { batch: batch.reference, paddles: batch.paddleCount });
      return c.redirect(`/admin/batches/${batch.reference}?done=batch_created`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return clubPageFor(c, club, { kind: 'error', text: err.message }, 400);
    }
  });

  app.get('/admin/batches', async (c) => {
    const all = c.req.query('all') === '1';
    return c.html(batchesPage(ctx(c), await listBatches(deps.db, { open: !all }), all, sydneyDate(now())));
  });
  const batchPageFor = async (c: Context<Env>, reference: string, flash?: Flash, status: 200 | 400 | 409 = 200) => {
    const batch = await findBatch(deps.db, reference);
    if (!batch) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const pays = batch.invoice
      ? {
          payments: await paymentsOfInvoice(deps.db, batch.invoice.id), refunds: await refundsOfInvoice(deps.db, batch.invoice.id), flagged: await flaggedCardPayments(deps.db, batch.invoice.id),
          lines: await invoiceLineStandings(deps.db, batch.invoice.id), writeOffs: await writeOffsOfInvoice(deps.db, batch.invoice.id),
          capacityCents: await writeOffCapacity(deps.db, batch.invoice.id),
        }
      : undefined;
    // SCRUM-116 UAT: "Write off the refunded A$x" opens the write-off form with that amount filled in.
    if (pays && batch.invoice && c.req.query('writeOff') === 'refund') {
      const cents = refundQuestionCents(batch.invoice.balanceCents, pays.refunds);
      // Only for the refunds the question showed; if they have changed, the form opens empty, as usual.
      const ids = parseRefundIds(c.req.query('refunds'));
      if (cents && ids.length && ids.sort().join(',') === undecidedRefundIds(pays.refunds).sort().join(',')) {
        Object.assign(pays, { suggestion: await writeOffSuggestion(deps.db, batch.invoice.id, cents), suggestionRefundIds: ids });
      }
    }
    return c.html(batchPage(ctx(c), batch, sydneyDate(now()), flash, await batchEmails(deps.db, batch.id), pays, await returnPostageFacts(deps.db, batch, now())), status);
  };
  app.get('/admin/batches/:ref', async (c) => batchPageFor(c, c.req.param('ref'), flashOf(c)));
  // SCRUM-102: the club pays before its batch goes back, so a batch is invoiced when re-gritted ...
  app.post('/admin/batches/:ref/invoice', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const body = await c.req.parseBody();
    const unchanged = field(body, 'unchangedCount') ?? '0';
    const allowanceRaw = (field(body, 'postageAllowance') ?? '').replace(/^A?\$/, '').replace(/,/g, '');
    const allowance = allowanceRaw ? parseAmount(allowanceRaw) : undefined;
    // SCRUM-115: the return postage, when the club pays it (empty: the standard price).
    const returnRaw = (field(body, 'returnPostage') ?? '').replace(/^A?\$/, '').replace(/,/g, '');
    const returnCents = returnRaw ? parseAmount(returnRaw) : undefined;
    try {
      const r = await invoiceBatch(
        { db: deps.db, seller, isProduction: deps.isProduction, now: now(), payByCard: deps.paymentsConfigured ?? false },
        {
          reference,
          unchangedCount: /^\d{1,3}$/.test(unchanged) ? Number(unchanged) : NaN,
          postageAllowanceCents: allowanceRaw ? (allowance ?? NaN) : null,
          returnPostageCents: returnRaw ? (returnCents ?? NaN) : null,
          returnPostageReason: field(body, 'returnPostageReason') ?? null,
        },
      );
      log('admin_batch_invoiced', { batch: reference, postageAllowanceCents: r.postageAllowanceCents, returnPostageCents: r.returnPostageCents });
      return c.redirect(`/admin/batches/${reference}?done=batch_invoiced`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  // SCRUM-96: a box the club posted arrived (count, day, turnaround, return label), or is rejected.
  app.post('/admin/batches/:ref/arrived', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const body = await c.req.parseBody();
    const count = field(body, 'paddleCount') ?? '';
    try {
      await confirmArrival(deps.db, {
        reference,
        arrivedOn: field(body, 'arrivedOn') ?? '',
        paddleCount: /^\d{1,3}$/.test(count) ? Number(count) : NaN,
        turnaroundDays: parseTurnaround(field(body, 'turnaround') ?? '') ?? NaN,
        returnLabel: field(body, 'returnLabel') === 'yes',
        now: now(),
      });
      log('admin_box_arrived', { batch: reference });
      return c.redirect(`/admin/batches/${reference}?done=box_arrived`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  app.post('/admin/batches/:ref/reject-box', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const body = await c.req.parseBody();
    try {
      await rejectPostedBox(deps.db, { reference, reason: field(body, 'reason') ?? '', now: now() });
      log('admin_box_rejected', { batch: reference });
      return c.redirect(`/admin/batches/${reference}?done=box_rejected`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  // SCRUM-115: the club's prepaid return label, ticked or cleared while the batch is Collected.
  app.post('/admin/batches/:ref/return-label', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const body = await c.req.parseBody();
    try {
      await setReturnLabel(deps.db, reference, field(body, 'returnLabel') === 'yes', now());
      return c.redirect(`/admin/batches/${reference}?done=return_label`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  // ... and goes back once paid (or at once when every paddle was unchanged and there is nothing to invoice).
  app.post('/admin/batches/:ref/return', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const body = await c.req.parseBody();
    const unchanged = field(body, 'unchangedCount');
    try {
      await returnBatch(
        { db: deps.db, now: now() },
        {
          reference,
          returnedOn: field(body, 'returnedOn') ?? '',
          returnTracking: field(body, 'returnTracking') ?? null,
          ...(unchanged !== undefined ? { unchangedCount: /^\d{1,3}$/.test(unchanged) ? Number(unchanged) : NaN } : {}),
        },
      );
      log('admin_batch_returned', { batch: reference });
      return c.redirect(`/admin/batches/${reference}?done=batch_returned`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  app.post('/admin/batches/:ref/payments', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const body = await c.req.parseBody();
    const amount = parseAmount((field(body, 'amount') ?? '').replace(/^A?\$/, '').replace(/,/g, ''));
    try {
      const { paidInFull } = await recordClubPayment(deps.db, {
        batchReference: reference,
        method: field(body, 'method') ?? '',
        amountCents: amount ?? NaN,
        paidOn: field(body, 'paidOn') ?? '',
        reference: field(body, 'reference') ?? null,
        by: c.get('admin').login,
        now: now(),
      });
      return c.redirect(`/admin/batches/${reference}?done=${paidInFull ? 'payment_paid' : 'payment_recorded'}`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  // SCRUM-116: write off part or all of one or more invoice lines (one reason, one adjustment note).
  app.post('/admin/batches/:ref/write-off', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const body = await c.req.parseBody();
    const amounts = new Map<number, number>();
    for (const [key, value] of Object.entries(body)) {
      const m = /^line(\d{1,3})$/.exec(key);
      if (!m || typeof value !== 'string' || !value.trim()) continue;
      amounts.set(Number(m[1]), parseAmount(value.trim().replace(/^A?\$/, '').replace(/,/g, '')) ?? NaN);
    }
    try {
      await writeOffInvoiceLines(deps.db, {
        batchReference: reference, amounts, reason: field(body, 'reason') ?? '', by: c.get('admin').login, now: now(), seller: deps.seller ?? DEFAULT_SELLER,
        forRefundIds: parseRefundIds(field(body, 'forRefunds')),
      });
      return c.redirect(`/admin/batches/${reference}?done=written_off`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  // SCRUM-116 UAT: a refund left money owing and Attila says the club owes it again (not a concession).
  app.post('/admin/batches/:ref/refunds/owed-again', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    try {
      await markRefundsOwedAgain(deps.db, { batchReference: reference, refundIds: parseRefundIds(field(await c.req.parseBody(), 'refunds')), by: c.get('admin').login, now: now() });
      return c.redirect(`/admin/batches/${reference}?done=owed_again`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  // SCRUM-101: PayID or cash paid back to the club, recorded by hand.
  app.post('/admin/batches/:ref/refunds', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    const body = await c.req.parseBody();
    const amount = parseAmount((field(body, 'amount') ?? '').replace(/^A?\$/, '').replace(/,/g, ''));
    try {
      await recordClubRefund(deps.db, {
        batchReference: reference,
        method: field(body, 'method') ?? '',
        amountCents: amount ?? NaN,
        refundedOn: field(body, 'refundedOn') ?? '',
        reference: field(body, 'reference') ?? null,
        by: c.get('admin').login,
        now: now(),
      });
      return c.redirect(`/admin/batches/${reference}?done=refund_recorded`, 303);
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
  });
  app.post('/admin/batches/:ref/cancel', async (c) => {
    const reference = c.req.param('ref');
    if (!(await findBatch(deps.db, reference))) return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
    try {
      await cancelBatch(deps.db, reference, now());
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
    log('admin_batch_cancelled', { batch: reference });
    return c.redirect(`/admin/batches/${reference}?done=batch_cancelled`, 303);
  });
  app.post('/admin/batches/:ref/notes', async (c) => {
    const reference = c.req.param('ref');
    try {
      if (!(await setBatchNote(deps.db, reference, field(await c.req.parseBody(), 'notes') ?? null, now()))) {
        return c.html(notFoundPage(ctx(c), 'No such batch.'), 404);
      }
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      return batchPageFor(c, reference, { kind: 'error', text: err.message }, 400);
    }
    return c.redirect(`/admin/batches/${reference}?done=batch_noted`, 303);
  });

  app.get('/admin/photos/:id', async (c) => {
    const rel = await photoPath(deps.db, c.req.param('id'));
    const data = rel ? await deps.photos.read(rel) : null;
    if (!data) return c.text('Not found', 404);
    c.header('Content-Type', 'image/jpeg');
    c.header('Content-Disposition', 'inline');
    return c.body(new Uint8Array(data));
  });

  app.notFound((c) => c.text('Not found', 404));
  app.onError((err, c) => {
    logError('admin_request_failed', err, { path: c.req.path });
    return c.text('Sorry, something went wrong. The error is in the service log.', 500);
  });
  return app;
}
