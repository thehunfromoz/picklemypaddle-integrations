/**
 * What the admin pages read (SCRUM-72). Smoke-test orders (SCRUM-68) never appear: they are the
 * staging updater's, and are deleted within a day.
 */
import { paymentsOf, REINSTATABLE, type PaymentRecord } from '../payments/payments.js';
import { unpaidLapsesOn } from '../orders/auto.js';
import type { DiscountKind } from '../orders/rules.js';
import type { TaxTreatment } from '../pricing/terms.js';
import type { Db } from '../db/db.js';
import { addBusinessDays, promiseState, sydneyDate } from '../orders/dates.js';
import type { OrderStatus } from '../orders/model.js';
import type { BatchStatus } from '../clubs/model.js';
import { batchUnder, type ListedBatch } from './order-list.js';
import { promiseOf } from '../orders/queue.js';
import { REVIEW_REMINDER_DAYS } from '../orders/review-reminder.js';
import { CLUB_SETTLED_SQL, CLUB_WRITTEN_OFF_SQL } from '../clubs/balance.js';
import { isSettledByNote } from '../clubs/clubs.js';

/** Statuses that carry a "back in the post by" promise (SCRUM-73). */
const PROMISED: ReadonlySet<OrderStatus> = new Set(['in_queue', 'regritted']);

/** The default list: everything waiting on Attila (AC1). */
export const WAITING: readonly OrderStatus[] = ['submitted', 'questions', 'paid', 'in_queue', 'regritted'];

/** Short names for the admin (the customer's wording lives in STATUS_LABELS). */
export const ADMIN_LABELS: Record<OrderStatus, string> = {
  submitted: 'Submitted',
  questions: 'Questions',
  accepted: 'Accepted',
  paid: 'Paid',
  in_queue: 'In queue',
  regritted: 'Re-gritted',
  posted_back: 'Posted back',
  completed: 'Completed',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
  lapsed: 'Lapsed',
  refunded: 'Refunded',
};

const DAY = 24 * 60 * 60 * 1000;

/** Whole calendar days from one YYYY-MM-DD to another. */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

export interface ListedOrder {
  reference: string;
  /** SCRUM-113: the customer's name, shown and searched on the Orders page. */
  name: string;
  createdAt: Date;
  status: OrderStatus;
  statusChangedAt: Date;
  isTest: boolean;
  paddles: number;
  daysInStatus: number;
  /** Past the 1-business-day reply promise (Submitted and not answered yet). */
  overdue: boolean;
  /** SCRUM-73: In queue or Re-gritted: the promise date, and whether it is close or past. */
  promise: { on: string; state: 'ok' | 'soon' | 'late' } | null;
  /** SCRUM-80: the customer left a review (and whether it may be quoted). */
  reviewed: { mayQuote: boolean } | null;
  /** SCRUM-83: a Stripe payment that wasn't applied: 'late' (after a lapse or withdrawal) or 'other'. */
  paymentProblem: 'late' | 'other' | null;
  /** SCRUM-83: Accepted orders: Sydney days until it lapses unpaid (0 = today). */
  lapsesInDays: number | null;
}

function promiseFor(status: OrderStatus, order: { promise_on: string | null; arrived_on: string | null }, now: Date) {
  const on = PROMISED.has(status) ? promiseOf(order) : null;
  return on ? { on, state: promiseState(on, now) } : null;
}

/** The reply promise: answered by the end of the next business day in Sydney. */
export function replyOverdue(status: OrderStatus, createdAt: Date, now: Date): boolean {
  return status === 'submitted' && sydneyDate(now) > addBusinessDays(sydneyDate(createdAt), 1);
}

export async function listOrders(db: Db, statuses: readonly OrderStatus[], now: Date, opts: { withPaymentProblems?: boolean } = {}): Promise<ListedOrder[]> {
  const { rows } = await db.query<{
    reference: string;
    name: string;
    created_at: Date;
    status: OrderStatus;
    status_changed_at: Date;
    is_test: boolean;
    paddles: number | string;
    arrived_on: string | null;
    promise_on: string | null;
    review_permission: boolean | null;
    payment_problem: string | null;
    accepted_at: Date | null;
  }>(
    `SELECT o.reference, o.name, o.created_at, o.status, o.status_changed_at, o.is_test,
            o.arrived_on::text AS arrived_on, o.promise_on::text AS promise_on,
            (SELECT r.permission FROM reviews r WHERE r.order_id = o.id) AS review_permission,
            (SELECT count(*) FROM paddles p WHERE p.order_id = o.id)::int AS paddles,
            (SELECT min(pm.problem) FROM payments pm WHERE pm.order_id = o.id AND pm.problem IS NOT NULL
               AND pm.refunded_cents < pm.amount_cents) AS payment_problem,
            (SELECT max(h.at) FROM status_history h WHERE h.order_id = o.id AND h.status = 'accepted') AS accepted_at
       FROM orders o
      WHERE NOT o.is_smoke AND (o.status = ANY($1::text[])
        OR ($2::boolean AND EXISTS (SELECT 1 FROM payments pm WHERE pm.order_id = o.id AND pm.problem IS NOT NULL
                                    AND pm.refunded_cents < pm.amount_cents)))
      ORDER BY o.created_at`,
    [statuses, opts.withPaymentProblems ?? false],
  );
  return rows.map((r) => {
    const createdAt = new Date(r.created_at);
    const statusChangedAt = new Date(r.status_changed_at);
    return {
      reference: r.reference,
      name: r.name,
      createdAt,
      status: r.status,
      statusChangedAt,
      isTest: r.is_test,
      paddles: Number(r.paddles),
      daysInStatus: Math.max(0, Math.floor((now.getTime() - statusChangedAt.getTime()) / DAY)),
      overdue: replyOverdue(r.status, createdAt, now),
      promise: promiseFor(r.status, r, now),
      reviewed: r.review_permission === null ? null : { mayQuote: r.review_permission },
      paymentProblem: r.payment_problem === null ? null : REINSTATABLE.has(r.payment_problem) ? 'late' : 'other',
      lapsesInDays:
        r.status === 'accepted' && r.accepted_at
          ? daysBetween(sydneyDate(now), unpaidLapsesOn(sydneyDate(new Date(r.accepted_at))))
          : null,
    };
  });
}

/**
 * SCRUM-113: club batches for the Orders page, under the same status filter as the orders: a batch
 * counts under the closest order status (batchUnder). "Waiting on you" lists batches to re-grit
 * (Collected) and to take back (Paid, not returned yet).
 */
export async function listBatchesForOrders(db: Db, filter: 'waiting' | 'all' | OrderStatus, now: Date): Promise<ListedBatch[]> {
  const { rows } = await db.query<{
    reference: string; club_name: string; is_test: boolean; status: BatchStatus; created_at: Date; status_changed_at: Date;
    paddle_count: number; returned_on: string | null; due_on: string | null; total_cents: number | null; paid_cents: number | null; written_off_cents: number | null;
  }>(
    `SELECT b.reference, c.name AS club_name, c.is_test, b.status, b.created_at, b.status_changed_at, b.paddle_count,
            b.returned_on::text AS returned_on, d.due_on::text AS due_on, d.total_cents,
            ${CLUB_SETTLED_SQL('d')} AS paid_cents, ${CLUB_WRITTEN_OFF_SQL('d')} AS written_off_cents
       FROM batches b JOIN clubs c ON c.id = b.club_id
       LEFT JOIN documents d ON d.batch_id = b.id AND d.kind = 'invoice'`,
  );
  const today = sydneyDate(now);
  return rows
    .map((r) => ({
      reference: r.reference,
      clubName: r.club_name,
      isTest: r.is_test,
      status: r.status,
      createdAt: new Date(r.created_at),
      statusChangedAt: new Date(r.status_changed_at),
      paddles: Number(r.paddle_count),
      returnedOn: r.returned_on,
      awaitingReturn: r.status === 'paid' && r.returned_on === null,
      invoiceOverdue: r.status === 'invoiced' && !!r.due_on && r.due_on < today && Number(r.total_cents ?? 0) - Number(r.paid_cents ?? 0) > 0,
      owing: r.status === 'returned' && r.total_cents !== null && Number(r.total_cents) - Number(r.paid_cents ?? 0) > 0,
      // SCRUM-116 UAT: written off in full with nothing paid reads "Settled".
      settled: r.total_cents !== null && isSettledByNote({ totalCents: Number(r.total_cents), writtenOffCents: Number(r.written_off_cents ?? 0), paidCents: Number(r.paid_cents ?? 0) - Number(r.written_off_cents ?? 0) }),
    }))
    .filter((b) => (filter === 'all' ? true : filter === 'waiting' ? b.status === 'expected' || b.status === 'collected' || b.awaitingReturn : batchUnder(b) === filter));
}

export interface OrderDetail {
  id: string;
  reference: string;
  status: OrderStatus;
  statusChangedAt: Date;
  createdAt: Date;
  isTest: boolean;
  name: string;
  email: string;
  phone: string | null;
  street: string;
  suburb: string;
  state: string;
  postcode: string;
  trackingNumber: string | null;
  arrivedOn: string | null;
  promise: { on: string; state: 'ok' | 'soon' | 'late' } | null;
  crmDealId: string | null;
  paddles: { position: number; brand: string; model: string | null; photos: { id: string; side: 'front' | 'back' }[] }[];
  history: { status: string; at: Date; actor: string | null; note: string | null }[];
  notes: { at: Date; author: string; note: string }[];
  outbox: {
    id: string;
    kind: 'email' | 'crm';
    template: string;
    state: string;
    attempts: number;
    lastError: string | null;
    createdAt: Date;
    doneAt: Date | null;
  }[];
  review: { quote: string; firstName: string; suburb: string; permission: boolean; createdAt: Date } | null;
  /** SCRUM-80: when the one review reminder was queued; null if not (yet). */
  reviewReminderAt: Date | null;
  /** SCRUM-80: when the daily job will send it (posted back + 10 days), while it still can. */
  reviewReminderDue: Date | null;
  /** SCRUM-75: retention. */
  everPaid: boolean;
  amountCents: number | null;
  /** SCRUM-81: how the total was made up, frozen at Accept; null before. */
  price: {
    subtotalCents: number;
    discountCents: number;
    postageCents: number;
    postageQuotedCents: number | null;
    postageOverrideReason: string | null;
    postageDetail: string | null;
    gstCents: number;
    taxTreatment: TaxTreatment;
    termsVersion: string;
  } | null;
  /** SCRUM-82: Stripe payments recorded for the order (normally one). */
  payments: PaymentRecord[];
  /** SCRUM-63: the discount code on the order and what it gives (saved at submit). */
  discount: { code: string; kind: DiscountKind; value: number } | null;
  retainUntil: string | null;
  retainReason: string | null;
  erasedAt: Date | null;
}

export async function loadOrder(db: Db, reference: string, now: Date = new Date()): Promise<OrderDetail | null> {
  const { rows } = await db.query<{
    id: string;
    reference: string;
    status: OrderStatus;
    status_changed_at: Date;
    created_at: Date;
    is_test: boolean;
    is_smoke: boolean;
    name: string;
    email: string;
    phone: string | null;
    street: string;
    suburb: string;
    state: string;
    postcode: string;
    tracking_number: string | null;
    arrived_on: string | null;
    promise_on: string | null;
    crm_deal_id: string | null;
    review_reminder_at: Date | null;
    posted_back_at: Date | null;
    ever_paid: boolean;
    amount_cents: number | null;
    subtotal_cents: number | null;
    discount_cents: number;
    postage_cents: number | null;
    postage_quoted_cents: number | null;
    postage_override_reason: string | null;
    postage_detail: string | null;
    gst_cents: number | null;
    tax_treatment: TaxTreatment | null;
    terms_version: string | null;
    discount_code: string | null;
    discount_kind: DiscountKind | null;
    discount_value: number | null;
    retain_until: string | null;
    retain_reason: string | null;
    erased_at: Date | null;
  }>(
    `SELECT id, reference, status, status_changed_at, created_at, is_test, is_smoke, name, email, phone,
            street, suburb, state, postcode, tracking_number, arrived_on::text AS arrived_on,
            promise_on::text AS promise_on, crm_deal_id, review_reminder_at,
            (SELECT max(h.at) FROM status_history h WHERE h.order_id = orders.id AND h.status = 'posted_back') AS posted_back_at,
            (EXISTS (SELECT 1 FROM status_history h WHERE h.order_id = orders.id AND h.status = 'paid')
              OR EXISTS (SELECT 1 FROM payments pm WHERE pm.order_id = orders.id)) AS ever_paid,
            amount_cents, subtotal_cents, discount_cents, postage_cents, postage_quoted_cents, postage_override_reason,
            postage_detail, gst_cents, tax_treatment, terms_version, discount_code, discount_kind, discount_value,
            retain_until::text AS retain_until, retain_reason, erased_at
       FROM orders WHERE reference = $1`,
    [reference],
  );
  const o = rows[0];
  if (!o || o.is_smoke) return null;

  const [paddles, photos, history, notes, outbox, reviews] = await Promise.all([
    db.query<{ id: string; position: number; brand: string; model: string | null }>(
      'SELECT id, position, brand, model FROM paddles WHERE order_id = $1 ORDER BY position',
      [o.id],
    ),
    db.query<{ id: string; paddle_id: string; side: 'front' | 'back' }>(
      `SELECT ph.id, ph.paddle_id, ph.side FROM photos ph JOIN paddles p ON p.id = ph.paddle_id
        WHERE p.order_id = $1 ORDER BY p.position, ph.side DESC`,
      [o.id],
    ),
    db.query<{ status: string; at: Date; actor: string | null; note: string | null }>(
      'SELECT status, at, actor, note FROM status_history WHERE order_id = $1 ORDER BY at, id',
      [o.id],
    ),
    db.query<{ at: Date; author: string; note: string }>('SELECT at, author, note FROM order_notes WHERE order_id = $1 ORDER BY at, id', [o.id]),
    db.query<{
      id: string;
      kind: 'email' | 'crm';
      template: string;
      state: string;
      attempts: number;
      last_error: string | null;
      created_at: Date;
      done_at: Date | null;
    }>(
      `SELECT id, kind, template, state, attempts, last_error, created_at, done_at FROM outbox
        WHERE order_id = $1 ORDER BY created_at, id`,
      [o.id],
    ),
    db.query<{ quote: string; first_name: string; suburb: string; permission: boolean; created_at: Date }>(
      'SELECT quote, first_name, suburb, permission, created_at FROM reviews WHERE order_id = $1',
      [o.id],
    ),
  ]);

  return {
    id: o.id,
    reference: o.reference,
    status: o.status,
    statusChangedAt: new Date(o.status_changed_at),
    createdAt: new Date(o.created_at),
    isTest: o.is_test,
    name: o.name,
    email: o.email,
    phone: o.phone,
    street: o.street,
    suburb: o.suburb,
    state: o.state,
    postcode: o.postcode,
    trackingNumber: o.tracking_number,
    arrivedOn: o.arrived_on,
    promise: promiseFor(o.status, o, now),
    crmDealId: o.crm_deal_id,
    paddles: paddles.rows.map((p) => ({
      position: p.position,
      brand: p.brand,
      model: p.model,
      photos: photos.rows.filter((ph) => ph.paddle_id === p.id).map((ph) => ({ id: ph.id, side: ph.side })),
    })),
    history: history.rows.map((h) => ({ ...h, at: new Date(h.at) })),
    notes: notes.rows.map((n) => ({ ...n, at: new Date(n.at) })),
    outbox: outbox.rows.map((r) => ({
      id: String(r.id),
      kind: r.kind,
      template: r.template,
      state: r.state,
      attempts: Number(r.attempts),
      lastError: r.last_error,
      createdAt: new Date(r.created_at),
      doneAt: r.done_at ? new Date(r.done_at) : null,
    })),
    review: reviews.rows[0]
      ? {
          quote: reviews.rows[0].quote,
          firstName: reviews.rows[0].first_name,
          suburb: reviews.rows[0].suburb,
          permission: reviews.rows[0].permission,
          createdAt: new Date(reviews.rows[0].created_at),
        }
      : null,
    everPaid: o.ever_paid,
    amountCents: o.amount_cents === null ? null : Number(o.amount_cents),
    price:
      o.subtotal_cents === null || o.postage_cents === null || o.tax_treatment === null
        ? null
        : {
            subtotalCents: Number(o.subtotal_cents),
            discountCents: Number(o.discount_cents),
            postageCents: Number(o.postage_cents),
            postageQuotedCents: o.postage_quoted_cents === null ? null : Number(o.postage_quoted_cents),
            postageOverrideReason: o.postage_override_reason,
            postageDetail: o.postage_detail,
            gstCents: Number(o.gst_cents ?? 0),
            taxTreatment: o.tax_treatment,
            termsVersion: o.terms_version ?? '',
          },
    payments: await paymentsOf(db, o.id),
    discount:
      o.discount_code && o.discount_kind && o.discount_value !== null
        ? { code: o.discount_code, kind: o.discount_kind, value: Number(o.discount_value) }
        : null,
    retainUntil: o.retain_until,
    retainReason: o.retain_reason,
    erasedAt: o.erased_at ? new Date(o.erased_at) : null,
    reviewReminderAt: o.review_reminder_at ? new Date(o.review_reminder_at) : null,
    reviewReminderDue:
      !reviews.rows[0] && !o.review_reminder_at && o.posted_back_at && (o.status === 'posted_back' || o.status === 'completed')
        ? new Date(new Date(o.posted_back_at).getTime() + REVIEW_REMINDER_DAYS * DAY)
        : null,
  };
}

export const MAX_NOTE = 4000;

export async function addNote(db: Db, reference: string, author: string, note: string, now: Date): Promise<boolean> {
  const { rows } = await db.query(
    `INSERT INTO order_notes (order_id, at, author, note)
     SELECT id, $2, $3, $4 FROM orders WHERE reference = $1 AND NOT is_smoke RETURNING id`,
    [reference, now, author, note],
  );
  return rows.length === 1;
}

/** Which order (or club batch, or `club:<id>` for a club's CRM sync, SCRUM-85) an outbox row belongs to, and what kind it is (the retry button). */
export async function outboxRow(db: Db, id: string): Promise<{ kind: 'email' | 'crm'; reference: string } | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const { rows } = await db.query<{ kind: 'email' | 'crm'; reference: string | null }>(
    `SELECT ob.kind, COALESCE(o.reference, b.reference, 'club:' || ob.club_id::text) AS reference
       FROM outbox ob LEFT JOIN orders o ON o.id = ob.order_id LEFT JOIN batches b ON b.id = ob.batch_id WHERE ob.id = $1`,
    [id],
  );
  const r = rows[0];
  return r?.reference ? { kind: r.kind, reference: r.reference } : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function photoPath(db: Db, id: string): Promise<string | null> {
  if (!UUID_RE.test(id)) return null;
  const { rows } = await db.query<{ path: string }>('SELECT path FROM photos WHERE id = $1', [id]);
  return rows[0]?.path ?? null;
}
