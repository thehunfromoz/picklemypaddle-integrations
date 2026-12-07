/**
 * The club's private link, /club#<token> (SCRUM-95; decisions 11 Nov and 7 Dec 2026).
 *
 *  - One link per club, not per person, and no login: the page shows the club's batches, when to
 *    expect each back, and its invoices with Pay by card. Never members' data (we hold none) and
 *    never another club's.
 *  - Only the token's hash is kept, so a link can't be sent again: each send makes a new token.
 *    Earlier tokens keep working (a club may have shared the link among its committee) until
 *    Attila replaces the link in admin, which revokes them all at once.
 *  - The link email goes to the billing contact and the enquiry's contact (once if the same).
 *  - What happens to the link is logged with the club and the time, never the token or an address.
 *  - A club that isn't Active sees "this link is no longer active".
 */
import type { Db, Queryable } from '../db/db.js';
import { enqueueClubLinkEmails } from '../email/outbox.js';
import { hashToken, TOKEN_RE } from '../orders/model.js';
import { BATCH_STATUS_LABELS, ClubError, expectedBackBy, type BatchMethod, type BatchStatus } from './clubs.js';
import { TURNAROUND_BUSINESS_DAYS } from '../orders/dates.js';

export const LINK_EVENT_KINDS = ['sent', 'replaced', 'requested', 'welcome'] as const;
export type ClubLinkEventKind = (typeof LINK_EVENT_KINDS)[number];
export interface ClubLinkEvent {
  kind: ClubLinkEventKind;
  at: Date;
}
export const LINK_EVENT_LABELS: Record<ClubLinkEventKind, string> = {
  sent: 'Link sent from admin',
  replaced: 'Link replaced from admin (earlier links stopped)',
  requested: 'Link asked for from the club page (“Email me my club link”)',
  welcome: 'Link sent with the welcome, when the “I agree” was recorded',
};

export async function logLinkEvent(q: Queryable, clubId: string, kind: ClubLinkEventKind, at: Date): Promise<void> {
  await q.query('INSERT INTO club_link_events (club_id, kind, at) VALUES ($1::uuid, $2, $3)', [clubId, kind, at]);
}

export async function linkEvents(q: Queryable, clubId: string, limit = 20): Promise<ClubLinkEvent[]> {
  const { rows } = await q.query<{ kind: ClubLinkEventKind; at: Date }>(
    'SELECT kind, at FROM club_link_events WHERE club_id = $1::uuid ORDER BY at DESC, id DESC LIMIT $2',
    [clubId, limit],
  );
  return rows.map((r) => ({ kind: r.kind, at: new Date(r.at) }));
}

/** Queues the link email to the club's contacts and logs it. Only an Active club has a link. */
export async function sendClubLink(db: Db, clubId: string, opts: { replace: boolean; now: Date }): Promise<{ recipients: number }> {
  return db.tx(async (q) => {
    const { rows } = await q.query<{ status: string }>('SELECT status FROM clubs WHERE id = $1::uuid FOR UPDATE', [clubId]);
    if (!rows[0]) throw new ClubError('no_club', 'No such club.');
    if (rows[0].status !== 'active') throw new ClubError('club_inactive', 'Only an Active club has a club link.');
    if (opts.replace) {
      await q.query('UPDATE club_link_tokens SET revoked_at = $2 WHERE club_id = $1::uuid AND revoked_at IS NULL', [clubId, opts.now]);
      // Link emails not yet gone (queued, retrying, failed, or being sent) are called off: they could
      // otherwise bring a working link to an address the Replace was meant to rule out.
      await q.query(
        `UPDATE outbox SET state = 'suppressed', last_error = 'replaced', done_at = $2, updated_at = $2
          WHERE club_id = $1::uuid AND template = 'club_link' AND state IN ('pending', 'sending', 'failed')`,
        [clubId, opts.now],
      );
    }
    const recipients = await enqueueClubLinkEmails(q, clubId, opts.now, opts.replace ? 'replaced' : 'sent');
    if (recipients === 0) throw new ClubError('no_contact', 'The club has no email address to send the link to.');
    await logLinkEvent(q, clubId, opts.replace ? 'replaced' : 'sent', opts.now);
    return { recipients };
  });
}

/**
 * "Email me my club link": for each Active club with this address as its billing or enquiry
 * contact, queues the link to that club's contacts. The caller always gives the same answer.
 */
export async function requestClubLink(db: Db, email: string, now: Date): Promise<{ clubs: number }> {
  const e = email.trim().toLowerCase();
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM clubs WHERE status = 'active' AND (lower(billing_email) = $1 OR lower(contact_email) = $1)`,
    [e],
  );
  for (const c of rows) {
    await db.tx(async (q) => {
      if ((await enqueueClubLinkEmails(q, c.id, now, 'requested')) > 0) await logLinkEvent(q, c.id, 'requested', now);
    });
  }
  return { clubs: rows.length };
}

const inFlight = new Set<Promise<unknown>>();
/** "Email me my club link" runs after the answer has gone; this keeps hold of it (tests wait for it). */
export function trackClubLinkRequest(p: Promise<unknown>): void {
  inFlight.add(p);
  void p.finally(() => inFlight.delete(p));
}
/** Waits for every "Email me my club link" still being worked on. */
export async function clubLinkRequestsSettled(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

/** The club a link token belongs to, if the token is live (whatever the club's status). */
export async function clubForLinkToken(q: Queryable, token: unknown): Promise<{ id: string; name: string; status: string } | null> {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const { rows } = await q.query<{ id: string; name: string; status: string }>(
    `SELECT c.id, c.name, c.status FROM club_link_tokens t JOIN clubs c ON c.id = t.club_id
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

export interface ClubPageBatch {
  reference: string;
  method: BatchMethod;
  status: BatchStatus;
  statusLabel: string;
  collectedOn: string;
  paddleCount: number;
  unchangedCount: number;
  returnedOn: string | null;
  turnaroundDays: number;
  expectedBackBy: string | null;
  invoice: { number: string; totalCents: number; balanceCents: number } | null;
}

export type ClubPageView =
  | { active: true; club: { name: string }; batches: ClubPageBatch[]; canPayByCard: boolean; test: boolean }
  | { active: false; test: boolean };

/** What the club page shows, or null for a link that isn't valid (wrong or replaced). */
export async function clubPageForToken(q: Queryable, token: unknown, opts: { isProduction: boolean; canPayByCard: boolean }): Promise<ClubPageView | null> {
  const club = await clubForLinkToken(q, token);
  if (!club) return null;
  if (club.status !== 'active') return { active: false, test: !opts.isProduction };
  const { rows } = await q.query<{
    reference: string; method: BatchMethod; status: BatchStatus; collected_on: string; paddle_count: number; unchanged_count: number;
    returned_on: string | null; turnaround_days: number | null; invoice_number: string | null; invoice_total: number | null; invoice_paid: number | null;
  }>(
    `SELECT b.reference, b.method, b.status, b.collected_on::text AS collected_on, b.paddle_count, b.unchanged_count,
            b.returned_on::text AS returned_on, b.turnaround_days, d.number AS invoice_number, d.total_cents AS invoice_total,
            (SELECT COALESCE(sum(p.amount_cents), 0)::int FROM club_payments p WHERE p.document_id = d.id) AS invoice_paid
       FROM batches b LEFT JOIN documents d ON d.batch_id = b.id AND d.kind = 'invoice'
      WHERE b.club_id = $1::uuid AND b.status <> 'cancelled'
      ORDER BY b.collected_on DESC, b.created_at DESC LIMIT 200`,
    [club.id],
  );
  const batches = rows.map((r): ClubPageBatch => {
    const turnaroundDays = r.turnaround_days === null ? TURNAROUND_BUSINESS_DAYS : Number(r.turnaround_days);
    return {
      reference: r.reference,
      method: r.method,
      status: r.status,
      statusLabel: r.status === 'paid' && !r.returned_on ? 'Paid: on its way back soon' : BATCH_STATUS_LABELS[r.status],
      collectedOn: r.collected_on,
      paddleCount: Number(r.paddle_count),
      unchangedCount: Number(r.unchanged_count),
      returnedOn: r.returned_on,
      turnaroundDays,
      expectedBackBy: expectedBackBy({ collectedOn: r.collected_on, turnaroundDays, returnedOn: r.returned_on, status: r.status }),
      invoice: r.invoice_number
        ? { number: r.invoice_number, totalCents: Number(r.invoice_total), balanceCents: Number(r.invoice_total) - Number(r.invoice_paid ?? 0) }
        : null,
    };
  });
  return { active: true, club: { name: club.name }, batches, canPayByCard: opts.canPayByCard, test: !opts.isProduction };
}
