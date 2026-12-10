/**
 * SCRUM-96: "I've posted a box" (decided 11 Nov and 7 Dec 2026). From its private link, an Active
 * club that has accepted an agreement says it has posted paddles: roughly how many, the day it posted
 * them, and the tracking number. That makes an Expected batch and alerts Attila (reference and admin
 * link only). When the box arrives he confirms it: the real count, the day it arrived (the batch's
 * turnaround counts from then), the turnaround and any return label; the batch is then Collected and
 * the club is emailed its receipt, as for a batch recorded in admin. A box that never comes, or wasn't
 * agreed, he rejects with a reason the club is told.
 */
import type { Db, Queryable } from '../db/db.js';
import { log } from '../log.js';
import { enqueueClubContactsEmail, enqueueClubEmail, enqueueClubLinkEmails } from '../email/outbox.js';
import { enqueueClubCrmSync } from '../crm/sync.js';
import { ISO_DATE_RE, sydneyDate, TURNAROUND_MAX, TURNAROUND_MIN } from '../orders/dates.js';
import { requireAcceptedAgreement } from './agreements.js';
import { cleanTracking, ClubError, MAX_BATCH_PADDLES, newBatchReference } from './clubs.js';
import { logLinkEvent } from './link.js';

/** How far back the club can say it posted the box (calendar days). */
export const MAX_POSTED_DAYS_AGO = 14;
/** Boxes a club can have on their way at once. */
export const MAX_EXPECTED_BOXES = 3;
export const MAX_REJECT_REASON = 500;
/** The club's note with the box (it fits the request size limit, like a pickup's note). */
export const MAX_POSTED_NOTE = 1000;

const isRealDate = (v: string) => ISO_DATE_RE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const daysBefore = (iso: string, n: number) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
};
const cleanText = (v: unknown) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').trim() : '');

export interface PostedForm {
  paddles: unknown;
  postedOn: unknown;
  tracking: unknown;
  note: unknown;
}
export interface ValidPosted {
  paddleCount: number;
  postedOn: string;
  tracking: string | null;
  note: string | null;
}

/** Checks the club's "I've posted a box" form. */
export function validatePosted(form: PostedForm, today: string): { ok: true; value: ValidPosted } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const n = typeof form.paddles === 'number' ? form.paddles : typeof form.paddles === 'string' && /^\d{1,3}$/.test(form.paddles.trim()) ? Number(form.paddles.trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_BATCH_PADDLES) errors.paddles = `Give how many paddles are in the box: 1 to ${MAX_BATCH_PADDLES}.`;
  const postedOn = typeof form.postedOn === 'string' ? form.postedOn.trim() : '';
  if (!isRealDate(postedOn) || postedOn > today || postedOn < daysBefore(today, MAX_POSTED_DAYS_AGO)) {
    errors.postedOn = `Give the day you posted it: today or in the last ${MAX_POSTED_DAYS_AGO} days.`;
  }
  let tracking: string | null = null;
  if (form.tracking !== undefined && form.tracking !== null && typeof form.tracking !== 'string') errors.tracking = 'The tracking number must be text.';
  else {
    try {
      tracking = cleanTracking(form.tracking as string | null | undefined) || null;
    } catch (err) {
      if (!(err instanceof ClubError)) throw err;
      errors.tracking = err.message;
    }
  }
  if (form.note !== undefined && form.note !== null && typeof form.note !== 'string') errors.note = 'The note must be text.';
  const note = cleanText(form.note);
  if (note.length > MAX_POSTED_NOTE) errors.note = `The note can be up to ${MAX_POSTED_NOTE} characters.`;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { paddleCount: n, postedOn, tracking, note: note || null } };
}

export type PostBlock = 'agreement_needed' | 'too_many_expected';
export const POST_BLOCK_TEXT: Record<PostBlock, string> = {
  agreement_needed: 'Sending us paddles starts once your club has accepted the club agreement.',
  too_many_expected: `You already have ${MAX_EXPECTED_BOXES} boxes on their way to us. Once one has arrived, you can tell us about another; or email us.`,
};

export async function postBlock(q: Queryable, clubId: string): Promise<PostBlock | null> {
  try {
    await requireAcceptedAgreement(q, clubId);
  } catch (err) {
    if (err instanceof ClubError) return 'agreement_needed';
    throw err;
  }
  const { rows } = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM batches WHERE club_id = $1::uuid AND status = 'expected'`, [clubId]);
  return Number(rows[0]?.n ?? 0) >= MAX_EXPECTED_BOXES ? 'too_many_expected' : null;
}

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

/** The club says it has posted a box: an Expected batch, Attila's alert, and a note to the club's contacts. */
export async function announcePostedBox(db: Db, clubId: string, value: ValidPosted, now: Date): Promise<{ reference: string }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await db.tx(async (q) => {
        // Locked, so two at once can't both pass the cap.
        const { rows: c } = await q.query<{ status: string }>('SELECT status FROM clubs WHERE id = $1::uuid FOR UPDATE', [clubId]);
        if (c[0]?.status !== 'active') throw new ClubError('club_inactive', 'This club link is no longer active.');
        const block = await postBlock(q, clubId);
        if (block) throw new ClubError(block, POST_BLOCK_TEXT[block]);
        const reference = newBatchReference();
        const { rows } = await q.query<{ id: string }>(
          `INSERT INTO batches (reference, club_id, status, status_changed_at, collected_on, posted_on, paddle_count, notes, method, inbound_tracking, created_at, updated_at)
           VALUES ($1, $2::uuid, 'expected', $3, $4::date, $4::date, $5, $6, 'post', $7, $3, $3) RETURNING id`,
          [reference, clubId, now, value.postedOn, value.paddleCount, value.note ? `From the club: ${value.note}` : null, value.tracking],
        );
        await q.query('UPDATE clubs SET last_activity_at = $2 WHERE id = $1::uuid', [clubId, now]);
        await enqueueClubEmail(q, clubId, 'alert_club_posted', now, { batchId: String(rows[0]!.id) });
        // SCRUM-130: both contacts are told, so a link in the wrong hands is noticed quickly. No link, token or note.
        const told = await enqueueClubContactsEmail(q, clubId, 'club_posted', now, { batchId: String(rows[0]!.id), boxEvent: 'announced' });
        // A club with no email address on file can't be told; the box still stands, but say so in the log.
        if (told === 0) log('club_contacts_not_notified', { club: clubId, template: 'club_posted' });
        return { reference };
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  throw new ClubError('reference_clash', 'Couldn’t make a unique reference; try again.');
}

/**
 * The box arrived: the real count, the day (the turnaround counts from it), the turnaround and any
 * return label. The batch is Collected and the club is emailed its receipt with the club link.
 */
export async function confirmArrival(
  db: Db,
  args: { reference: string; arrivedOn: string; paddleCount: number; turnaroundDays: number; returnLabel: boolean; now: Date },
): Promise<void> {
  if (!isRealDate(args.arrivedOn)) throw new ClubError('bad_date', 'Give the day the box arrived.');
  if (args.arrivedOn > sydneyDate(args.now)) throw new ClubError('future_date', 'The arrival date can’t be in the future.');
  if (!Number.isInteger(args.paddleCount) || args.paddleCount < 1 || args.paddleCount > MAX_BATCH_PADDLES) {
    throw new ClubError('bad_count', `The paddle count must be a whole number from 1 to ${MAX_BATCH_PADDLES}.`);
  }
  const t = args.turnaroundDays;
  if (!Number.isInteger(t) || t < TURNAROUND_MIN || t > TURNAROUND_MAX) {
    throw new ClubError('turnaround_invalid', `The turnaround is a whole number of business days, ${TURNAROUND_MIN} to ${TURNAROUND_MAX}.`);
  }
  await db.tx(async (q) => {
    const { rows: b } = await q.query<{ posted_on: string | null; status: string; club_status: string }>(
      'SELECT b.posted_on::text AS posted_on, b.status, c.status AS club_status FROM batches b JOIN clubs c ON c.id = b.club_id WHERE b.reference = $1 FOR UPDATE OF b',
      [args.reference],
    );
    if (!b[0]) throw new ClubError('no_batch', 'No such batch.');
    // As for recording a batch: an inactive club's box is rejected (or the club reactivated) instead.
    if (b[0].club_status !== 'active') throw new ClubError('club_inactive', 'This club isn’t active: reactivate it, or reject the box.');
    if (b[0].status !== 'expected') throw new ClubError('not_expected', 'Only a box still on its way can be confirmed as arrived.');
    if (b[0].posted_on && args.arrivedOn < b[0].posted_on) throw new ClubError('before_posting', 'The arrival date can’t be before the day the club posted it.');
    const { rows } = await q.query<{ id: string; club_id: string }>(
      `UPDATE batches SET status = 'collected', collected_on = $2::date, paddle_count = $3, turnaround_days = $4, return_label = $5, status_changed_at = $6, updated_at = $6
        WHERE reference = $1 AND status = 'expected' RETURNING id, club_id`,
      [args.reference, args.arrivedOn, args.paddleCount, t, args.returnLabel, args.now],
    );
    const { id, club_id } = rows[0]!;
    await enqueueClubCrmSync(q, club_id, args.now);
    // As for a batch recorded in admin (SCRUM-111): the club's contacts get their receipt with the link.
    if ((await enqueueClubLinkEmails(q, club_id, args.now, 'batch', { batchId: String(id) })) > 0) await logLinkEvent(q, club_id, 'batch', args.now);
  });
}

/** A box that never came, or wasn't agreed: cancelled, with the reason the club is emailed. */
export async function rejectPostedBox(db: Db, args: { reference: string; reason: string; now: Date }): Promise<void> {
  const reason = cleanText(args.reason);
  if (!reason || reason.length > MAX_REJECT_REASON) throw new ClubError('bad_reason', `Give the reason the club will see (up to ${MAX_REJECT_REASON} characters).`);
  await db.tx(async (q) => {
    const { rows } = await q.query<{ id: string; club_id: string }>(
      `UPDATE batches SET status = 'cancelled', cancel_reason = $2, status_changed_at = $3, updated_at = $3 WHERE reference = $1 AND status = 'expected' RETURNING id, club_id`,
      [args.reference, reason, args.now],
    );
    if (!rows[0]) {
      const { rows: found } = await q.query('SELECT 1 FROM batches WHERE reference = $1', [args.reference]);
      throw found.length ? new ClubError('not_expected', 'Only a box still on its way can be rejected.') : new ClubError('no_batch', 'No such batch.');
    }
    await enqueueClubContactsEmail(q, rows[0].club_id, 'club_posted', args.now, { batchId: String(rows[0].id) });
  });
}

/** The "I've posted a box" part of the club's page. */
export interface ClubPagePosting {
  canPost: boolean;
  blockText: string | null;
  earliest: string;
  latest: string;
}

export async function postingSection(q: Queryable, clubId: string, now: Date): Promise<ClubPagePosting> {
  const today = sydneyDate(now);
  const block = await postBlock(q, clubId);
  return { canPost: block === null, blockText: block ? POST_BLOCK_TEXT[block] : null, earliest: daysBefore(today, MAX_POSTED_DAYS_AGO), latest: today };
}
