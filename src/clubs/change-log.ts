/**
 * The Club Change Log (SCRUM-125, decided 10 Dec 2026): what happened to a club, for the admin's club
 * page. Each entry has a type, a time, who made it (admin, the club or the system) and its details.
 *
 *  - Details are JSON, shown on one line with the key fields first (`detailsLine`).
 *  - Never a person's name, an email address or a phone number: changes to those are logged as
 *    "changed" only. One exception, decided by Attila (10 Dec 2026): who replied "I agree". The lead's message and preferred times are kept, as the club wrote them, in the
 *    "Lead received" entry (they are also on the company in HubSpot).
 *  - Entries are written in the same transaction as the change, and never edited.
 */
import type { Queryable } from '../db/db.js';

export const CHANGE_TYPES = [
  'lead_received', 'club_details', 'method', 'status', 'meeting', 'agreement_sent', 'agreement_accepted',
  'link_sent', 'link_replaced', 'link_requested', 'link_welcome', 'link_batch',
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

export const CHANGE_TYPE_LABELS: Record<ChangeType, string> = {
  lead_received: 'Lead received',
  club_details: 'Club details',
  method: 'Pickup or post method',
  status: 'Status',
  meeting: 'Meeting',
  agreement_sent: 'Agreement sent',
  agreement_accepted: 'Agreement accepted',
  link_sent: 'Club link sent',
  link_replaced: 'Club link replaced',
  link_requested: 'Club link requested',
  link_welcome: 'Club link welcome',
  link_batch: 'Club link sent with a batch email',
};

export const ACTORS = ['admin', 'club', 'system'] as const;
export type Actor = (typeof ACTORS)[number];
export const ACTOR_LABELS: Record<Actor, string> = { admin: 'Admin', club: 'Club', system: 'System' };

/** A value in the details: what a field was and became, or just that it changed (personal details). */
export type DetailValue = string | number | boolean | null | { from: unknown; to: unknown } | Record<string, unknown>;
export type Details = Record<string, DetailValue>;

/** Shown as "changed", never with its values: names, email addresses, phone numbers and free-text notes. */
export const CHANGED_ONLY = 'changed';

export interface ChangeEntry {
  id: string;
  type: ChangeType;
  actor: Actor;
  details: Details;
  at: Date;
}

export async function logClubChange(q: Queryable, clubId: string, type: ChangeType, actor: Actor, details: Details, at: Date): Promise<void> {
  await q.query('INSERT INTO club_change_log (club_id, type, actor, details, at) VALUES ($1::uuid, $2, $3, $4::jsonb, $5)', [
    clubId, type, actor, JSON.stringify(details), at,
  ]);
}

/** The most a club page reads: far more than a club makes in years. */
export const MAX_LOG_ENTRIES = 5000;

export async function clubChangeLog(q: Queryable, clubId: string): Promise<ChangeEntry[]> {
  const { rows } = await q.query<{ id: string; type: ChangeType; actor: Actor; details: Details | string; at: Date }>(
    'SELECT id, type, actor, details, at FROM club_change_log WHERE club_id = $1::uuid ORDER BY at DESC, id DESC LIMIT $2',
    [clubId, MAX_LOG_ENTRIES],
  );
  return rows.map((r) => ({
    id: String(r.id), type: r.type, actor: r.actor, at: new Date(r.at),
    // The driver may hand jsonb back parsed or as text.
    details: typeof r.details === 'string' ? (JSON.parse(r.details) as Details) : r.details,
  }));
}

/** The order keys are shown in: the ones that say what happened first, the rest after, alphabetically. */
const KEY_ORDER = [
  'from', 'to', 'added', 'version', 'acceptedOn', 'acceptedBy', 'resent', 'meetingOn', 'meetingTime', 'meetingMinutes',
  'name', 'suburb', 'postcode', 'members', 'method', 'serviceArea', 'abn',
  'billingName', 'billingEmail', 'billingAddress', 'contactName', 'contactEmail', 'contactPhone', 'notes',
  'preferredTimes', 'message', 'backfilled',
];
const rank = (k: string) => {
  const i = KEY_ORDER.indexOf(k);
  return i === -1 ? KEY_ORDER.length : i;
};
const ordered = (v: unknown): unknown => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const keys = Object.keys(v as object).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return Object.fromEntries(keys.map((k) => [k, ordered((v as Record<string, unknown>)[k])]));
};

/** The details as one line of JSON, key fields first. Line breaks in the club's text become \n, so it stays one line. */
export const detailsLine = (d: Details): string => JSON.stringify(ordered(d));

export const MAX_LOG_SEARCH = 100;

/** Search on the type (its words or its key) and the details' JSON, ignoring case. */
export function matchesLogSearch(e: ChangeEntry, search: string): boolean {
  const s = search.trim().toLowerCase();
  if (!s) return true;
  return CHANGE_TYPE_LABELS[e.type].toLowerCase().includes(s) || e.type.includes(s) || ACTOR_LABELS[e.actor].toLowerCase() === s || detailsLine(e.details).toLowerCase().includes(s);
}

/** A field's change for the log: from and to, or "changed" for the personal ones. Undefined if it didn't change. */
export function fieldChange(before: unknown, after: unknown, personal: boolean): DetailValue | undefined {
  const norm = (v: unknown) => (v === undefined || v === '' ? null : v);
  if (norm(before) === norm(after)) return undefined;
  return personal ? CHANGED_ONLY : { from: norm(before), to: norm(after) };
}
