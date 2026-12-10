/**
 * SCRUM-96: pickup requests (decided 11 Nov, 7 Dec and 8 Dec 2026).
 *
 *  - From its private link, an Active club that has accepted an agreement and is set to local pickup
 *    asks for a pickup: an estimated paddle count (at least 5, agreement 4.2), up to 5 preferred days
 *    from 3 business days ahead (agreement 4.1), Morning / Afternoon / Evening, and a note. Attila
 *    gets an alert (reference and admin link only). At most 3 open requests per club.
 *  - In admin he accepts (a date, the exact time window he types, and the batch's turnaround), or
 *    rejects with a reason (which can suggest another time); an accepted pickup can be cancelled.
 *    The club's contacts are emailed each time, and the page shows it. No email on the request itself.
 *  - At the visit, recording the collection makes the batch (SCRUM-85) and closes the request.
 */
import { randomInt } from 'node:crypto';
import type { Db, Queryable } from '../db/db.js';
import { log } from '../log.js';
import { enqueueClubContactsEmail, enqueueClubEmail } from '../email/outbox.js';
import { addBusinessDays, ISO_DATE_RE, sydneyDate, TURNAROUND_BUSINESS_DAYS, TURNAROUND_MAX, TURNAROUND_MIN } from '../orders/dates.js';
import { REFERENCE_ALPHABET } from '../orders/model.js';
import { requireAcceptedAgreement } from './agreements.js';
import { CLUB_BALANCE_SQL } from './balance.js';
import { ClubError, createBatch, effectiveFulfilment, MAX_BATCH_PADDLES, type Batch, type Club } from './clubs.js';

/** Agreement 4.1: a pickup is requested at least this many business days ahead. */
export const PICKUP_NOTICE_BUSINESS_DAYS = 3;
/** Agreement 4.2: a pickup batch has at least this many paddles (fewer: the club emails us). */
export const MIN_PICKUP_PADDLES = 5;
/** Preferred days a club can give, and how far ahead (calendar days). */
export const MAX_PREFERRED_DAYS = 5;
export const PICKUP_HORIZON_DAYS = 56;
/** Requested or accepted pickups a club can have open at once. */
export const MAX_OPEN_REQUESTS = 3;
export const MAX_PICKUP_NOTE = 1000;
export const MAX_PICKUP_WINDOW = 60;
export const MAX_PICKUP_REASON = 500;

export const PICKUP_WINDOWS = ['morning', 'afternoon', 'evening'] as const;
export type PickupWindow = (typeof PICKUP_WINDOWS)[number];
export const PICKUP_WINDOW_LABELS: Record<PickupWindow, string> = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening' };

export const PICKUP_STATUSES = ['requested', 'accepted', 'rejected', 'cancelled', 'collected'] as const;
export type PickupStatus = (typeof PICKUP_STATUSES)[number];
export const PICKUP_STATUS_LABELS: Record<PickupStatus, string> = {
  requested: 'Waiting for us',
  accepted: 'Confirmed',
  rejected: 'Not possible',
  cancelled: 'Cancelled',
  collected: 'Picked up',
};

export const PICKUP_REFERENCE_RE = new RegExp(`^PMPR-[${REFERENCE_ALPHABET}]{5}$`);

export interface PickupRequest {
  id: string;
  reference: string;
  clubId: string;
  clubName: string;
  status: PickupStatus;
  paddleEstimate: number;
  preferredDays: string[];
  windows: PickupWindow[];
  note: string | null;
  requestedAt: Date;
  pickupOn: string | null;
  pickupWindow: string | null;
  turnaroundDays: number | null;
  reason: string | null;
  respondedAt: Date | null;
  batchReference: string | null;
}

interface PickupRow {
  id: string;
  reference: string;
  club_id: string;
  club_name: string;
  status: PickupStatus;
  paddle_estimate: number;
  preferred_days: string[] | string;
  windows: string[] | string;
  note: string | null;
  requested_at: Date;
  pickup_on: string | null;
  pickup_window: string | null;
  turnaround_days: number | null;
  reason: string | null;
  responded_at: Date | null;
  batch_reference: string | null;
}

/** A Postgres array read back as text ('{a,b}') by some drivers, or as an array by others. */
const pgArray = (v: string[] | string): string[] =>
  Array.isArray(v) ? v.map(String) : v.replace(/^\{|\}$/g, '').split(',').filter(Boolean).map((s) => s.replace(/^"|"$/g, ''));

const PICKUP_SELECT = `
  SELECT r.id, r.reference, r.club_id, c.name AS club_name, r.status, r.paddle_estimate,
         ARRAY(SELECT d::text FROM unnest(r.preferred_days) AS d ORDER BY d) AS preferred_days, r.windows, r.note,
         r.requested_at, r.pickup_on::text AS pickup_on, r.pickup_window, r.turnaround_days, r.reason, r.responded_at,
         b.reference AS batch_reference
    FROM club_requests r JOIN clubs c ON c.id = r.club_id LEFT JOIN batches b ON b.id = r.batch_id`;

const toPickup = (r: PickupRow): PickupRequest => ({
  id: r.id,
  reference: r.reference,
  clubId: r.club_id,
  clubName: r.club_name,
  status: r.status,
  paddleEstimate: Number(r.paddle_estimate),
  preferredDays: pgArray(r.preferred_days),
  windows: pgArray(r.windows).filter((w): w is PickupWindow => (PICKUP_WINDOWS as readonly string[]).includes(w)),
  note: r.note,
  requestedAt: new Date(r.requested_at),
  pickupOn: r.pickup_on,
  pickupWindow: r.pickup_window,
  turnaroundDays: r.turnaround_days === null ? null : Number(r.turnaround_days),
  reason: r.reason,
  respondedAt: r.responded_at ? new Date(r.responded_at) : null,
  batchReference: r.batch_reference,
});

export async function findPickup(q: Queryable, reference: string): Promise<PickupRequest | null> {
  if (!PICKUP_REFERENCE_RE.test(reference)) return null;
  const { rows } = await q.query<PickupRow>(`${PICKUP_SELECT} WHERE r.reference = $1`, [reference]);
  return rows[0] ? toPickup(rows[0]) : null;
}

/** A club's requests, newest first (admin's club page and the club's own page). */
export async function pickupsOfClub(q: Queryable, clubId: string, limit = 50): Promise<PickupRequest[]> {
  const { rows } = await q.query<PickupRow>(`${PICKUP_SELECT} WHERE r.club_id = $1::uuid ORDER BY r.requested_at DESC, r.reference LIMIT $2`, [clubId, limit]);
  return rows.map(toPickup);
}

/** Open requests across clubs: the ones waiting for an answer first, then the confirmed ones by date. */
export async function openPickups(q: Queryable): Promise<PickupRequest[]> {
  const { rows } = await q.query<PickupRow>(
    `${PICKUP_SELECT} WHERE r.status IN ('requested', 'accepted')
      ORDER BY (r.status = 'accepted'), r.pickup_on NULLS FIRST, r.requested_at, r.reference LIMIT 500`,
  );
  return rows.map(toPickup);
}

// ── Who may ask, and for which days ───────────────────────────────────────────

/** The earliest and latest day a club asking today can choose (Sydney calendar dates). */
export function pickupDayRange(today: string): { earliest: string; latest: string } {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const latest = new Date(Date.UTC(y, m - 1, d + PICKUP_HORIZON_DAYS)).toISOString().slice(0, 10);
  return { earliest: addBusinessDays(today, PICKUP_NOTICE_BUSINESS_DAYS), latest };
}

export type PickupBlock = 'post_only' | 'agreement_needed' | 'too_many_open';
export const PICKUP_BLOCK_TEXT: Record<PickupBlock, string> = {
  post_only: 'Pickups are for clubs in our local pickup and drop-off area. Please post your paddles to us instead; if you’re just outside the area, email us and we’ll see what we can do.',
  agreement_needed: 'Pickups start once your club has accepted the club agreement.',
  too_many_open: `You already have ${MAX_OPEN_REQUESTS} pickups waiting or confirmed. Once one of them is done, you can ask for another; or email us.`,
};

/** Why this club can't ask for a pickup now, or null when it can. */
export async function pickupBlock(q: Queryable, club: Pick<Club, 'id' | 'status' | 'fulfilmentDefault' | 'fulfilmentOverride'>): Promise<PickupBlock | null> {
  if (effectiveFulfilment(club) !== 'local') return 'post_only';
  try {
    await requireAcceptedAgreement(q, club.id);
  } catch (err) {
    if (err instanceof ClubError) return 'agreement_needed';
    throw err;
  }
  const { rows } = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM club_requests WHERE club_id = $1::uuid AND status IN ('requested', 'accepted')`, [club.id]);
  return Number(rows[0]?.n ?? 0) >= MAX_OPEN_REQUESTS ? 'too_many_open' : null;
}

// ── The club asks ─────────────────────────────────────────────────────────────

export interface PickupForm {
  paddles: unknown;
  days: unknown;
  windows: unknown;
  note: unknown;
}
export interface ValidPickup {
  paddleEstimate: number;
  preferredDays: string[];
  windows: PickupWindow[];
  note: string | null;
}

const isRealDate = (v: string) => ISO_DATE_RE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
/** Trims, drops control characters (a NUL would make Postgres refuse the row) and keeps line breaks. */
const cleanText = (v: unknown) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').trim() : '');

/** Checks the club's form. Returns the clean request, or the message for each field that's wrong. */
export function validatePickup(form: PickupForm, today: string): { ok: true; value: ValidPickup } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const n = typeof form.paddles === 'number' ? form.paddles : typeof form.paddles === 'string' && /^\d{1,3}$/.test(form.paddles.trim()) ? Number(form.paddles.trim()) : NaN;
  if (!Number.isInteger(n) || n < MIN_PICKUP_PADDLES || n > MAX_BATCH_PADDLES) {
    errors.paddles = n >= 1 && n < MIN_PICKUP_PADDLES
      ? `A pickup is for at least ${MIN_PICKUP_PADDLES} paddles. For fewer, please email us, or post them to us.`
      : `Give roughly how many paddles: ${MIN_PICKUP_PADDLES} to ${MAX_BATCH_PADDLES}.`;
  }
  const { earliest, latest } = pickupDayRange(today);
  const rawDays = Array.isArray(form.days) ? form.days : [];
  const days = [...new Set(rawDays.filter((d): d is string => typeof d === 'string').map((d) => d.trim()).filter(Boolean))].sort();
  if (!days.length || days.length > MAX_PREFERRED_DAYS || rawDays.length > MAX_PREFERRED_DAYS * 2) {
    errors.days = `Choose 1 to ${MAX_PREFERRED_DAYS} days that suit you.`;
  } else if (days.some((d) => !isRealDate(d))) {
    errors.days = 'One of the days isn’t a date.';
  } else if (days.some((d) => d < earliest || d > latest)) {
    errors.days = `Choose days from ${earliest} to ${latest}: we need ${PICKUP_NOTICE_BUSINESS_DAYS} business days’ notice.`;
  }
  const rawWindows = Array.isArray(form.windows) ? form.windows : [];
  const windows = PICKUP_WINDOWS.filter((w) => rawWindows.includes(w));
  if (!windows.length || rawWindows.some((w) => !(PICKUP_WINDOWS as readonly unknown[]).includes(w)) || rawWindows.length > PICKUP_WINDOWS.length) {
    errors.windows = 'Choose morning, afternoon or evening (or more than one).';
  }
  if (form.note !== undefined && form.note !== null && typeof form.note !== 'string') errors.note = 'The note must be text.';
  const note = cleanText(form.note);
  if (note.length > MAX_PICKUP_NOTE) errors.note = `The note can be up to ${MAX_PICKUP_NOTE} characters.`;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { paddleEstimate: n, preferredDays: days, windows, note: note || null } };
}

function newPickupReference(): string {
  let s = 'PMPR-';
  for (let i = 0; i < 5; i++) s += REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)];
  return s;
}

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

/**
 * Records a club's pickup request, queues Attila's alert and tells the club's contacts, in one transaction. The club row is
 * locked first, so two requests at once can't both get past the open-request cap.
 */
export async function requestPickup(db: Db, clubId: string, value: ValidPickup, now: Date): Promise<{ reference: string }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await db.tx(async (q) => {
        const { rows: c } = await q.query<{ id: string; status: string; fulfilment_default: Club['fulfilmentDefault']; fulfilment_override: Club['fulfilmentOverride'] }>(
          'SELECT id, status, fulfilment_default, fulfilment_override FROM clubs WHERE id = $1::uuid FOR UPDATE',
          [clubId],
        );
        const club = c[0];
        if (!club || club.status !== 'active') throw new ClubError('club_inactive', 'This club link is no longer active.');
        const block = await pickupBlock(q, { id: club.id, status: 'active', fulfilmentDefault: club.fulfilment_default, fulfilmentOverride: club.fulfilment_override });
        if (block) throw new ClubError(block, PICKUP_BLOCK_TEXT[block]);
        const reference = newPickupReference();
        await q.query(
          `INSERT INTO club_requests (reference, club_id, status, paddle_estimate, preferred_days, windows, note, requested_at, updated_at)
           VALUES ($1, $2::uuid, 'requested', $3, $4::date[], $5::text[], $6, $7, $7)`,
          [reference, clubId, value.paddleEstimate, value.preferredDays, value.windows, value.note, now],
        );
        await q.query('UPDATE clubs SET last_activity_at = $2 WHERE id = $1::uuid', [clubId, now]);
        await enqueueClubEmail(q, clubId, 'alert_club_pickup', now, { pickupReference: reference });
        // SCRUM-130: both contacts are told, so a link in the wrong hands is noticed quickly. No link, token or note.
        const told = await enqueueClubContactsEmail(q, clubId, 'club_pickup', now, { pickupReference: reference, pickupEvent: 'requested' });
        // A club with no email address on file can't be told; the request still stands, but say so in the log.
        if (told === 0) log('club_contacts_not_notified', { club: clubId, template: 'club_pickup' });
        return { reference };
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  throw new ClubError('reference_clash', 'Couldn’t make a unique reference; try again.');
}

// ── Attila answers ────────────────────────────────────────────────────────────

/** Accepts a request: the date, the window as Attila types it, and the batch's turnaround. Emails the club. */
export async function acceptPickup(
  db: Db,
  args: { reference: string; pickupOn: string; window: string; turnaroundDays: number; now: Date },
): Promise<void> {
  const today = sydneyDate(args.now);
  if (!isRealDate(args.pickupOn)) throw new ClubError('bad_date', 'Give the pickup date.');
  if (args.pickupOn < today) throw new ClubError('past_date', 'The pickup date can’t be in the past.');
  const window = cleanText(args.window).replace(/\s+/g, ' ');
  if (!window || window.length > MAX_PICKUP_WINDOW) throw new ClubError('bad_window', `Give the time window, for example “9:00 to 10:30” (up to ${MAX_PICKUP_WINDOW} characters).`);
  const t = args.turnaroundDays;
  if (!Number.isInteger(t) || t < TURNAROUND_MIN || t > TURNAROUND_MAX) {
    throw new ClubError('turnaround_invalid', `The turnaround is a whole number of business days, ${TURNAROUND_MIN} to ${TURNAROUND_MAX}.`);
  }
  await db.tx(async (q) => {
    const { rows } = await q.query<{ id: string; club_id: string }>(
      `UPDATE club_requests SET status = 'accepted', pickup_on = $2::date, pickup_window = $3, turnaround_days = $4, responded_at = $5, updated_at = $5
        WHERE reference = $1 AND status = 'requested' RETURNING id, club_id`,
      [args.reference, args.pickupOn, window, t, args.now],
    );
    if (!rows[0]) throw await notNow(q, args.reference, 'Only a request still waiting for an answer can be accepted.');
    await enqueueClubContactsEmail(q, rows[0].club_id, 'club_pickup', args.now, { pickupReference: args.reference, pickupEvent: 'accepted' });
  });
}

/** Rejects a request with a reason the club sees (it can suggest another time). Emails the club. */
export async function rejectPickup(db: Db, args: { reference: string; reason: string; now: Date }): Promise<void> {
  const reason = cleanText(args.reason);
  if (!reason || reason.length > MAX_PICKUP_REASON) throw new ClubError('bad_reason', `Give the reason the club will see (up to ${MAX_PICKUP_REASON} characters).`);
  await db.tx(async (q) => {
    const { rows } = await q.query<{ club_id: string }>(
      `UPDATE club_requests SET status = 'rejected', reason = $2, responded_at = $3, updated_at = $3 WHERE reference = $1 AND status = 'requested' RETURNING club_id`,
      [args.reference, reason, args.now],
    );
    if (!rows[0]) throw await notNow(q, args.reference, 'Only a request still waiting for an answer can be rejected.');
    await enqueueClubContactsEmail(q, rows[0].club_id, 'club_pickup', args.now, { pickupReference: args.reference, pickupEvent: 'rejected' });
  });
}

/** Cancels a confirmed pickup (the reason, if given, goes to the club). Emails the club. */
export async function cancelPickup(db: Db, args: { reference: string; reason: string | null; now: Date }): Promise<void> {
  const reason = cleanText(args.reason);
  if (reason.length > MAX_PICKUP_REASON) throw new ClubError('bad_reason', `The reason can be up to ${MAX_PICKUP_REASON} characters.`);
  await db.tx(async (q) => {
    const { rows } = await q.query<{ club_id: string }>(
      `UPDATE club_requests SET status = 'cancelled', reason = $2, updated_at = $3 WHERE reference = $1 AND status = 'accepted' RETURNING club_id`,
      [args.reference, reason || null, args.now],
    );
    if (!rows[0]) throw await notNow(q, args.reference, 'Only a confirmed pickup can be cancelled.');
    await enqueueClubContactsEmail(q, rows[0].club_id, 'club_pickup', args.now, { pickupReference: args.reference, pickupEvent: 'cancelled' });
  });
}

/**
 * At the visit: the paddles counted with the club's contact make the batch (picked up, with the
 * turnaround set at Accept), and the request is closed as Picked up, linked to it. All or nothing.
 */
export async function collectPickup(db: Db, args: { reference: string; collectedOn: string; paddleCount: number; notes: string | null; now: Date }): Promise<Batch> {
  const p = await findPickup(db, args.reference);
  if (!p) throw new ClubError('no_pickup', 'No such pickup request.');
  if (p.status !== 'accepted' || p.turnaroundDays === null) throw new ClubError('not_now', 'Only a confirmed pickup can be recorded as collected.');
  return createBatch(db, {
    clubId: p.clubId,
    collectedOn: args.collectedOn,
    paddleCount: args.paddleCount,
    notes: args.notes,
    now: args.now,
    method: 'pickup',
    turnaroundDays: p.turnaroundDays,
    alsoInTx: async (q, batchId) => {
      // Guarded: a cancel (or a second Record) in the meantime undoes the batch too.
      const { rows } = await q.query(
        `UPDATE club_requests SET status = 'collected', batch_id = $2::uuid, updated_at = $3 WHERE reference = $1 AND status = 'accepted' RETURNING id`,
        [args.reference, batchId, args.now],
      );
      if (!rows.length) throw new ClubError('not_now', 'Only a confirmed pickup can be recorded as collected.');
    },
  });
}

async function notNow(q: Queryable, reference: string, message: string): Promise<ClubError> {
  const { rows } = await q.query('SELECT 1 FROM club_requests WHERE reference = $1', [reference]);
  return rows.length ? new ClubError('not_now', message) : new ClubError('no_pickup', 'No such pickup request.');
}

/** What the club's page shows of its pickups: those still open, and the last 60 days of the rest. */
export interface ClubPagePickup {
  reference: string;
  status: PickupStatus;
  statusLabel: string;
  paddleEstimate: number;
  preferredDays: string[];
  windows: string[];
  note: string | null;
  requestedOn: string;
  pickupOn: string | null;
  pickupWindow: string | null;
  turnaroundDays: number | null;
  reason: string | null;
  batchReference: string | null;
}

export async function pickupsForClubPage(q: Queryable, clubId: string, now: Date): Promise<ClubPagePickup[]> {
  const since = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
  return (await pickupsOfClub(q, clubId, 50))
    .filter((p) => p.status === 'requested' || p.status === 'accepted' || (p.respondedAt ?? p.requestedAt) >= since)
    .map((p) => ({
      reference: p.reference,
      status: p.status,
      statusLabel: PICKUP_STATUS_LABELS[p.status],
      paddleEstimate: p.paddleEstimate,
      preferredDays: p.preferredDays,
      windows: p.windows.map((w) => PICKUP_WINDOW_LABELS[w]),
      note: p.note,
      requestedOn: sydneyDate(p.requestedAt),
      pickupOn: p.pickupOn,
      pickupWindow: p.pickupWindow,
      turnaroundDays: p.turnaroundDays,
      reason: p.reason,
      batchReference: p.batchReference,
    }));
}

/** The pickups part of the club's own page: whether it can ask, the form's limits, and its requests. */
export interface ClubPagePickups {
  canRequest: boolean;
  /** Why it can't, in words for the club; null when it can. */
  blockText: string | null;
  postOnly: boolean;
  earliest: string;
  latest: string;
  minPaddles: number;
  maxDays: number;
  windows: { value: PickupWindow; label: string }[];
  requests: ClubPagePickup[];
}

export async function pickupsSection(q: Queryable, clubId: string, now: Date): Promise<ClubPagePickups | null> {
  const { rows } = await q.query<{ id: string; status: Club['status']; fulfilment_default: Club['fulfilmentDefault']; fulfilment_override: Club['fulfilmentOverride'] }>(
    'SELECT id, status, fulfilment_default, fulfilment_override FROM clubs WHERE id = $1::uuid',
    [clubId],
  );
  const c = rows[0];
  if (!c) return null;
  const block = await pickupBlock(q, { id: c.id, status: c.status, fulfilmentDefault: c.fulfilment_default, fulfilmentOverride: c.fulfilment_override });
  const { earliest, latest } = pickupDayRange(sydneyDate(now));
  return {
    canRequest: block === null,
    blockText: block ? PICKUP_BLOCK_TEXT[block] : null,
    postOnly: block === 'post_only',
    earliest,
    latest,
    minPaddles: MIN_PICKUP_PADDLES,
    maxDays: MAX_PREFERRED_DAYS,
    windows: PICKUP_WINDOWS.map((w) => ({ value: w, label: PICKUP_WINDOW_LABELS[w] })),
    requests: await pickupsForClubPage(q, clubId, now),
  };
}

/** The default turnaround offered when accepting. */
export const DEFAULT_PICKUP_TURNAROUND = TURNAROUND_BUSINESS_DAYS;

/** Agreement 7.5: pickups may pause when an invoice is still unpaid this many business days after we send it. */
export const UNPAID_PAUSE_BUSINESS_DAYS = 5;

/**
 * For the admin's Accept form (agreement 7.5): whether the club has an invoice still owing more than
 * 5 business days after it was issued. Club invoices have no due date (the club pays before its batch
 * goes back), so this counts from the issue date. Only a warning: nothing is blocked.
 */
export async function hasOverdueInvoice(q: Queryable, clubId: string, today: string): Promise<boolean> {
  const { rows } = await q.query<{ issued_on: string }>(
    `SELECT d.issued_on::text AS issued_on FROM batches b JOIN documents d ON d.batch_id = b.id AND d.kind = 'invoice'
      WHERE b.club_id = $1::uuid AND b.status IN ('invoiced', 'returned', 'paid') AND ${CLUB_BALANCE_SQL('d')} > 0`,
    [clubId],
  );
  return rows.some((r) => addBusinessDays(r.issued_on, UNPAID_PAUSE_BUSINESS_DAYS) < today);
}

