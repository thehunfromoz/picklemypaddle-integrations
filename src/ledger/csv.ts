/**
 * The CSV files for the accountant (SCRUM-86). The columns are documented in the README: change
 * both together. Amounts are dollars with two decimals, money out negative.
 */
import { fyLabel, fyLastDay, METHOD_LABELS, summarise, type LedgerEntry, type LedgerTax } from './ledger.js';
import type { Payout } from './stripe-check.js';

const amount = (cents: number) => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;

/** Typed text a spreadsheet would run as a formula is prefixed with an apostrophe. */
function cell(value: string | null): string {
  const v = value ?? '';
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const file = (header: readonly string[], rows: readonly (readonly string[])[]) => [header, ...rows].map((r) => r.join(',')).join('\r\n') + '\r\n';

export const LEDGER_COLUMNS = [
  'entry', 'date', 'type', 'category', 'description', 'reference', 'method', 'total', 'gst', 'net', 'source',
  'supplier', 'receipt_kept', 'receipt_location', 'entered_by', 'reverses_entry', 'reason',
] as const;

export function ledgerCsv(entries: readonly LedgerEntry[]): string {
  return file(LEDGER_COLUMNS, entries.map((e) => [
    e.id, e.date, e.kind, cell(e.category), cell(e.description), cell(e.reference), cell(METHOD_LABELS[e.method]),
    amount(e.grossCents), amount(e.gstCents), amount(e.grossCents - e.gstCents), cell(e.source), cell(e.supplier),
    e.receiptKept === null ? '' : e.receiptKept ? 'yes' : 'no', cell(e.receiptLocation), cell(e.enteredBy), e.reversesId ?? '', cell(e.reason),
  ]));
}

export const SUMMARY_COLUMNS = ['financial_year', 'type', 'category', 'entries', 'total', 'gst', 'net'] as const;

/** Totals by type and category, a total for each type and for the year, and the GST lines once registered. */
export function summaryCsv(fy: number, entries: readonly LedgerEntry[], tax: LedgerTax): string {
  const label = fyLabel(fy);
  const rows = summarise(entries);
  const line = (kind: string, category: string, count: number | '', gross: number, gst: number) =>
    [label, kind, cell(category), String(count), amount(gross), amount(gst), amount(gross - gst)];
  const sum = (of: readonly { count: number; grossCents: number; gstCents: number }[]) =>
    of.reduce((t, r) => ({ count: t.count + r.count, gross: t.gross + r.grossCents, gst: t.gst + r.gstCents }), { count: 0, gross: 0, gst: 0 });
  const out = rows.map((r) => line(r.kind, r.category, r.count, r.grossCents, r.gstCents));
  for (const kind of new Set(rows.map((r) => r.kind))) {
    const t = sum(rows.filter((r) => r.kind === kind));
    out.push(line(kind, 'All', t.count, t.gross, t.gst));
  }
  const all = sum(rows);
  out.push(line('total', 'All', all.count, all.gross, all.gst));
  if (tax.gstRegisteredFrom !== null && tax.gstRegisteredFrom <= fyLastDay(fy)) {
    const collected = sum(rows.filter((r) => r.kind === 'income' || r.kind === 'refund'));
    const paid = sum(rows.filter((r) => r.kind === 'expense' || r.kind === 'fee'));
    out.push([label, 'gst_collected', 'All', '', '', amount(collected.gst), '']);
    out.push([label, 'gst_paid', 'All', '', '', amount(paid.gst === 0 ? 0 : -paid.gst), '']);
  }
  return file(SUMMARY_COLUMNS, out);
}

export const PAYOUT_COLUMNS = ['date', 'amount', 'stripe_id', 'type'] as const;

/** Stripe's transfers to the bank: not income, listed to reconcile with the bank statement. */
export function payoutsCsv(payouts: readonly Payout[]): string {
  return file(PAYOUT_COLUMNS, payouts.map((p) => [p.date, amount(p.amountCents), cell(p.id), cell(p.type)]));
}
