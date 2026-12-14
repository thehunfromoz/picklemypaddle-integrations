/**
 * Paying club invoices (SCRUM-85, part 2).
 *
 *  - PayID or cash: Attila records each payment in the admin (amount, date, method, reference).
 *  - Card: "Pay by card" on the invoice's private page makes a Stripe Checkout Session for what is
 *    still owing, the same way as orders (SCRUM-82). The payment is recognised from the Checkout
 *    return, the events poller or (production) the webhook, all through applyClubSession, which is
 *    idempotent on the session id.
 *  - Refunds (SCRUM-101, decided 9 Dec 2026): money paid back reopens the balance. A card refund made
 *    in Stripe arrives as charge.refunded (recordCardRefund, once per newly refunded amount); PayID or
 *    cash paid back is recorded by hand (recordClubRefund). A Paid batch goes back to Invoiced; a
 *    Returned one stays Returned, with the amount owing shown. The invoice itself never changes.
 *  - No part payments (decided 6 Nov 2026: they would only add admin). A payment must be the full
 *    amount owing; the invoice then gets its paid state (once, as the documents trigger allows) and
 *    the batch moves to Paid. Any other amount is refused (by hand) or recorded with a problem (by card).
 */
import type { Db, Queryable } from '../db/db.js';
import { log } from '../log.js';
import { sydneyDate, ISO_DATE_RE } from '../orders/dates.js';
import { hashToken, TOKEN_RE } from '../orders/model.js';
import { feeTaxCents, type CheckoutSession, type FormValue } from '../payments/stripe.js';
import { PaymentError, SESSION_MINUTES, type ApplyOutcome, type PaymentDeps, type PaymentSource } from '../payments/payments.js';
import { CLUB_LINK_DAYS } from '../documents/documents.js';
import { enqueueBatchEmail } from '../email/outbox.js';
import { ClubError } from './clubs.js';
import { CLUB_LINK_OWNS_BATCH } from './model.js';
import { CLUB_SETTLED_SQL } from './balance.js';
import { enqueueClubCrmSync } from '../crm/sync.js';

/** Why a card payment for a club invoice wasn't applied, in words (admin page and Attila's alert). */
export const CLUB_PROBLEMS: Record<string, string> = {
  invoice_paid: 'the invoice was already paid in full',
  invoice_missing: 'there is no such invoice',
  amount_mismatch: 'it was not the full amount owing (or not in AUD)',
};

export type ClubPaymentMethod = 'payid' | 'cash' | 'card';
export const METHOD_LABELS: Record<ClubPaymentMethod, string> = { payid: 'PayID', cash: 'cash', card: 'card' };

export interface ClubPayment {
  id: string;
  method: ClubPaymentMethod;
  amountCents: number;
  paidOn: string;
  reference: string | null;
  recordedBy: string;
  recordedAt: Date;
}

/** The prefix of client_reference_id on a club invoice's Checkout Session. */
export const CLUB_SESSION_PREFIX = 'club-inv-';

const dollars = (cents: number) => `A$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

// ── Reading ───────────────────────────────────────────────────────────────────

export async function paymentsOfInvoice(q: Queryable, documentId: string): Promise<ClubPayment[]> {
  const { rows } = await q.query<{ id: string; method: ClubPaymentMethod; amount_cents: number; paid_on: string; reference: string | null; recorded_by: string; recorded_at: Date }>(
    `SELECT id, method, amount_cents, paid_on::text AS paid_on, reference, recorded_by, recorded_at FROM club_payments WHERE document_id = $1 ORDER BY paid_on, id`,
    [documentId],
  );
  return rows.map((r) => ({
    id: String(r.id), method: r.method, amountCents: Number(r.amount_cents), paidOn: r.paid_on, reference: r.reference, recordedBy: r.recorded_by, recordedAt: new Date(r.recorded_at),
  }));
}

export interface ClubRefund {
  id: string;
  method: ClubPaymentMethod;
  amountCents: number;
  refundedOn: string;
  reference: string | null;
  recordedBy: string;
  recordedAt: Date;
  /** SCRUM-116 UAT: what Attila decided about money owing after this refund (null: not asked yet, or undecided). */
  decision: 'written_off' | 'owed_again' | null;
}

/** Money paid back against a club invoice, oldest first (SCRUM-101). */
export async function refundsOfInvoice(q: Queryable, documentId: string): Promise<ClubRefund[]> {
  const { rows } = await q.query<{ id: string; method: ClubPaymentMethod; amount_cents: number; refunded_on: string; reference: string | null; recorded_by: string; recorded_at: Date; decision: 'written_off' | 'owed_again' | null }>(
    `SELECT r.id, r.method, r.amount_cents, r.refunded_on::text AS refunded_on, r.reference, r.recorded_by, r.recorded_at, o.decision
       FROM club_refunds r LEFT JOIN club_refund_decisions o ON o.refund_id = r.id
      WHERE r.document_id = $1 ORDER BY r.refunded_on, r.id`,
    [documentId],
  );
  return rows.map((r) => ({
    id: String(r.id), method: r.method, amountCents: Number(r.amount_cents), refundedOn: r.refunded_on, reference: r.reference, recordedBy: r.recorded_by, recordedAt: new Date(r.recorded_at),
    decision: r.decision ?? null,
  }));
}

/**
 * SCRUM-116 UAT (10 Dec 2026): money is owing only because of refunds Attila hasn't decided on yet. He
 * either writes the amount off (a concession: the write-off form, pre-filled) or says the club owes it
 * again. This is that amount: what is owing, up to the undecided refunds. 0: no question.
 */
export function refundQuestionCents(balanceCents: number, refunds: Pick<ClubRefund, 'amountCents' | 'decision'>[]): number {
  const undecided = refunds.filter((r) => !r.decision).reduce((n, r) => n + r.amountCents, 0);
  return balanceCents > 0 && undecided > 0 ? Math.min(balanceCents, undecided) : 0;
}

/** The undecided refunds the question is about, as the page shows them (its forms send these ids back). */
export const undecidedRefundIds = (refunds: Pick<ClubRefund, 'id' | 'decision'>[]): string[] => refunds.filter((r) => !r.decision).map((r) => r.id);

/** Parses the refund ids a form sent back ("12,15"); anything else is no ids. */
export const parseRefundIds = (raw: string | undefined): string[] => (raw && /^\d{1,18}(,\d{1,18}){0,99}$/.test(raw) ? raw.split(',') : []);

/**
 * Records Attila's decision on exactly the refunds the page asked about. If the undecided refunds have
 * changed since (a card refund arrived meanwhile), nothing is recorded: he looks again. Call inside the
 * transaction that holds the batch row (the write-off, or markRefundsOwedAgain).
 */
export async function decideRefunds(
  q: Queryable,
  args: { documentId: string; refundIds: string[]; decision: 'written_off' | 'owed_again'; noteId?: string; by: string; now: Date },
): Promise<void> {
  const undecided = undecidedRefundIds(await refundsOfInvoice(q, args.documentId));
  const asked = [...new Set(args.refundIds)].sort();
  if (!asked.length || asked.join(',') !== [...undecided].sort().join(',')) {
    throw new ClubError('refunds_changed', 'The refunds on this invoice have changed since the page was loaded (another may have come in). Look at the batch page again.');
  }
  for (const id of asked) {
    await q.query(
      `INSERT INTO club_refund_decisions (refund_id, decision, note_id, decided_at, decided_by) VALUES ($1, $2, $3, $4, $5)`,
      [id, args.decision, args.noteId ?? null, args.now, args.by],
    );
  }
  log('club_refund_decided', { decision: args.decision, refunds: asked.length });
}

/** "The club owes this again", for the refunds the page asked about, so the batch page stops asking. */
export async function markRefundsOwedAgain(db: Db, args: { batchReference: string; refundIds: string[]; by: string; now: Date }): Promise<number> {
  return db.tx(async (q) => {
    const { rows } = await q.query<{ document_id: string }>(
      `SELECT d.id AS document_id FROM batches b JOIN documents d ON d.batch_id = b.id AND d.kind = 'invoice' WHERE b.reference = $1 FOR UPDATE OF b`,
      [args.batchReference],
    );
    const doc = rows[0];
    if (!doc) throw new ClubError('no_invoice', 'This batch has no invoice.');
    const { balanceCents } = await invoiceBalance(q, doc.document_id);
    if (refundQuestionCents(balanceCents, await refundsOfInvoice(q, doc.document_id)) === 0) {
      throw new ClubError('nothing_to_decide', 'Nothing is owing because of a refund, so there is nothing to decide.');
    }
    await decideRefunds(q, { documentId: doc.document_id, refundIds: args.refundIds, decision: 'owed_again', by: args.by, now: args.now });
    return args.refundIds.length;
  });
}


/**
 * What is still owing on a club invoice: the total less what the club has settled (payments less
 * refunds; see balance.ts). Negative when the club has paid too much and is owed money back.
 */
export async function invoiceBalance(q: Queryable, documentId: string): Promise<{ totalCents: number; settledCents: number; balanceCents: number }> {
  const { rows } = await q.query<{ total: number; settled: number }>(
    `SELECT d.total_cents AS total, ${CLUB_SETTLED_SQL('d')} AS settled FROM documents d WHERE d.id = $1`,
    [documentId],
  );
  const r = rows[0];
  if (!r) throw new ClubError('no_invoice', 'No such invoice.');
  const totalCents = Number(r.total);
  const settledCents = Number(r.settled);
  return { totalCents, settledCents, balanceCents: totalCents - settledCents };
}

/** Money received and not paid back: the most a new refund can be. */
async function netReceived(q: Queryable, documentId: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    `SELECT ((SELECT COALESCE(sum(amount_cents), 0) FROM club_payments WHERE document_id = $1) - (SELECT COALESCE(sum(amount_cents), 0) FROM club_refunds WHERE document_id = $1))::int AS n`,
    [documentId],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * SCRUM-101: after a refund, a batch with money owing again that was Paid (not back yet) goes back
 * to Invoiced. A Returned batch stays Returned: its paddles really are back with the club.
 */
async function reopen(q: Queryable, documentId: string, batchId: string, now: Date): Promise<'invoiced' | 'returned' | null> {
  const { balanceCents } = await invoiceBalance(q, documentId);
  if (balanceCents <= 0) return null;
  const { rows } = await q.query<{ club_id: string }>(
    `UPDATE batches SET status = 'invoiced', status_changed_at = $2, updated_at = $2 WHERE id = $1 AND status = 'paid' AND returned_on IS NULL RETURNING club_id`,
    [batchId, now],
  );
  if (rows[0]) {
    await enqueueClubCrmSync(q, rows[0].club_id, now);
    return 'invoiced';
  }
  // A batch paid after it came back (the flow before SCRUM-102 kept its return date and is Paid): it is
  // back with the club, so it is Returned like any other, which every list and form handles.
  const { rows: legacy } = await q.query<{ club_id: string }>(
    `UPDATE batches SET status = 'returned', status_changed_at = $2, updated_at = $2 WHERE id = $1 AND status = 'paid' AND returned_on IS NOT NULL RETURNING club_id`,
    [batchId, now],
  );
  if (legacy[0]) {
    await enqueueClubCrmSync(q, legacy[0].club_id, now);
    return 'returned';
  }
  const { rows: b } = await q.query<{ status: string; club_id: string }>('SELECT status, club_id FROM batches WHERE id = $1', [batchId]);
  if (b[0]?.status === 'returned') {
    await enqueueClubCrmSync(q, b[0].club_id, now);
    return 'returned';
  }
  return null;
}

/** How the paid state reads on the invoice: "PayID", "card", e.g. "PayID and card", or with an adjustment note (SCRUM-116). */
function methodWords(methods: string[]): string {
  const unique = [...new Set(methods)];
  return unique.length <= 1 ? unique[0] ?? 'payment' : `${unique.slice(0, -1).join(', ')} and ${unique[unique.length - 1]}`;
}

/**
 * Once the payments and adjustment notes (SCRUM-116) cover the total: the invoice's paid state (set
 * once) and the batch to Paid. An invoice written off in full with nothing paid is settled by its note.
 */
export async function settleInvoice(q: Queryable, documentId: string, batchId: string, now: Date): Promise<boolean> {
  const { balanceCents } = await invoiceBalance(q, documentId);
  if (balanceCents > 0) return false;
  const pays = await paymentsOfInvoice(q, documentId);
  const { rows: notes } = await q.query<{ issued_on: string }>(`SELECT issued_on::text AS issued_on FROM documents WHERE refers_to = $1 AND kind = 'credit_note'`, [documentId]);
  const days = [...pays.map((p) => p.paidOn), ...notes.map((n) => n.issued_on)];
  const lastDay = days.reduce((d, x) => (x > d ? x : d), days[0] ?? sydneyDate(now));
  const methods = [...pays.map((p) => METHOD_LABELS[p.method]), ...(notes.length ? ['adjustment note'] : [])];
  await q.query(`UPDATE documents SET paid_on = $2::date, paid_method = $3 WHERE id = $1 AND paid_on IS NULL`, [documentId, lastDay, methodWords(methods)]);
  const { rows } = await q.query<{ club_id: string }>(
    `UPDATE batches SET status = 'paid', status_changed_at = $2, updated_at = $2 WHERE id = $1 AND status = 'invoiced' RETURNING club_id`,
    [batchId, now],
  );
  if (rows[0]) await enqueueClubCrmSync(q, rows[0].club_id, now);
  else {
    // SCRUM-101: a Returned batch settled again after a refund stays Returned; HubSpot's deal goes back to paid.
    const { rows: back } = await q.query<{ club_id: string }>(`SELECT club_id FROM batches WHERE id = $1 AND status = 'returned'`, [batchId]);
    if (back[0]) await enqueueClubCrmSync(q, back[0].club_id, now);
  }
  return true;
}

// ── PayID and cash, by hand ───────────────────────────────────────────────────

export const MAX_PAYMENT_REFERENCE = 100;

/**
 * Records a PayID or cash payment against a batch's invoice (SCRUM-85 AC5). Payment is in
 * full: any other amount than what is owing is refused. Returns whether the invoice is now paid in full.
 */
export async function recordClubPayment(
  db: Db,
  args: { batchReference: string; method: string; amountCents: number; paidOn: string; reference: string | null; by: string; now: Date },
): Promise<{ paidInFull: boolean; balanceCents: number }> {
  if (args.method !== 'payid' && args.method !== 'cash') throw new ClubError('bad_method', 'Choose PayID or cash (card payments come in from Stripe by themselves).');
  if (!Number.isInteger(args.amountCents) || args.amountCents < 1) throw new ClubError('bad_amount', 'Give the amount received, like 270 or 270.50.');
  const parsed = new Date(`${args.paidOn}T00:00:00Z`);
  // 2026-13-01 matches the pattern but isn't a date: Date gives NaN and toISOString() would throw.
  if (!ISO_DATE_RE.test(args.paidOn) || Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(args.paidOn)) throw new ClubError('bad_date', 'Give the date it was received.');
  if (args.paidOn > sydneyDate(args.now)) throw new ClubError('future_date', 'The date received can’t be in the future.');
  const reference = (args.reference ?? '').trim();
  if (reference.length > MAX_PAYMENT_REFERENCE) throw new ClubError('bad_reference', `The reference can be up to ${MAX_PAYMENT_REFERENCE} characters.`);
  return db.tx(async (q) => {
    const { rows } = await q.query<{ batch_id: string; document_id: string | null; status: string; collected_on: string }>(
      `SELECT b.id AS batch_id, d.id AS document_id, b.status, b.collected_on::text AS collected_on
         FROM batches b LEFT JOIN documents d ON d.batch_id = b.id AND d.kind = 'invoice'
        WHERE b.reference = $1 FOR UPDATE OF b`,
      [args.batchReference],
    );
    const b = rows[0];
    if (!b) throw new ClubError('no_batch', 'No such batch.');
    // SCRUM-101: a returned batch can owe money again after a refund.
    if (!b.document_id || (b.status !== 'invoiced' && b.status !== 'returned')) throw new ClubError('not_owing', 'Only an invoiced batch that isn’t paid yet can take a payment.');
    if (args.paidOn < b.collected_on) throw new ClubError('bad_date', 'The date received can’t be before the batch was collected.');
    const { balanceCents } = await invoiceBalance(q, b.document_id);
    if (balanceCents <= 0) throw new ClubError('not_owing', 'Nothing is owing on this invoice.');
    if (args.amountCents !== balanceCents) throw new ClubError('not_full', `Payment is in full for each invoice, so the amount must be ${dollars(balanceCents)}. Part payments aren’t accepted.`);
    await q.query(
      `INSERT INTO club_payments (document_id, method, amount_cents, paid_on, reference, recorded_at, recorded_by) VALUES ($1, $2, $3, $4::date, $5, $6, $7)`,
      [b.document_id, args.method, args.amountCents, args.paidOn, reference || null, args.now, args.by],
    );
    const paidInFull = await settleInvoice(q, b.document_id, b.batch_id, args.now);
    log('club_payment_recorded', { batch: args.batchReference, method: args.method, paidInFull });
    return { paidInFull, balanceCents: balanceCents - args.amountCents };
  });
}

// ── Refunds (SCRUM-101) ───────────────────────────────────────────────────────

/** What a refund did, in words for Attila's alert and the admin page. */
function refundOutcome(balanceCents: number, moved: 'invoiced' | 'returned' | null): string {
  if (balanceCents <= 0) return balanceCents < 0 ? `The club has still paid ${dollars(-balanceCents)} more than the invoice.` : 'The invoice is still settled in full.';
  return moved === 'invoiced'
    ? `The invoice now has ${dollars(balanceCents)} owing, and the batch is back to Invoiced.`
    : moved === 'returned'
      ? `The invoice now has ${dollars(balanceCents)} owing. The batch stays Returned.`
      : `The invoice now has ${dollars(balanceCents)} owing.`;
}

/**
 * Records PayID or cash paid back to a club against a batch's invoice (SCRUM-101 decision 4). Up to
 * what was received and not already paid back. Returns the new balance (negative: still overpaid).
 */
export async function recordClubRefund(
  db: Db,
  args: { batchReference: string; method: string; amountCents: number; refundedOn: string; reference: string | null; by: string; now: Date },
): Promise<{ balanceCents: number; outcome: string }> {
  if (args.method !== 'payid' && args.method !== 'cash') throw new ClubError('bad_method', 'Choose PayID or cash (card refunds are made in the Stripe dashboard and come in by themselves).');
  if (!Number.isInteger(args.amountCents) || args.amountCents < 1) throw new ClubError('bad_amount', 'Give the amount paid back, like 20 or 20.50.');
  const parsed = new Date(`${args.refundedOn}T00:00:00Z`);
  if (!ISO_DATE_RE.test(args.refundedOn) || Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(args.refundedOn)) throw new ClubError('bad_date', 'Give the date it was paid back.');
  if (args.refundedOn > sydneyDate(args.now)) throw new ClubError('future_date', 'The date paid back can’t be in the future.');
  const reference = (args.reference ?? '').trim();
  if (reference.length > MAX_PAYMENT_REFERENCE) throw new ClubError('bad_reference', `The reference can be up to ${MAX_PAYMENT_REFERENCE} characters.`);
  return db.tx(async (q) => {
    const { rows } = await q.query<{ batch_id: string; document_id: string | null; issued_on: string | null }>(
      `SELECT b.id AS batch_id, d.id AS document_id, d.issued_on::text AS issued_on
         FROM batches b LEFT JOIN documents d ON d.batch_id = b.id AND d.kind = 'invoice'
        WHERE b.reference = $1 FOR UPDATE OF b`,
      [args.batchReference],
    );
    const b = rows[0];
    if (!b) throw new ClubError('no_batch', 'No such batch.');
    if (!b.document_id || !b.issued_on) throw new ClubError('no_invoice', 'This batch has no invoice, so nothing was paid to give back.');
    if (args.refundedOn < b.issued_on) throw new ClubError('bad_date', 'The date paid back can’t be before the invoice was issued.');
    const received = await netReceived(q, b.document_id);
    if (received <= 0) throw new ClubError('nothing_paid', 'Nothing has been received on this invoice (or it has all been paid back already).');
    if (args.amountCents > received) throw new ClubError('too_much', `At most ${dollars(received)} can be paid back: that is what was received and not already paid back.`);
    await q.query(
      `INSERT INTO club_refunds (document_id, method, amount_cents, refunded_on, reference, recorded_at, recorded_by) VALUES ($1, $2, $3, $4::date, $5, $6, $7)`,
      [b.document_id, args.method, args.amountCents, args.refundedOn, reference || null, args.now, args.by],
    );
    const moved = await reopen(q, b.document_id, b.batch_id, args.now);
    const { balanceCents } = await invoiceBalance(q, b.document_id);
    log('club_refund_recorded', { batch: args.batchReference, method: args.method, reopened: moved });
    return { balanceCents, outcome: refundOutcome(balanceCents, moved) };
  });
}

/**
 * A card refund made in Stripe on an applied club card payment: from recordRefund (charge.refunded),
 * or from applyClubSession when the charge was already refunded before the payment was applied. What
 * is new is Stripe's refunded total less the card refunds already recorded for this payment, so each
 * amount is recorded once whichever of the webhook, poller or return brings it, and a refund that
 * fails and is made again isn't counted twice. The batch is locked like a payment's. Reopens the
 * balance and tells Attila what was done; a refunded total lower than recorded is only reported.
 */
export async function recordCardRefund(
  q: Queryable,
  args: { paymentId: string; documentId: string; paymentIntentId: string | null; totalRefundedCents: number; full: boolean; now: Date; movedAt?: Date },
): Promise<void> {
  const { rows } = await q.query<{ batch_id: string }>(
    `SELECT b.id AS batch_id FROM documents d JOIN batches b ON b.id = d.batch_id WHERE d.id = $1 AND d.kind = 'invoice' FOR UPDATE OF b`,
    [args.documentId],
  );
  const batchId = rows[0]?.batch_id;
  if (!batchId) return;
  const { rows: ledger } = await q.query<{ n: number }>(`SELECT COALESCE(sum(amount_cents), 0)::int AS n FROM club_refunds WHERE payment_id = $1`, [args.paymentId]);
  const recorded = Number(ledger[0]?.n ?? 0);
  const added = args.totalRefundedCents - recorded;
  if (added === 0) return; // already recorded (a refund that failed and was made again, or seen twice)
  if (added > 0) {
    await q.query(
      `INSERT INTO club_refunds (document_id, method, amount_cents, refunded_on, reference, payment_id, recorded_at, recorded_by) VALUES ($1, 'card', $2, $3::date, $4, $5, $6, 'stripe')`,
      [args.documentId, added, sydneyDate(args.movedAt ?? args.now), args.paymentIntentId, args.paymentId, args.now],
    );
  }
  const moved = added > 0 ? await reopen(q, args.documentId, batchId, args.now) : null;
  const { balanceCents } = await invoiceBalance(q, args.documentId);
  const what = added > 0
    ? `${dollars(added)} was refunded${args.full ? ' (the payment is now refunded in full)' : ''}. ${refundOutcome(balanceCents, moved)}`
    // Stripe's refunded total is below what was recorded (a refund failed or was reversed): nothing is changed here.
    : `Stripe now shows ${dollars(args.totalRefundedCents)} refunded on this payment, less than the ${dollars(recorded)} recorded here (a refund failed or was reversed). Nothing was changed: check the balance by hand, and if the club has paid it, record it as a payment.`;
  await enqueueBatchEmail(q, batchId, 'alert_payment', args.now, { problem: what, refund: true, ...(added < 0 ? { refundCheck: true } : {}) });
  log('club_card_refund_recorded', { added, reopened: moved });
}

// ── Card, through Stripe Checkout ─────────────────────────────────────────────

interface PayableInvoice {
  id: string;
  number: string;
  batchId: string;
  batchReference: string;
  billingEmail: string;
}

/** The club invoice a private link opens (the same rule as viewing it), with what Checkout needs. */
export async function invoiceForToken(q: Queryable, token: unknown, number: unknown, now: Date): Promise<PayableInvoice | null> {
  if (typeof token !== 'string' || !TOKEN_RE.test(token) || typeof number !== 'string' || !/^PMP-INV-\d{4,}$/.test(number)) return null;
  const { rows } = await q.query<{ id: string; number: string; batch_id: string; reference: string; billing_email: string }>(
    `SELECT d.id, d.number, b.id AS batch_id, b.reference, c.billing_email
       FROM documents d JOIN batches b ON b.id = d.batch_id JOIN clubs c ON c.id = b.club_id
      WHERE d.number = $3 AND d.kind = 'invoice'
        AND (EXISTS (SELECT 1 FROM document_tokens t WHERE t.document_id = d.id AND t.token_hash = $1 AND t.revoked_at IS NULL AND t.created_at > $2)
             OR ${CLUB_LINK_OWNS_BATCH('$1')})`,
    [hashToken(token), new Date(now.getTime() - CLUB_LINK_DAYS * 86_400_000), number],
  );
  const r = rows[0];
  return r ? { id: String(r.id), number: r.number, batchId: r.batch_id, batchReference: r.reference, billingEmail: r.billing_email } : null;
}

export function clubCheckoutParams(
  inv: PayableInvoice & { balanceCents: number },
  urls: { success: string; cancel: string },
  now: Date,
): Record<string, FormValue> {
  return {
    mode: 'payment',
    client_reference_id: `${CLUB_SESSION_PREFIX}${inv.id}`,
    customer_email: inv.billingEmail,
    line_items: [{ quantity: 1, price_data: { currency: 'aud', unit_amount: inv.balanceCents, product_data: { name: `Club invoice ${inv.number} (batch ${inv.batchReference})` } } }],
    metadata: { invoice: inv.number, batch: inv.batchReference },
    payment_intent_data: { description: `PickleMyPaddle ${inv.number}`, metadata: { invoice: inv.number, batch: inv.batchReference } },
    success_url: urls.success,
    cancel_url: urls.cancel,
    submit_type: 'pay',
    expires_at: Math.floor(now.getTime() / 1000) + SESSION_MINUTES * 60,
  };
}

/**
 * Pay by card: a fresh Checkout Session for what is still owing on the invoice. Earlier open
 * sessions are expired first (one completed meanwhile is applied instead), so only one can be paid.
 */
export async function startClubPayment(deps: PaymentDeps, inv: PayableInvoice, origin: string): Promise<{ url: string }> {
  const now = deps.now();
  const { rows: open } = await deps.db.query<{ id: string }>('SELECT id FROM stripe_sessions WHERE document_id = $1 AND expired_at IS NULL AND expires_at > $2', [inv.id, now]);
  for (const s of open) {
    try {
      const expired = await deps.stripe.expireCheckoutSession(s.id);
      if (expired.status === 'complete') await applyClubSession(deps, expired, 'return');
    } catch {
      const session = await deps.stripe.getCheckoutSession(s.id).catch(() => null);
      if (session?.status === 'complete' && session.payment_status === 'paid') await applyClubSession(deps, session, 'return');
    }
    await deps.db.query('UPDATE stripe_sessions SET expired_at = $2 WHERE id = $1', [s.id, now]);
  }
  const { balanceCents } = await invoiceBalance(deps.db, inv.id);
  if (balanceCents <= 0) throw new PaymentError(409, 'already_paid', 'This invoice has been paid in full. Thank you!');
  const params = clubCheckoutParams(
    { ...inv, balanceCents },
    { success: `${origin}/club/paid?session_id={CHECKOUT_SESSION_ID}`, cancel: `${origin}/club/invoice?n=${inv.number}&payment=cancelled` },
    now,
  );
  const session = await deps.stripe.createCheckoutSession(params, `pmp-club-pay-${inv.id}-${now.getTime()}`);
  if (!session.url) throw new PaymentError(502, 'no_url', 'We couldn’t start the payment. Please try again in a minute.');
  await deps.db.query(
    'INSERT INTO stripe_sessions (id, document_id, amount_cents, created_at, expires_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING',
    [session.id, inv.id, balanceCents, now, new Date(session.expires_at * 1000)],
  );
  log('club_payment_started', { invoice: inv.number, session: session.id.slice(0, 16) });
  return { url: session.url };
}

/**
 * Applies a completed Checkout Session for a club invoice, once. Any other amount than is owing (or a
 * payment for an invoice already paid) is recorded with a problem and not applied, for Attila to
 * refund in the Stripe dashboard.
 */
export async function applyClubSession(deps: PaymentDeps, session: CheckoutSession, source: PaymentSource): Promise<ApplyOutcome> {
  if (session.mode !== 'payment' || session.payment_status !== 'paid' || !session.payment_intent) return 'not_paid';
  const documentId = session.client_reference_id?.slice(CLUB_SESSION_PREFIX.length) ?? '';
  if (!session.client_reference_id?.startsWith(CLUB_SESSION_PREFIX) || !/^\d{1,18}$/.test(documentId)) return 'not_ours';
  const { rows: seen } = await deps.db.query('SELECT 1 FROM payments WHERE checkout_session_id = $1', [session.id]);
  if (seen.length > 0) return 'already';
  const pi = await deps.stripe.getPaymentIntent(session.payment_intent);
  const charge = pi.latest_charge;
  const paidAt = new Date((charge?.created ?? pi.created) * 1000);
  const now = deps.now();
  return deps.db.tx(async (q) => {
    const { rows } = await q.query<{ batch_id: string; reference: string; status: string }>(
      `SELECT b.id AS batch_id, b.reference, b.status FROM documents d JOIN batches b ON b.id = d.batch_id WHERE d.id = $1 AND d.kind = 'invoice' FOR UPDATE OF b`,
      [documentId],
    );
    const b = rows[0];
    const amount = session.amount_total ?? 0;
    const balance = b ? (await invoiceBalance(q, documentId)).balanceCents : 0;
    const problem = !b ? 'invoice_missing' : session.currency !== 'aud' ? 'amount_mismatch' : balance <= 0 ? 'invoice_paid' : amount !== balance ? 'amount_mismatch' : null;
    const { rows: inserted } = await q.query<{ id: string }>(
      `INSERT INTO payments (document_id, checkout_session_id, payment_intent_id, amount_cents, currency, fee_cents, paid_at, recorded_at, source, livemode, problem, refunded_cents, fee_gst_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (checkout_session_id) DO NOTHING RETURNING id`,
      [b ? documentId : null, session.id, pi.id, amount, session.currency ?? '', charge?.balance_transaction?.fee ?? null, paidAt, now, source, session.livemode, problem, charge?.amount_refunded ?? 0, feeTaxCents(charge?.balance_transaction)],
    );
    if (inserted.length === 0) return 'already';
    if (problem) {
      log('club_payment_flagged', { batch: b?.reference ?? null, problem, source });
      // Attila hears about it (batch reference and admin link only): a batch that is already Paid
      // and returned is off the open list, so the warning on its own page would go unseen.
      if (b) await enqueueBatchEmail(q, b.batch_id, 'alert_payment', now, { problem: CLUB_PROBLEMS[problem] ?? problem });
      return 'flagged';
    }
    await q.query(
      `INSERT INTO club_payments (document_id, method, amount_cents, paid_on, reference, payment_id, recorded_at, recorded_by) VALUES ($1, 'card', $2, $3::date, $4, $5, $6, 'stripe')`,
      [documentId, amount, sydneyDate(paidAt), pi.id, inserted[0]!.id, now],
    );
    await settleInvoice(q, documentId, b!.batch_id, now);
    // Refunded in Stripe before this payment was applied (the refund event found no payment then).
    if ((charge?.amount_refunded ?? 0) > 0) {
      await recordCardRefund(q, {
        paymentId: inserted[0]!.id, documentId, paymentIntentId: pi.id, totalRefundedCents: charge!.amount_refunded, full: charge!.amount_refunded >= amount, now,
      });
    }
    log('club_payment_applied', { batch: b!.reference, source });
    return 'paid';
  });
}

/** Card payments on a batch's invoice that weren't applied (too much, or already paid): for the admin. */
export async function flaggedCardPayments(q: Queryable, documentId: string): Promise<{ paymentIntentId: string | null; amountCents: number; problem: string | null; refundedCents: number; livemode: boolean }[]> {
  // Not applied (a problem), or applied and then refunded in Stripe (no problem, refunded_cents > 0).
  const { rows } = await q.query<{ payment_intent_id: string | null; amount_cents: number; problem: string | null; refunded_cents: number; livemode: boolean }>(
    `SELECT payment_intent_id, amount_cents, problem, refunded_cents, livemode FROM payments WHERE document_id = $1 AND (problem IS NOT NULL OR refunded_cents > 0) ORDER BY paid_at`,
    [documentId],
  );
  return rows.map((r) => ({ paymentIntentId: r.payment_intent_id, amountCents: Number(r.amount_cents), problem: r.problem, refundedCents: Number(r.refunded_cents), livemode: r.livemode }));
}
