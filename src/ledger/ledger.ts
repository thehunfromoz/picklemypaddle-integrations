/**
 * The ledger for the accountant (SCRUM-86): cash basis, one table, entries never edited.
 *
 * Automatic entries are DERIVED from what the service already keeps (Stripe payments, club
 * payments and refunds, credit notes), each under its own `source_key`, so `syncLedger` can run
 * any number of times and writes each once. It also backfills whatever was there before the ledger.
 * The money code doesn't know the ledger exists. Expenses are typed in admin.
 *
 * Signs: money in is positive, money out (refunds, fees, expenses) negative; a reversal is the
 * exact opposite of its entry. Totals are plain sums. net = total − GST.
 *
 * No personal data: an order's reference or a club's name only, so erasure and retention never
 * touch it. There is no foreign key to orders or payments: the ledger outlives them.
 */
import { randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../db/db.js';
import { ISO_DATE_RE, sydneyDate } from '../orders/dates.js';
import { gstIncluded } from '../pricing/terms.js';

export type LedgerKind = 'income' | 'refund' | 'expense' | 'fee';
export type LedgerMethod = 'card' | 'bank' | 'cash';
export const METHOD_LABELS: Record<LedgerMethod, string> = { card: 'Card', bank: 'PayID / bank', cash: 'Cash' };

export const CATEGORY_DIRECT = 'Direct orders';
export const CATEGORY_CLUB = 'Club batches';
export const CATEGORY_FEES = 'Payment fees';
/** The default list (the ticket's); LEDGER_EXPENSE_CATEGORIES replaces it. */
export const DEFAULT_EXPENSE_CATEGORIES: readonly string[] = [
  'Materials (grit, tape)', 'Packaging', 'Postage (outbound)', 'Software and subscriptions', 'Hosting and domains', CATEGORY_FEES, 'Equipment', 'Other',
];

export const MAX_SUPPLIER = 100;
export const MAX_DESCRIPTION = 200;
export const MAX_LOCATION = 200;
export const MAX_REASON = 200;
const MAX_EXPENSE_CENTS = 100_000_000; // A$1,000,000

export interface LedgerTax {
  gstRegisteredFrom: string | null;
}

const registeredOn = (date: string, tax: LedgerTax) => tax.gstRegisteredFrom !== null && date >= tax.gstRegisteredFrom;
/** The GST share of part of a document's total (0 when the document has none). */
const share = (amount: number, gst: number, total: number) => (total > 0 ? Math.round((amount * gst) / total) : 0);
/** 0 stays 0, never −0. */
const neg = (n: number) => (n === 0 ? 0 : -n);

// ── Financial years (1 July to 30 June) ───────────────────────────────────────

/** The year a financial year STARTS in: 30 Jun 2027 is in 2026, 1 Jul 2027 in 2027. */
export function financialYearOf(date: string): number {
  const year = Number(date.slice(0, 4));
  return Number(date.slice(5, 7)) >= 7 ? year : year - 1;
}
export const fyFirstDay = (fy: number) => `${fy}-07-01`;
export const fyLastDay = (fy: number) => `${fy + 1}-06-30`;
/** 2026 → "2026-27". */
export const fyLabel = (fy: number) => `${fy}-${String((fy + 1) % 100).padStart(2, '0')}`;

// ── Writing ───────────────────────────────────────────────────────────────────

interface NewEntry {
  key: string;
  date: string;
  kind: LedgerKind;
  category: string;
  description: string;
  reference: string | null;
  method: LedgerMethod;
  grossCents: number;
  gstCents: number;
  source: string;
  stripeRef?: string | null;
  paymentId?: string | null;
  supplier?: string | null;
  receiptKept?: boolean | null;
  receiptLocation?: string | null;
  reversesId?: string | null;
  reason?: string | null;
  by: string;
}

/** Writes one entry unless its key is already there. Returns its id, or null if it was. */
async function insert(q: Queryable, e: NewEntry, now: Date): Promise<string | null> {
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO ledger_entries (source_key, entry_date, kind, category, description, reference, method, gross_cents, gst_cents,
                                 source, stripe_ref, payment_id, supplier, receipt_kept, receipt_location, reverses_id, reason, entered_by, recorded_at)
     VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT DO NOTHING RETURNING id`,
    [e.key, e.date, e.kind, e.category, e.description, e.reference, e.method, e.grossCents, e.gstCents, e.source, e.stripeRef ?? null,
      e.paymentId ?? null, e.supplier ?? null, e.receiptKept ?? null, e.receiptLocation ?? null, e.reversesId ?? null, e.reason ?? null, e.by, now],
  );
  return rows[0] ? String(rows[0].id) : null;
}

const missing = (prefix: string, column: string) => `NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.source_key = '${prefix}:' || ${column})`;
const bankOrCash = (method: string): LedgerMethod => (method === 'cash' ? 'cash' : method === 'card' ? 'card' : 'bank');

/** Writes every automatic entry that isn't there yet. Safe to run at any time, any number of times. */
export async function syncLedger(db: Db, tax: LedgerTax, now: Date): Promise<number> {
  return db.tx(async (q) => {
    let written = 0;
    const add = async (e: NewEntry) => {
      if (await insert(q, e, now)) written++;
    };

    // Stripe money received: every payment, one flagged and never applied included (it is money in
    // until it is refunded). 'test' is the retired "Mark paid (test)": no money moved.
    const payments = await q.query<{
      id: string; amount_cents: number; fee_cents: number | null; fee_gst_cents: number | null; paid_at: Date; payment_intent_id: string | null;
      checkout_session_id: string; problem: string | null; document_id: string | null; order_ref: string | null; receipt_number: string | null;
      receipt_gst: number | null; invoice_number: string | null; invoice_gst: number | null; invoice_total: number | null;
      batch_ref: string | null; club_name: string | null; has_income: boolean; has_fee: boolean;
    }>(
      `SELECT p.id, p.amount_cents, p.fee_cents, p.fee_gst_cents, p.paid_at, p.payment_intent_id, p.checkout_session_id, p.problem, p.document_id,
              o.reference AS order_ref, r.number AS receipt_number, r.gst_cents AS receipt_gst,
              d.number AS invoice_number, d.gst_cents AS invoice_gst, d.total_cents AS invoice_total, b.reference AS batch_ref, c.name AS club_name,
              NOT ${missing('payment', 'p.id')} AS has_income, NOT ${missing('fee', 'p.id')} AS has_fee
         FROM payments p
         LEFT JOIN orders o ON o.id = p.order_id
         LEFT JOIN documents r ON r.payment_id = p.id AND r.kind = 'receipt'
         LEFT JOIN documents d ON d.id = p.document_id
         LEFT JOIN batches b ON b.id = d.batch_id
         LEFT JOIN clubs c ON c.id = b.club_id
        WHERE p.source <> 'test' AND (${missing('payment', 'p.id')} OR (p.fee_cents IS NOT NULL AND p.fee_cents <> 0 AND ${missing('fee', 'p.id')}))
        ORDER BY p.paid_at, p.id`,
    );
    for (const p of payments.rows) {
      const id = String(p.id);
      const date = sydneyDate(new Date(p.paid_at));
      const club = p.document_id !== null;
      const amount = Number(p.amount_cents);
      const reference = club ? p.batch_ref : p.order_ref;
      const what = club ? `club batch ${p.batch_ref ?? '(unknown)'}${p.club_name ? `, ${p.club_name}` : ''}` : `order ${p.order_ref ?? '(unknown)'}`;
      const stripe = p.payment_intent_id ?? p.checkout_session_id;
      const common = { date, method: 'card' as const, reference, source: stripe, stripeRef: p.payment_intent_id, paymentId: id, by: 'system' };
      if (!p.has_income) {
        const gst = club
          ? share(amount, Number(p.invoice_gst ?? 0), Number(p.invoice_total ?? 0))
          : p.receipt_gst !== null ? Number(p.receipt_gst) : registeredOn(date, tax) ? gstIncluded(amount, 'gst_inclusive') : 0;
        const number = club ? p.invoice_number : p.receipt_number;
        await add({
          ...common, key: `payment:${id}`, kind: 'income', category: club ? CATEGORY_CLUB : CATEGORY_DIRECT,
          description: `Card payment, ${what}${number ? ` (${number})` : ''}${p.problem ? ' (not applied when received)' : ''}`,
          grossCents: amount, gstCents: gst,
        });
      }
      const fee = Number(p.fee_cents ?? 0);
      if (!p.has_fee && fee !== 0) {
        await add({
          ...common, key: `fee:${id}`, kind: 'fee', category: CATEGORY_FEES, description: `Stripe fee, ${what}`,
          grossCents: neg(fee), gstCents: registeredOn(date, tax) ? neg(Number(p.fee_gst_cents ?? 0)) : 0,
        });
      }
    }

    // Club money taken by hand (card payments are Stripe payments, above).
    const manual = await q.query<{
      id: string; method: string; amount_cents: number; paid_on: string; number: string; gst_cents: number; total_cents: number; batch_ref: string; club_name: string;
    }>(
      `SELECT cp.id, cp.method, cp.amount_cents, cp.paid_on::text AS paid_on, d.number, d.gst_cents, d.total_cents, b.reference AS batch_ref, c.name AS club_name
         FROM club_payments cp JOIN documents d ON d.id = cp.document_id JOIN batches b ON b.id = d.batch_id JOIN clubs c ON c.id = b.club_id
        WHERE cp.method <> 'card' AND ${missing('club_payment', 'cp.id')} ORDER BY cp.paid_on, cp.id`,
    );
    for (const p of manual.rows) {
      const amount = Number(p.amount_cents);
      await add({
        key: `club_payment:${p.id}`, date: p.paid_on, kind: 'income', category: CATEGORY_CLUB, method: bankOrCash(p.method),
        description: `Club payment, batch ${p.batch_ref}, ${p.club_name} (${p.number})`, reference: p.batch_ref,
        grossCents: amount, gstCents: share(amount, Number(p.gst_cents), Number(p.total_cents)), source: p.number, by: 'system',
      });
    }

    // Money given back to clubs, card or by hand: one row each already.
    const clubRefunds = await q.query<{
      id: string; method: string; amount_cents: number; refunded_on: string; reference: string | null; payment_id: string | null;
      number: string; gst_cents: number; total_cents: number; batch_ref: string; club_name: string;
    }>(
      `SELECT r.id, r.method, r.amount_cents, r.refunded_on::text AS refunded_on, r.reference, r.payment_id,
              d.number, d.gst_cents, d.total_cents, b.reference AS batch_ref, c.name AS club_name
         FROM club_refunds r JOIN documents d ON d.id = r.document_id JOIN batches b ON b.id = d.batch_id JOIN clubs c ON c.id = b.club_id
        WHERE ${missing('club_refund', 'r.id')} ORDER BY r.refunded_on, r.id`,
    );
    for (const r of clubRefunds.rows) {
      const amount = Number(r.amount_cents);
      const card = r.method === 'card';
      await add({
        key: `club_refund:${r.id}`, date: r.refunded_on, kind: 'refund', category: CATEGORY_CLUB, method: bankOrCash(r.method),
        description: `Refund to club, batch ${r.batch_ref}, ${r.club_name} (${r.number})`, reference: r.batch_ref,
        grossCents: neg(amount), gstCents: neg(share(amount, Number(r.gst_cents), Number(r.total_cents))),
        source: card && r.reference ? r.reference : r.number, stripeRef: card ? r.reference : null,
        paymentId: r.payment_id === null ? null : String(r.payment_id), by: 'system',
      });
    }

    // A direct order's refunds: each has its credit note, with the amount, GST and day.
    const notes = await q.query<{
      id: string; number: string; refunded_on: string; total_cents: number; gst_cents: number; payment_id: string; payment_intent_id: string | null; order_ref: string | null;
    }>(
      `SELECT n.id, n.number, COALESCE(n.paid_on, n.issued_on)::text AS refunded_on, n.total_cents, n.gst_cents, n.payment_id, p.payment_intent_id, o.reference AS order_ref
         FROM documents n JOIN payments p ON p.id = n.payment_id LEFT JOIN orders o ON o.id = p.order_id
        WHERE n.kind = 'credit_note' AND p.source <> 'test' AND ${missing('credit_note', 'n.id')} ORDER BY n.id`,
    );
    for (const n of notes.rows) {
      await add({
        key: `credit_note:${n.id}`, date: n.refunded_on, kind: 'refund', category: CATEGORY_DIRECT, method: 'card',
        description: `Refund, order ${n.order_ref ?? '(unknown)'} (${n.number})`, reference: n.order_ref,
        grossCents: neg(Number(n.total_cents)), gstCents: neg(Number(n.gst_cents)), source: n.number,
        stripeRef: n.payment_intent_id, paymentId: String(n.payment_id), by: 'system',
      });
    }

    // Refunds no credit note covers: of a payment flagged and never applied, or made before the
    // payment was applied. What Stripe says has been refunded, less the credit notes and less what
    // was booked here before. The credit notes are read from their documents, in the same statement
    // as the total, so a refund arriving while this runs can't be booked twice.
    const bare = await q.query<{
      id: string; refunded_cents: number; noted: number; recorded: number; when: Date; payment_intent_id: string | null; checkout_session_id: string;
      document_id: string | null; problem: string | null; income_gross: number; income_gst: number; reference: string | null;
    }>(
      `SELECT p.id, p.refunded_cents, COALESCE(p.refunded_at, p.paid_at) AS when, p.payment_intent_id, p.checkout_session_id, p.document_id, p.problem,
              COALESCE((SELECT sum(n.total_cents) FROM documents n WHERE n.payment_id = p.id AND n.kind = 'credit_note'), 0)::int AS noted,
              COALESCE((SELECT -sum(l.gross_cents) FROM ledger_entries l WHERE l.payment_id = p.id AND l.source_key LIKE 'refund:%'), 0)::int AS recorded,
              i.gross_cents AS income_gross, i.gst_cents AS income_gst, i.reference
         FROM payments p JOIN ledger_entries i ON i.source_key = 'payment:' || p.id
        WHERE p.source <> 'test' AND p.refunded_cents > 0 AND NOT (p.document_id IS NOT NULL AND p.problem IS NULL)`,
    );
    for (const p of bare.rows) {
      const added = Number(p.refunded_cents) - Number(p.noted) - Number(p.recorded);
      if (added <= 0) continue;
      await add({
        key: `refund:${p.id}:${p.refunded_cents}`, date: sydneyDate(new Date(p.when)), kind: 'refund',
        category: p.document_id !== null ? CATEGORY_CLUB : CATEGORY_DIRECT, method: 'card',
        description: `Refund of a card payment${p.problem ? ' that wasn’t applied' : ''}${p.reference ? `, ${p.reference}` : ''}`, reference: p.reference,
        grossCents: neg(added), gstCents: neg(share(added, Number(p.income_gst), Number(p.income_gross))),
        source: p.payment_intent_id ?? p.checkout_session_id, stripeRef: p.payment_intent_id, paymentId: String(p.id), by: 'system',
      });
    }
    return written;
  });
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

export interface ExpenseInput {
  date: string;
  supplier: string;
  category: string;
  description: string;
  amountCents: number | undefined;
  gstCents: number | undefined;
  method: string;
  receiptKept: boolean;
  receiptLocation: string;
  /** Only to clear a line on the Stripe check (Stripe's own charges): its txn_… id. */
  stripeId?: string;
}

const realDate = (s: string) => ISO_DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

export async function addExpense(
  db: Db,
  input: ExpenseInput,
  opts: { categories: readonly string[]; tax: LedgerTax; by: string; now: Date },
): Promise<string> {
  const supplier = input.supplier.replace(/\0/g, '').trim();
  const description = input.description.replace(/\0/g, '').trim();
  const location = input.receiptLocation.replace(/\0/g, '').trim();
  const { amountCents: amount, gstCents: gst = 0 } = input;
  if (!realDate(input.date) || input.date < '2020-01-01') throw new LedgerError('Enter the date it was paid.');
  if (input.date > sydneyDate(opts.now)) throw new LedgerError('The date can’t be in the future: the ledger records money already paid.');
  if (!supplier || supplier.length > MAX_SUPPLIER) throw new LedgerError(`Enter the supplier (up to ${MAX_SUPPLIER} characters).`);
  if (!opts.categories.includes(input.category)) throw new LedgerError('Choose a category.');
  if (description.length > MAX_DESCRIPTION) throw new LedgerError(`“What it was” is up to ${MAX_DESCRIPTION} characters.`);
  if (location.length > MAX_LOCATION) throw new LedgerError(`“Where it’s kept” is up to ${MAX_LOCATION} characters.`);
  if (amount === undefined || !Number.isInteger(amount) || amount <= 0 || amount > MAX_EXPENSE_CENTS) throw new LedgerError('Enter the amount paid, like 24.50.');
  if (!Number.isInteger(gst) || gst < 0 || gst > amount) throw new LedgerError('The GST can’t be more than the amount.');
  if (gst > 0 && !registeredOn(input.date, opts.tax)) throw new LedgerError('GST paid is 0 for a date before we are registered for GST.');
  if (input.method !== 'card' && input.method !== 'bank' && input.method !== 'cash') throw new LedgerError('Choose how it was paid.');
  const stripeId = input.stripeId?.trim() || null;
  if (stripeId && !/^txn_[A-Za-z0-9_]{1,100}$/.test(stripeId)) throw new LedgerError('The Stripe id starts with txn_: copy it from the Stripe check.');
  const id = await insert(db, {
    key: `manual:${randomUUID()}`, date: input.date, kind: 'expense', category: input.category, description: description || `${input.category}: ${supplier}`,
    reference: null, method: input.method, grossCents: -amount, gstCents: neg(gst), source: 'manual', supplier,
    receiptKept: input.receiptKept, receiptLocation: location || null, stripeRef: stripeId, by: opts.by,
  }, opts.now);
  return id!;
}

/** Cancels an entry with its exact opposite, dated today, so a year already sent to the accountant doesn't change. */
export async function reverseEntry(db: Db, args: { id: string; reason: string; by: string; now: Date }): Promise<string> {
  const reason = args.reason.replace(/\0/g, '').trim();
  if (!reason || reason.length > MAX_REASON) throw new LedgerError(`Give a reason (up to ${MAX_REASON} characters).`);
  return db.tx(async (q) => {
    const e = await findEntry(q, args.id);
    if (!e) throw new LedgerError('No such entry.');
    if (e.reversesId) throw new LedgerError('A reversal can’t be reversed: enter it again instead.');
    const id = await insert(q, {
      key: `reversal:${e.id}`, date: sydneyDate(args.now), kind: e.kind, category: e.category, description: `Reversal of entry ${e.id}: ${e.description}`,
      reference: e.reference, method: e.method, grossCents: neg(e.grossCents), gstCents: neg(e.gstCents), source: e.source,
      stripeRef: e.stripeRef, supplier: e.supplier, receiptKept: e.receiptKept, receiptLocation: e.receiptLocation,
      reversesId: e.id, reason, by: args.by,
    }, args.now);
    if (!id) throw new LedgerError('That entry has already been reversed.');
    return id;
  });
}

// ── Reading ───────────────────────────────────────────────────────────────────

export interface LedgerEntry {
  id: string;
  date: string;
  kind: LedgerKind;
  category: string;
  description: string;
  reference: string | null;
  method: LedgerMethod;
  grossCents: number;
  gstCents: number;
  source: string;
  stripeRef: string | null;
  supplier: string | null;
  receiptKept: boolean | null;
  receiptLocation: string | null;
  reversesId: string | null;
  reversedById: string | null;
  reason: string | null;
  enteredBy: string;
}

const SELECT = `SELECT e.id, e.entry_date::text AS entry_date, e.kind, e.category, e.description, e.reference, e.method, e.gross_cents, e.gst_cents,
  e.source, e.stripe_ref, e.supplier, e.receipt_kept, e.receipt_location, e.reverses_id, e.reason, e.entered_by,
  (SELECT r.id FROM ledger_entries r WHERE r.reverses_id = e.id) AS reversed_by
  FROM ledger_entries e`;

type Row = Record<string, unknown>;
const text = (v: unknown) => (v === null || v === undefined ? null : String(v));
const entry = (r: Row): LedgerEntry => ({
  id: String(r.id), date: String(r.entry_date), kind: r.kind as LedgerKind, category: String(r.category), description: String(r.description),
  reference: text(r.reference), method: r.method as LedgerMethod, grossCents: Number(r.gross_cents), gstCents: Number(r.gst_cents),
  source: String(r.source), stripeRef: text(r.stripe_ref), supplier: text(r.supplier),
  receiptKept: r.receipt_kept === null ? null : Boolean(r.receipt_kept), receiptLocation: text(r.receipt_location),
  reversesId: text(r.reverses_id), reversedById: text(r.reversed_by), reason: text(r.reason), enteredBy: String(r.entered_by),
});

export async function findEntry(q: Queryable, id: string): Promise<LedgerEntry | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const { rows } = await q.query<Row>(`${SELECT} WHERE e.id = $1`, [id]);
  return rows[0] ? entry(rows[0]) : null;
}

/** A financial year's entries, oldest first. */
export async function entriesOfYear(q: Queryable, fy: number): Promise<LedgerEntry[]> {
  const { rows } = await q.query<Row>(`${SELECT} WHERE e.entry_date BETWEEN $1::date AND $2::date ORDER BY e.entry_date, e.id`, [fyFirstDay(fy), fyLastDay(fy)]);
  return rows.map(entry);
}

/** The years with entries, and the current one, newest first. */
export async function ledgerYears(q: Queryable, today: string): Promise<number[]> {
  const { rows } = await q.query<{ d: string }>(`SELECT DISTINCT date_trunc('month', entry_date)::date::text AS d FROM ledger_entries`);
  return [...new Set([financialYearOf(today), ...rows.map((r) => financialYearOf(r.d))])].sort((a, b) => b - a);
}

export interface SummaryRow {
  kind: LedgerKind;
  category: string;
  count: number;
  grossCents: number;
  gstCents: number;
}

const KIND_ORDER: readonly LedgerKind[] = ['income', 'refund', 'fee', 'expense'];

export function summarise(entries: readonly LedgerEntry[]): SummaryRow[] {
  const rows = new Map<string, SummaryRow>();
  for (const e of entries) {
    const key = `${e.kind}\n${e.category}`;
    const row = rows.get(key) ?? { kind: e.kind, category: e.category, count: 0, grossCents: 0, gstCents: 0 };
    row.count++;
    row.grossCents += e.grossCents;
    row.gstCents += e.gstCents;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.category.localeCompare(b.category));
}

/** Card payments of a year whose Stripe fee isn't known yet, so has no entry. */
export async function paymentsWithoutFee(q: Queryable, fy: number): Promise<number> {
  const { rows } = await q.query<{ paid_at: Date }>(`SELECT paid_at FROM payments WHERE fee_cents IS NULL AND source <> 'test'`);
  return rows.filter((r) => financialYearOf(sydneyDate(new Date(r.paid_at))) === fy).length;
}
