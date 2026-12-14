/**
 * SCRUM-86 AC4 and AC7: what Stripe's balance says happened in a financial year, against the
 * ledger. Read only (the restricted key's Balance: Read). Payouts are money moving to the bank,
 * not income: they are listed on their own.
 */
import type { Db } from '../db/db.js';
import { sydneyDate } from '../orders/dates.js';
import type { BalanceTransaction, StripeApi } from '../payments/stripe.js';
import { fyFirstDay, fyLastDay } from './ledger.js';

export interface Payout {
  id: string;
  date: string;
  /** Money sent to the bank is positive; a failed or cancelled payout coming back, negative. */
  amountCents: number;
  type: string;
}

export interface Unmatched {
  id: string;
  date: string;
  type: string;
  amountCents: number;
  what: string;
}

export interface StripeCheck {
  checked: number;
  missing: Unmatched[];
  payouts: Payout[];
}

const CHARGES = ['charge', 'payment'];
const REFUNDS = ['refund', 'payment_refund'];

/** Midnight in Sydney at the start of a day, in Unix seconds (AEST or AEDT: whichever gives that day). */
export function sydneyMidnight(day: string): number {
  for (const offset of ['+11:00', '+10:00']) {
    const at = new Date(`${day}T00:00:00${offset}`);
    if (sydneyDate(at) === day && sydneyDate(new Date(at.getTime() - 1000)) !== day) return at.getTime() / 1000;
  }
  throw new Error(`no Sydney midnight for ${day}`);
}

async function listAll(stripe: StripeApi, fy: number, type?: string): Promise<BalanceTransaction[]> {
  const out: BalanceTransaction[] = [];
  const createdGte = sydneyMidnight(fyFirstDay(fy));
  const createdLt = sydneyMidnight(`${fy + 1}-07-01`);
  let startingAfter: string | undefined;
  for (let page = 0; page < 200; page++) {
    const res = await stripe.listBalanceTransactions({ createdGte, createdLt, type, expandSource: type !== undefined, startingAfter });
    out.push(...res.data);
    if (!res.has_more || res.data.length === 0) return out;
    startingAfter = res.data[res.data.length - 1]!.id;
  }
  // Never report "nothing missing" from part of a year.
  throw new Error(`more than 20,000 Stripe balance transactions in ${fyFirstDay(fy)} to ${fyLastDay(fy)}`);
}

const intentOf = (t: BalanceTransaction) => (t.source && typeof t.source === 'object' ? t.source.payment_intent ?? null : null);

export async function checkAgainstStripe(db: Db, stripe: StripeApi, fy: number): Promise<StripeCheck> {
  const all = await listAll(stripe, fy);
  // Only charges and refunds are expanded, for their payment intent: a payout's source would need
  // a permission the key doesn't have.
  const intents = new Map<string, string | null>();
  for (const type of [...CHARGES, ...REFUNDS]) {
    if (!all.some((t) => t.type === type)) continue;
    for (const t of await listAll(stripe, fy, type)) intents.set(t.id, intentOf(t));
  }
  // Matched within the year asked about, so another year's entries can't cover a gap in this one.
  const { rows } = await db.query<{ stripe_ref: string; kind: string; total: number; in_year: boolean }>(
    `SELECT e.stripe_ref, e.kind, (e.entry_date BETWEEN $1::date AND $2::date) AS in_year, sum(e.gross_cents)::int AS total FROM ledger_entries e
      WHERE e.stripe_ref IS NOT NULL AND e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses_id = e.id)
      GROUP BY e.stripe_ref, e.kind, in_year`,
    [fyFirstDay(fy), fyLastDay(fy)],
  );
  const have = new Map(rows.filter((r) => r.in_year).map((r) => [`${r.kind} ${r.stripe_ref}`, Number(r.total)]));
  const elsewhere = new Set(rows.filter((r) => !r.in_year).map((r) => `${r.kind} ${r.stripe_ref}`));
  const other = (kind: string, ref: string | null) => (ref && elsewhere.has(`${kind} ${ref}`) ? ' in this year (there is one dated in another year)' : '');
  const missing: Unmatched[] = [];
  const payouts: Payout[] = [];
  const refunded = new Map<string, number>();
  for (const t of [...all].reverse()) {
    const date = sydneyDate(new Date(t.created * 1000));
    const report = (what: string, amountCents = t.amount) => missing.push({ id: t.id, date, type: t.type, amountCents, what });
    if (t.type.startsWith('payout')) {
      payouts.push({ id: t.id, date, amountCents: -t.amount, type: t.type });
      continue;
    }
    const pi = intents.get(t.id) ?? null;
    if (CHARGES.includes(t.type)) {
      if (!pi || have.get(`income ${pi}`) !== t.amount) report(`payment with no matching income entry${other('income', pi)}`);
      if (t.fee !== 0 && (!pi || have.get(`fee ${pi}`) !== -t.fee)) report(`card fee with no matching entry${other('fee', pi)}`, -t.fee);
    } else if (REFUNDS.includes(t.type)) {
      const soFar = (refunded.get(pi ?? t.id) ?? 0) + t.amount;
      refunded.set(pi ?? t.id, soFar);
      if (!pi || -(have.get(`refund ${pi}`) ?? 0) < -soFar) report(`refund with no matching entry${other('refund', pi)}`);
    } else if (have.get(`expense ${t.id}`) !== t.amount) {
      // Stripe's own charges: cleared by an expense that carries this line's id.
      report('not a payment, refund or payout: check it in Stripe, and if it is a charge to us, add it as an expense with this Stripe id');
    }
  }
  return { checked: all.length, missing, payouts };
}
