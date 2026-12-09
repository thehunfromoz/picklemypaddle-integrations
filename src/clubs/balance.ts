/**
 * What a club has settled on an invoice, as one SQL expression, so every page and list counts it the
 * same way (SCRUM-101, decided 9 Dec 2026): payments received, less money paid back (refunds by card,
 * PayID or cash). The balance owing is the invoice's total less this; below zero, the club has paid
 * too much and is owed a refund.
 *
 * No imports: documents.ts uses it too.
 */
export const CLUB_SETTLED_SQL = (doc: string) =>
  `((SELECT COALESCE(sum(p.amount_cents), 0) FROM club_payments p WHERE p.document_id = ${doc}.id)
    - (SELECT COALESCE(sum(r.amount_cents), 0) FROM club_refunds r WHERE r.document_id = ${doc}.id))::int`;

/** The balance owing on a club invoice (negative: overpaid). */
export const CLUB_BALANCE_SQL = (doc: string) => `(${doc}.total_cents - ${CLUB_SETTLED_SQL(doc)})`;

/**
 * Batches still open for Attila: on their way, to re-grit, invoiced, paid and not yet back, or back
 * with money owing again after a refund (SCRUM-101: a Returned batch stays Returned).
 */
export const OPEN_BATCH_SQL = (b: string) =>
  `(${b}.status IN ('expected', 'collected', 'invoiced') OR (${b}.status = 'paid' AND ${b}.returned_on IS NULL)
    OR (${b}.status = 'returned' AND EXISTS (SELECT 1 FROM documents od WHERE od.batch_id = ${b}.id AND od.kind = 'invoice' AND ${CLUB_BALANCE_SQL('od')} > 0)))`;
