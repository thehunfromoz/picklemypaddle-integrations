/**
 * Club disputes: writing off all or part of a club invoice's lines (SCRUM-116, decided 8 and 9 Dec 2026).
 *
 *  - Any line with a charge (re-grit, return postage, …) can be written off, in part or in full, up to
 *    what is left of it; the total written off can't take the invoice below zero. A reason is always
 *    required (up to 500 characters).
 *  - Only an issued invoice is written off: the frozen invoice is never edited. Each write-off issues an
 *    adjustment note against it (a "Credit note" before GST registration), numbered from the PMP-CN
 *    series, which reduces the balance. The club is emailed it and sees it on its invoice page.
 *  - **The reason is Attila's alone.** It never appears on the note, in an email or on the club's
 *    pages: the note's lines say "Adjustment to: <the invoice line>". The reason is kept here, shown on
 *    the club's admin page ("Disputed invoices"), the batch page and the invoice's admin page.
 *  - Write-offs are never edited or deleted (a trigger); a mistake is corrected by a new entry.
 *  - When the new balance is zero an invoiced batch moves to Paid. If the club had already paid, the
 *    batch page shows what to refund (SCRUM-101).
 */
import type { Db, Queryable } from '../db/db.js';
import { log } from '../log.js';
import { sydneyDate } from '../orders/dates.js';
import { adjustmentNoteSnapshot, DocumentError, issueDocument, nextNumber, type DocumentSnapshot, type Seller } from '../documents/documents.js';
import { enqueueBatchEmail } from '../email/outbox.js';
import { enqueueClubCrmSync } from '../crm/sync.js';
import { GST_PERCENT } from '../pricing/terms.js';
import { ClubError } from './clubs.js';
import { decideRefunds, invoiceBalance, settleInvoice } from './payments.js';

export const MAX_WRITE_OFF_REASON = 500;

const dollars = (cents: number) => `A$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

/** A line of an issued invoice, with what has been written off it so far. */
export interface InvoiceLineStanding {
  index: number;
  description: string;
  amountCents: number;
  writtenOffCents: number;
  remainingCents: number;
}

export interface WriteOff {
  lineIndex: number;
  lineDescription: string;
  lineAmountCents: number;
  amountCents: number;
  reason: string;
  noteNumber: string;
  issuedOn: string;
  recordedBy: string;
}

/** The invoice's lines that carry a charge, and what is left of each to write off. */
export async function invoiceLineStandings(q: Queryable, invoiceId: string): Promise<InvoiceLineStanding[]> {
  const { rows } = await q.query<{ snapshot: string }>(`SELECT snapshot FROM documents WHERE id = $1 AND kind = 'invoice'`, [invoiceId]);
  if (!rows[0]) return [];
  const snap = JSON.parse(rows[0].snapshot) as DocumentSnapshot;
  const { rows: done } = await q.query<{ line_index: number; n: number }>(
    `SELECT line_index, sum(amount_cents)::int AS n FROM club_write_offs WHERE invoice_id = $1 GROUP BY line_index`,
    [invoiceId],
  );
  const off = new Map(done.map((r) => [Number(r.line_index), Number(r.n)]));
  return snap.lines
    .map((l, index) => ({ index, description: l.description, amountCents: l.amountCents, writtenOffCents: off.get(index) ?? 0, remainingCents: l.amountCents - (off.get(index) ?? 0) }))
    .filter((l) => l.amountCents > 0);
}

/**
 * SCRUM-116 UAT: a write-off of `owingCents` (what the club owes, GST included), spread over the
 * invoice's lines in order as the write-off form takes it: before GST once registered, each line up to
 * what is left of it, the whole up to what the invoice can still take. For the batch page's
 * "Write off the refunded A$x".
 */
export async function writeOffSuggestion(q: Queryable, invoiceId: string, owingCents: number): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const { rows } = await q.query<{ snapshot: string }>(`SELECT snapshot FROM documents WHERE id = $1 AND kind = 'invoice'`, [invoiceId]);
  if (!rows[0] || owingCents <= 0) return out;
  const exclusive = (JSON.parse(rows[0].snapshot) as DocumentSnapshot).treatment === 'gst_exclusive';
  let left = Math.min(exclusive ? Math.round((owingCents * 100) / (100 + GST_PERCENT)) : owingCents, await writeOffCapacity(q, invoiceId));
  for (const line of await invoiceLineStandings(q, invoiceId)) {
    if (left <= 0) break;
    const take = Math.min(line.remainingCents, left);
    if (take > 0) out.set(line.index, take);
    left -= take;
  }
  return out;
}

/** What an invoice can still be written off by in all: its amount before GST (its total before registration) less the notes so far. */
export async function writeOffCapacity(q: Queryable, invoiceId: string): Promise<number> {
  const { rows } = await q.query<{ snapshot: string; prior: number }>(
    `SELECT d.snapshot, (SELECT COALESCE(sum(n.total_cents - n.gst_cents), 0)::int FROM documents n WHERE n.refers_to = d.id AND n.kind = 'credit_note') AS prior
       FROM documents d WHERE d.id = $1 AND d.kind = 'invoice'`,
    [invoiceId],
  );
  if (!rows[0]) return 0;
  const inv = JSON.parse(rows[0].snapshot) as DocumentSnapshot;
  const sub = inv.treatment === 'gst_exclusive' ? inv.subtotalCents ?? inv.totalCents - inv.gstCents : inv.totalCents;
  return Math.max(0, sub - Number(rows[0].prior));
}

/** Every write-off on an invoice, oldest first. */
export async function writeOffsOfInvoice(q: Queryable, invoiceId: string): Promise<WriteOff[]> {
  const { rows } = await q.query<{ line_index: number; line_description: string; line_amount_cents: number; amount_cents: number; reason: string; number: string; issued_on: string; recorded_by: string }>(
    `SELECT w.line_index, w.line_description, w.line_amount_cents, w.amount_cents, w.reason, n.number, n.issued_on::text AS issued_on, w.recorded_by
       FROM club_write_offs w JOIN documents n ON n.id = w.note_id
      WHERE w.invoice_id = $1 ORDER BY w.id`,
    [invoiceId],
  );
  return rows.map((r) => ({
    lineIndex: Number(r.line_index), lineDescription: r.line_description, lineAmountCents: Number(r.line_amount_cents), amountCents: Number(r.amount_cents),
    reason: r.reason, noteNumber: r.number, issuedOn: r.issued_on, recordedBy: r.recorded_by,
  }));
}

/** A disputed invoice, for the club's admin page and the invoice's: what was charged, written off and why. */
export interface DisputedInvoice {
  invoiceNumber: string;
  invoiceId: string;
  batchReference: string;
  issuedOn: string;
  /** The invoice's total as issued. */
  originalCents: number;
  /** The adjustment notes' totals (GST included). */
  writtenOffCents: number;
  /** What the club is charged now: the original less the notes. */
  chargedCents: number;
  writeOffs: WriteOff[];
}

export async function disputedInvoices(q: Queryable, filter: { clubId?: string; invoiceId?: string }): Promise<DisputedInvoice[]> {
  const { rows } = await q.query<{ id: string; number: string; reference: string; issued_on: string; total_cents: number; notes: number }>(
    `SELECT d.id, d.number, b.reference, d.issued_on::text AS issued_on, d.total_cents,
            (SELECT COALESCE(sum(n.total_cents), 0)::int FROM documents n WHERE n.refers_to = d.id AND n.kind = 'credit_note') AS notes
       FROM documents d JOIN batches b ON b.id = d.batch_id
      WHERE d.kind = 'invoice' AND EXISTS (SELECT 1 FROM club_write_offs w WHERE w.invoice_id = d.id)
        AND ($1::uuid IS NULL OR b.club_id = $1::uuid) AND ($2::bigint IS NULL OR d.id = $2::bigint)
      ORDER BY d.issued_on DESC, d.id DESC`,
    [filter.clubId ?? null, filter.invoiceId ?? null],
  );
  const out: DisputedInvoice[] = [];
  for (const r of rows) {
    out.push({
      invoiceNumber: r.number, invoiceId: String(r.id), batchReference: r.reference, issuedOn: r.issued_on,
      originalCents: Number(r.total_cents), writtenOffCents: Number(r.notes), chargedCents: Number(r.total_cents) - Number(r.notes),
      writeOffs: await writeOffsOfInvoice(q, String(r.id)),
    });
  }
  return out;
}

/** The clubs with at least one disputed invoice (the Clubs list's marker). */
export async function disputedClubIds(q: Queryable): Promise<Set<string>> {
  const { rows } = await q.query<{ club_id: string }>(
    `SELECT DISTINCT b.club_id FROM club_write_offs w JOIN documents d ON d.id = w.invoice_id JOIN batches b ON b.id = d.batch_id`,
  );
  return new Set(rows.map((r) => r.club_id));
}

/**
 * Writes off part or all of one or more lines of a batch's issued invoice, with one reason, in one
 * adjustment note. All of it, or none of it. `amounts` maps the line's index (in the invoice) to the
 * cents to write off (ex-GST once registered, like the invoice's lines).
 */
export async function writeOffInvoiceLines(
  db: Db,
  args: {
    batchReference: string; amounts: Map<number, number>; reason: string; by: string; now: Date; seller: Seller;
    /** SCRUM-116 UAT: "Write off the refunded A$x": the refunds this write-off settles, as the page showed them. */
    forRefundIds?: string[];
  },
): Promise<{ noteId: string; noteNumber: string; balanceCents: number }> {
  const reason = args.reason.replace(/\r\n?/g, '\n').trim();
  if (!reason) throw new ClubError('reason_needed', 'Give the reason for the write-off (it is kept for you only; the club never sees it).');
  if (reason.length > MAX_WRITE_OFF_REASON) throw new ClubError('bad_reason', `The reason can be up to ${MAX_WRITE_OFF_REASON} characters.`);
  const wanted = [...args.amounts.entries()].filter(([, cents]) => cents !== 0);
  if (wanted.length === 0) throw new ClubError('nothing_written_off', 'Give an amount to write off on at least one line.');
  for (const [, cents] of wanted) {
    if (!Number.isInteger(cents) || cents < 1) throw new ClubError('bad_amount', 'Each amount is at least A$0.01, like 20 or 20.50.');
  }
  try {
    return await db.tx(async (q) => {
      const { rows } = await q.query<{ batch_id: string; club_id: string; invoice_id: string | null; snapshot: string | null; total_cents: number | null }>(
        `SELECT b.id AS batch_id, b.club_id, d.id AS invoice_id, d.snapshot, d.total_cents
           FROM batches b LEFT JOIN documents d ON d.batch_id = b.id AND d.kind = 'invoice'
          WHERE b.reference = $1 FOR UPDATE OF b`,
        [args.batchReference],
      );
      const b = rows[0];
      if (!b) throw new ClubError('no_batch', 'No such batch.');
      if (!b.invoice_id || !b.snapshot) throw new ClubError('no_invoice', 'Only an issued invoice can be written off: invoice the batch first.');
      const invoice = JSON.parse(b.snapshot) as DocumentSnapshot;
      const standings = new Map((await invoiceLineStandings(q, b.invoice_id)).map((l) => [l.index, l]));
      for (const [index, cents] of wanted) {
        const line = standings.get(index);
        if (!line) throw new ClubError('bad_line', 'That line can’t be written off.');
        if (cents > line.remainingCents) {
          throw new ClubError('too_much', `At most ${dollars(line.remainingCents)} is left to write off on “${line.description}”.`);
        }
      }
      // What is left of the invoice before GST (its subtotal once registered, else its total), and its GST.
      const exclusive = invoice.treatment === 'gst_exclusive';
      const invoiceSub = exclusive ? invoice.subtotalCents ?? invoice.totalCents - invoice.gstCents : invoice.totalCents;
      const { rows: prior } = await q.query<{ sub: number; gst: number }>(
        `SELECT COALESCE(sum(total_cents - gst_cents), 0)::int AS sub, COALESCE(sum(gst_cents), 0)::int AS gst FROM documents WHERE refers_to = $1 AND kind = 'credit_note'`,
        [b.invoice_id],
      );
      const priorSub = Number(prior[0]?.sub ?? 0);
      const priorGst = Number(prior[0]?.gst ?? 0);
      const sub = wanted.reduce((n, [, cents]) => n + cents, 0);
      if (priorSub + sub > invoiceSub) {
        throw new ClubError('below_zero', `That would take the invoice below zero: at most ${dollars(invoiceSub - priorSub)} more can be written off in all${exclusive ? ' (before GST)' : ''}.`);
      }
      // GST at 10%, rounded on the running total written off (not note by note, which can drift above the
      // invoice's GST); the last write-off takes exactly what GST is left, so the notes add up to the invoice.
      const gst = !exclusive
        ? 0
        : priorSub + sub === invoiceSub
          ? invoice.gstCents - priorGst
          : Math.min(Math.max(Math.round(((priorSub + sub) * GST_PERCENT) / 100) - priorGst, 0), invoice.gstCents - priorGst);
      const issuedOn = sydneyDate(args.now);
      const number = await nextNumber(q, 'CN');
      const lines = wanted
        .sort(([a], [z]) => a - z)
        .map(([index, cents]) => ({ description: `Adjustment to: ${standings.get(index)!.description}`, quantity: 1, unitCents: cents, amountCents: cents }));
      // SCRUM-116 UAT: a later note lists the earlier ones on the invoice and the total credited.
      const { rows: earlier } = await q.query<{ number: string; issued_on: string; total_cents: number }>(
        `SELECT number, issued_on::text AS issued_on, total_cents FROM documents WHERE refers_to = $1 AND kind = 'credit_note' ORDER BY id`,
        [b.invoice_id],
      );
      const snap = adjustmentNoteSnapshot(number, issuedOn, invoice, lines, { subtotalCents: sub, gstCents: gst }, args.seller,
        earlier.map((n) => ({ number: n.number, issuedOn: n.issued_on, totalCents: Number(n.total_cents) })));
      const noteId = await issueDocument(q, snap, { batchId: b.batch_id, refersTo: b.invoice_id, now: args.now });
      for (const [index, cents] of wanted) {
        const line = standings.get(index)!;
        await q.query(
          `INSERT INTO club_write_offs (invoice_id, note_id, line_index, line_description, line_amount_cents, amount_cents, reason, recorded_at, recorded_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [b.invoice_id, noteId, index, line.description, line.amountCents, cents, reason, args.now, args.by],
        );
      }
      // The refunds it was for are decided, so the batch page stops asking (even if money is still owing).
      if (args.forRefundIds?.length) {
        await decideRefunds(q, { documentId: b.invoice_id, refundIds: args.forRefundIds, decision: 'written_off', noteId, by: args.by, now: args.now });
      }
      await settleInvoice(q, b.invoice_id, b.batch_id, args.now);
      await enqueueClubCrmSync(q, b.club_id, args.now); // HubSpot's deal is for what the club is charged now
      const { balanceCents } = await invoiceBalance(q, b.invoice_id);
      // The club hears about the note (no reason: see the top of this file), with what is owing now.
      await enqueueBatchEmail(q, b.batch_id, 'club_adjustment', args.now, { documentId: noteId, balanceCents });
      log('club_write_off', { batch: args.batchReference, note: number, lines: wanted.length });
      return { noteId, noteNumber: number, balanceCents };
    });
  } catch (err) {
    if (err instanceof DocumentError) throw new ClubError(err.code, err.message);
    throw err;
  }
}
