/**
 * SCRUM-115 (decided 8 Dec 2026): who pays to post a club's batch back. We pay when at least 2
 * paddles in the batch were re-gritted, as before. When fewer were (one, or none: every paddle
 * unsuitable), the club pays the return postage, unless it put a prepaid return label in the box.
 * Only for clubs that have accepted agreement 0.6 or later: 0.5 promised we pay for every batch, so
 * a club still on it keeps that. Pickup batches have no postage. No imports: any module can use it.
 */
export const RETURN_POSTAGE_FROM_VERSION = 6;
export const RETURN_POSTAGE_FROM_LABEL = '0.6';
/** We pay the return postage when at least this many paddles in the batch were re-gritted. */
export const FREE_RETURN_MIN_REGRITTED = 2;

export type ReturnPostageCase =
  /** The club pays: posted, fewer than 2 re-gritted, no label, agreement 0.6 or later. */
  | 'charged'
  | 'pickup'
  /** 2 or more re-gritted: we pay. */
  | 'ours'
  /** The club included a prepaid return label: it is used. */
  | 'label'
  /** Would be charged, but the club's accepted agreement is older than 0.6 (or none): we pay. */
  | 'old_agreement';

export function returnPostageCase(
  b: { method: 'pickup' | 'post'; returnLabel: boolean; regritted: number },
  acceptedVersion: number | null,
): ReturnPostageCase {
  if (b.method !== 'post') return 'pickup';
  if (b.regritted >= FREE_RETURN_MIN_REGRITTED) return 'ours';
  if (b.returnLabel) return 'label';
  if (acceptedVersion === null || acceptedVersion < RETURN_POSTAGE_FROM_VERSION) return 'old_agreement';
  return 'charged';
}
