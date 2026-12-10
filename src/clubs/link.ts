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
import { BATCH_STATUS_LABELS, ClubError, expectedBackBy, isSettledByNote, type BatchMethod, type BatchStatus } from './clubs.js';
import { sydneyDate, TURNAROUND_BUSINESS_DAYS } from '../orders/dates.js';
import { CLUB_SETTLED_SQL } from './balance.js';
import { logClubChange, type Actor } from './change-log.js';

export const LINK_EVENT_KINDS = ['sent', 'replaced', 'requested', 'welcome', 'batch'] as const;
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
  batch: 'Link sent with the email for a batch picked up or received',
};

/** Who causes each link event, for the Club Change Log (SCRUM-125). */
const LINK_EVENT_ACTOR: Record<ClubLinkEventKind, Actor> = { sent: 'admin', replaced: 'admin', requested: 'club', welcome: 'admin', batch: 'system' };

export async function logLinkEvent(q: Queryable, clubId: string, kind: ClubLinkEventKind, at: Date): Promise<void> {
  await q.query('INSERT INTO club_link_events (club_id, kind, at) VALUES ($1::uuid, $2, $3)', [clubId, kind, at]);
  await logClubChange(q, clubId, `link_${kind}`, LINK_EVENT_ACTOR[kind], {}, at);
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
  const { rows } = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM clubs WHERE status = 'active' AND (lower(billing_email) = $1 OR lower(contact_email) = $1) ORDER BY name`,
    [e],
  );
  for (const c of rows) {
    await db.tx(async (q) => {
      if ((await enqueueClubLinkEmails(q, c.id, now, 'requested')) > 0) await logLinkEvent(q, c.id, 'requested', now);
    });
  }
  await recordLinkRequest(db, { outcome: rows.length > 0 ? 'emailed' : 'unmatched', at: now, email, clubs: rows.map((r) => r.name) });
  return { clubs: rows.length };
}

// ── "Email me my club link" counters (SCRUM-111) ─────────────────────────────

/** What became of one "Email me my club link" request. Counted per Sydney day (SCRUM-111); the newest 20 a day are also logged (SCRUM-114). */
export const LINK_REQUEST_OUTCOMES = ['emailed', 'unmatched', 'limited', 'invalid'] as const;
export type LinkRequestOutcome = (typeof LINK_REQUEST_OUTCOMES)[number];
export const LINK_REQUEST_OUTCOME_LABELS: Record<LinkRequestOutcome, string> = {
  emailed: 'Emailed a club',
  unmatched: 'No club matched',
  limited: 'Refused by the limit',
  invalid: 'Not a valid address',
};
/** How many days the Clubs page shows, and how long the counters are kept. */
export const LINK_REQUEST_DAYS = 14;

export async function countLinkRequest(q: Queryable, outcome: LinkRequestOutcome, at: Date): Promise<void> {
  await q.query(
    `INSERT INTO club_link_request_counts (day, outcome, n) VALUES ($1::date, $2, 1)
     ON CONFLICT (day, outcome) DO UPDATE SET n = club_link_request_counts.n + 1`,
    [sydneyDate(at), outcome],
  );
}

/** SCRUM-114: how many requests a day are logged with their address (the newest ones). */
export const LINK_REQUEST_LOG_PER_DAY = 20;
export const MAX_LOGGED_EMAIL = 254;

/**
 * Counts a request (every one), and logs it with the address as typed, keeping only the newest
 * LINK_REQUEST_LOG_PER_DAY of its Sydney day, so a flood can never grow the table.
 */
export async function recordLinkRequest(
  q: Queryable,
  r: { outcome: LinkRequestOutcome; at: Date; email: string; clubs?: readonly string[] },
): Promise<void> {
  const day = sydneyDate(r.at);
  await countLinkRequest(q, r.outcome, r.at);
  // Postgres text can't hold NUL: it is shown as the replacement character instead.
  await q.query(`INSERT INTO club_link_requests (at, day, email, outcome, clubs) VALUES ($1, $2::date, $3, $4, $5)`, [
    r.at, day, r.email.replace(/\u0000/g, '\uFFFD').slice(0, MAX_LOGGED_EMAIL), r.outcome, r.clubs && r.clubs.length > 0 ? r.clubs.join(', ') : null,
  ]);
  await q.query(
    `DELETE FROM club_link_requests WHERE day = $1::date AND id NOT IN
       (SELECT id FROM club_link_requests WHERE day = $1::date ORDER BY at DESC, id DESC LIMIT $2)`,
    [day, LINK_REQUEST_LOG_PER_DAY],
  );
}

export interface LoggedLinkRequest {
  at: Date;
  email: string;
  outcome: LinkRequestOutcome;
  clubs: string | null;
}

/** SCRUM-114: one day's logged requests, newest first. */
export async function linkRequestLog(q: Queryable, day: string): Promise<LoggedLinkRequest[]> {
  const { rows } = await q.query<{ at: Date; email: string; outcome: LinkRequestOutcome; clubs: string | null }>(
    'SELECT at, email, outcome, clubs FROM club_link_requests WHERE day = $1::date ORDER BY at DESC, id DESC',
    [day],
  );
  return rows.map((r) => ({ at: new Date(r.at), email: r.email, outcome: r.outcome, clubs: r.clubs }));
}

export type LinkRequestDay = { day: string } & Record<LinkRequestOutcome, number>;

/** The last LINK_REQUEST_DAYS days, today first, every day listed (zeros included). */
export async function linkRequestCounts(q: Queryable, now: Date): Promise<LinkRequestDay[]> {
  const days: string[] = [];
  const [y, m, d] = sydneyDate(now).split('-').map(Number) as [number, number, number];
  for (let i = 0; i < LINK_REQUEST_DAYS; i++) days.push(new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10));
  const { rows } = await q.query<{ day: string; outcome: LinkRequestOutcome; n: number }>(
    'SELECT day::text AS day, outcome, n FROM club_link_request_counts WHERE day >= $1::date',
    [days[days.length - 1]],
  );
  return days.map((day) => {
    const row = { day, emailed: 0, unmatched: 0, limited: 0, invalid: 0 };
    for (const r of rows) if (r.day === day) row[r.outcome] = Number(r.n);
    return row;
  });
}

/** Nightly: drops counters, and logged requests (SCRUM-114), older than the days the Clubs page shows. */
export async function pruneLinkRequestCounts(q: Queryable, now: Date): Promise<number> {
  const [y, m, d] = sydneyDate(now).split('-').map(Number) as [number, number, number];
  const oldest = new Date(Date.UTC(y, m - 1, d - (LINK_REQUEST_DAYS - 1))).toISOString().slice(0, 10);
  const { rows } = await q.query<{ n: number | string }>(
    `WITH gone AS (DELETE FROM club_link_request_counts WHERE day < $1::date RETURNING 1),
          logged AS (DELETE FROM club_link_requests WHERE day < $1::date RETURNING 1)
     SELECT (SELECT count(*) FROM gone) + (SELECT count(*) FROM logged) AS n`,
    [oldest],
  );
  return Number(rows[0]?.n ?? 0);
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
  /** adjustments: SCRUM-116 adjustment notes against the invoice (numbers and amounts only). */
  invoice: { number: string; totalCents: number; balanceCents: number; adjustments: { number: string; totalCents: number }[] } | null;
}

export type ClubPageView =
  | { active: true; club: { name: string }; batches: ClubPageBatch[]; canPayByCard: boolean; test: boolean }
  | { active: false; test: boolean };

/** The club's words for a batch's status (SCRUM-95; "Settled" for an invoice written off in full, SCRUM-116 UAT). */
function clubStatusLabel(r: { status: BatchStatus; returned_on: string | null }, settled: boolean): string {
  const paid = settled ? 'Settled' : 'Paid';
  if (r.status === 'paid') return r.returned_on ? paid : `${paid}: on its way back soon`;
  return r.status === 'expected' ? 'On its way to us' : BATCH_STATUS_LABELS[r.status];
}

/** What the club page shows, or null for a link that isn't valid (wrong or replaced). */
export async function clubPageForToken(q: Queryable, token: unknown, opts: { isProduction: boolean; canPayByCard: boolean }): Promise<ClubPageView | null> {
  const club = await clubForLinkToken(q, token);
  if (!club) return null;
  if (club.status !== 'active') return { active: false, test: !opts.isProduction };
  const { rows } = await q.query<{
    reference: string; method: BatchMethod; status: BatchStatus; collected_on: string; paddle_count: number; unchanged_count: number;
    returned_on: string | null; turnaround_days: number | null; invoice_number: string | null; invoice_total: number | null; invoice_paid: number | null;
    adjustments: { number: string; totalCents: number }[] | string | null;
  }>(
    `SELECT b.reference, b.method, b.status, b.collected_on::text AS collected_on, b.paddle_count, b.unchanged_count,
            b.returned_on::text AS returned_on, b.turnaround_days, d.number AS invoice_number, d.total_cents AS invoice_total,
            ${CLUB_SETTLED_SQL('d')} AS invoice_paid,
            (SELECT json_agg(json_build_object('number', n.number, 'totalCents', n.total_cents) ORDER BY n.id) FROM documents n
              WHERE n.refers_to = d.id AND n.kind = 'credit_note') AS adjustments
       FROM batches b LEFT JOIN documents d ON d.batch_id = b.id AND d.kind = 'invoice'
      WHERE b.club_id = $1::uuid AND b.status <> 'cancelled'
      ORDER BY b.collected_on DESC, b.created_at DESC LIMIT 200`,
    [club.id],
  );
  const batches = rows.map((r): ClubPageBatch => {
    const turnaroundDays = r.turnaround_days === null ? TURNAROUND_BUSINESS_DAYS : Number(r.turnaround_days);
    const notes = typeof r.adjustments === 'string' ? (JSON.parse(r.adjustments) as { number: string; totalCents: number }[]) : r.adjustments ?? [];
    const writtenOffCents = notes.reduce((n, a) => n + Number(a.totalCents), 0);
    // SCRUM-116 UAT: written off in full with nothing paid reads "Settled", not "Paid".
    const settled = r.invoice_total !== null && isSettledByNote({ totalCents: Number(r.invoice_total), writtenOffCents, paidCents: Number(r.invoice_paid ?? 0) - writtenOffCents });
    return {
      reference: r.reference,
      method: r.method,
      status: r.status,
      statusLabel: clubStatusLabel(r, settled),
      collectedOn: r.collected_on,
      paddleCount: Number(r.paddle_count),
      unchangedCount: Number(r.unchanged_count),
      returnedOn: r.returned_on,
      turnaroundDays,
      expectedBackBy: expectedBackBy({ collectedOn: r.collected_on, turnaroundDays, returnedOn: r.returned_on, status: r.status }),
      invoice: r.invoice_number
        ? {
            number: r.invoice_number, totalCents: Number(r.invoice_total), balanceCents: Number(r.invoice_total) - Number(r.invoice_paid ?? 0),
            // SCRUM-116: adjustment notes against the invoice (numbers and amounts only).
            adjustments: notes.map((a) => ({ number: a.number, totalCents: Number(a.totalCents) })),
          }
        : null,
    };
  });
  return { active: true, club: { name: club.name }, batches, canPayByCard: opts.canPayByCard, test: !opts.isProduction };
}

/** SCRUM-130: what the club page says about the link: whether one works, and when it was last sent and replaced. */
export interface ClubLinkFacts {
  /** At least one link is still valid (not revoked). */
  working: boolean;
  lastSent: Date | null;
  lastReplaced: Date | null;
}

export async function clubLinkFacts(q: Queryable, clubId: string): Promise<ClubLinkFacts> {
  const { rows: t } = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM club_link_tokens WHERE club_id = $1::uuid AND revoked_at IS NULL', [clubId]);
  const { rows: e } = await q.query<{ kind: string; at: Date }>(
    `SELECT kind, max(at) AS at FROM club_link_events WHERE club_id = $1::uuid GROUP BY kind`,
    [clubId],
  );
  // The link goes out by Send, Replace, the welcome on accepting the agreement, with a batch email, and when the club
  // asks for it again: every one of them is a send (and a Replace is both a replace and a send).
  const times = e.map((x) => new Date(x.at));
  const replaced = e.find((x) => x.kind === 'replaced');
  return {
    working: Number(t[0]?.n ?? 0) > 0,
    lastSent: times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : null,
    lastReplaced: replaced ? new Date(replaced.at) : null,
  };
}
