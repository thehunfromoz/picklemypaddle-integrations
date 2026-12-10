/**
 * The admin club page's one details form (SCRUM-125, decided 10 Dec 2026): the club's name and billing
 * details, its contact, venue, rough size and Method (pickup or post), saved together.
 *
 *  - Billing details are needed once the club is a customer (Active or Inactive); before that they are
 *    all given or all left empty (a lead has none until it agrees).
 *  - A changed venue works out the service area's default again (SCRUM-102); the Method override wins.
 *  - Each save writes one "Club details" entry to the Change Log with what changed (from and to), and a
 *    "Pickup or post method" entry if the override changed. Names, email addresses, phone numbers,
 *    the billing address and the notes are logged as "changed" only.
 */
import type { Db } from '../db/db.js';
import { enqueueClubCrmSync } from '../crm/sync.js';
import { fieldChange, logClubChange, type Details } from './change-log.js';
import { allowedHere, ClubError, validateClub, type ClubInput, type EmailGuard } from './clubs.js';
import { MAX_MEMBERS } from './leads.js';
import type { ClubStatus } from './model.js';
import { checkServiceArea, SERVICE_AREA_VERSION, type Fulfilment } from './service-area.js';

export const DETAIL_FIELDS = [
  'name', 'billingName', 'billingEmail', 'billingAddress', 'abn', 'notes',
  'contactName', 'contactEmail', 'contactPhone', 'suburb', 'postcode', 'memberCount', 'fulfilment',
] as const;
export type DetailsForm = Partial<Record<(typeof DETAIL_FIELDS)[number], string | null>>;

/** The form's values for a club as saved: what the page shows before any edit. */
export function detailsFormOf(c: {
  name: string; billingName: string | null; billingEmail: string | null; billingAddress: string | null; abn: string | null; notes: string | null;
  contactName: string | null; contactEmail: string | null; contactPhone: string | null; suburb: string | null; venuePostcode: string | null;
  memberCount: number | null; fulfilmentOverride: Fulfilment | null;
}): DetailsForm {
  return {
    name: c.name, billingName: c.billingName, billingEmail: c.billingEmail, billingAddress: c.billingAddress, abn: c.abn, notes: c.notes,
    contactName: c.contactName, contactEmail: c.contactEmail, contactPhone: c.contactPhone, suburb: c.suburb, postcode: c.venuePostcode,
    memberCount: c.memberCount === null ? null : String(c.memberCount), fulfilment: c.fulfilmentOverride ?? '',
  };
}

export interface ClubDetails {
  name: string;
  billing: Omit<ClubInput, 'name' | 'notes' | 'abn'> | null;
  abn: string | null;
  notes: string | null;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  venue: { suburb: string; postcode: string } | null;
  memberCount: number | null;
  /** The admin's override; null uses the service area's default. */
  fulfilment: Fulfilment | null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9 +()\-.]{6,25}$/;
const clean = (v: string | null | undefined) => (v ?? '').trim();
const isCustomerStatus = (s: ClubStatus) => s === 'active' || s === 'inactive';

/**
 * Checks and tidies the form. Throws ClubError with a message for Attila. The contact's email is held
 * to the staging allow-list only when it changes (`savedContactEmail`): one that came in with the
 * enquiry never stops the rest of the form being saved.
 */
export function validateClubDetails(form: DetailsForm, status: ClubStatus, guard: EmailGuard, savedContactEmail: string | null = null): ClubDetails {
  const anyBilling = !!(clean(form.billingName) || clean(form.billingEmail) || clean(form.billingAddress));
  if (!anyBilling && isCustomerStatus(status)) throw new ClubError('bad_billing_name', 'Give the billing contact’s name (up to 120 characters).');
  // The billing rules, ABN and notes are the Add-a-club form's; a lead may leave billing empty.
  const base = validateClub(
    anyBilling ? form : { ...form, billingName: '-', billingEmail: 'lead@example.com', billingAddress: '-' },
    guard,
  );
  const contactName = clean(form.contactName);
  const contactEmail = clean(form.contactEmail).toLowerCase();
  const contactPhone = clean(form.contactPhone);
  if (contactName.length > 120) throw new ClubError('bad_contact_name', 'The contact’s name can be up to 120 characters.');
  if (contactEmail && (!EMAIL_RE.test(contactEmail) || contactEmail.length > 254)) throw new ClubError('bad_contact_email', 'Give a valid contact email address, or leave it empty.');
  if (contactEmail && contactEmail !== savedContactEmail && !allowedHere(contactEmail, guard)) {
    throw new ClubError('email_not_allowed', 'This isn’t production, so the contact’s email must be one of your own allow-listed addresses (EMAIL_ALLOWLIST) or an example.com or .test address.');
  }
  if (contactPhone && !PHONE_RE.test(contactPhone)) throw new ClubError('bad_contact_phone', 'Give a phone number, or leave it empty.');
  const suburb = clean(form.suburb).replace(/\s+/g, ' ');
  const postcode = clean(form.postcode);
  if ((suburb || postcode) && (suburb.length < 2 || suburb.length > 100)) throw new ClubError('bad_venue', 'Enter the venue suburb.');
  if ((suburb || postcode) && !/^\d{4}$/.test(postcode)) throw new ClubError('bad_venue', 'The postcode is 4 digits, like 2077.');
  const members = clean(form.memberCount);
  const memberCount = members ? (/^\d{1,6}$/.test(members) ? Number(members) : NaN) : null;
  if (memberCount !== null && !(memberCount >= 1 && memberCount <= MAX_MEMBERS)) throw new ClubError('bad_members', 'Rough size: a number of members, like 40, or leave it empty.');
  // Emails, the agreement and HubSpot need an address: the billing email, or else the contact's.
  if (!anyBilling && !contactEmail) throw new ClubError('no_email', 'Give the contact’s email, or the billing details: the club’s emails go there.');
  const f = clean(form.fulfilment);
  if (f !== '' && f !== 'local' && f !== 'postal') throw new ClubError('bad_fulfilment', 'Choose local pickup, post, or the default.');
  return {
    name: base.name,
    billing: anyBilling ? { billingName: base.billingName, billingEmail: base.billingEmail, billingAddress: base.billingAddress } : null,
    abn: base.abn,
    notes: base.notes,
    contactName: contactName || null,
    contactEmail: contactEmail || null,
    contactPhone: contactPhone || null,
    venue: suburb ? { suburb, postcode } : null,
    memberCount,
    fulfilment: (f || null) as Fulfilment | null,
  };
}

interface Row {
  status: ClubStatus;
  name: string;
  billing_name: string | null;
  billing_email: string | null;
  billing_address: string | null;
  abn: string | null;
  notes: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  suburb: string | null;
  venue_postcode: string | null;
  club_size: number | null;
  fulfilment_default: Fulfilment | null;
  fulfilment_override: Fulfilment | null;
}

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

/**
 * Saves the form, logs what changed and queues the CRM sync, in one transaction. Returns whether the
 * venue changed, whether a contact's email changed (SCRUM-130) and whether the Method override differs from the service area's default (so a changed
 * venue that "did nothing" can be explained), or null if there's no such club.
 */
export async function saveClubDetails(db: Db, id: string, form: DetailsForm, guard: EmailGuard, now: Date): Promise<{ venueChanged: boolean; overridden: boolean; contactEmailChanged: boolean } | null> {
  try {
    return await db.tx(async (q) => {
      const { rows } = await q.query<Row>(
        `SELECT status, name, billing_name, billing_email, billing_address, abn, notes, contact_name, contact_email, contact_phone,
                suburb, venue_postcode, club_size, fulfilment_default, fulfilment_override
           FROM clubs WHERE id = $1::uuid FOR UPDATE`,
        [id],
      );
      const was = rows[0];
      if (!was) return null;
      const d = validateClubDetails(form, was.status, guard, was.contact_email);
      const venueChanged = (d.venue?.suburb ?? null) !== was.suburb || (d.venue?.postcode ?? null) !== was.venue_postcode;
      const area = d.venue ? checkServiceArea(d.venue) : null;
      const fulfilmentDefault: Fulfilment | null = venueChanged ? (area ? (area.inside ? 'local' : 'postal') : null) : was.fulfilment_default;
      await q.query(
        `UPDATE clubs SET name = $2, billing_name = $3, billing_email = $4, billing_address = $5, abn = $6, notes = $7,
                contact_name = $8, contact_email = $9, contact_phone = $10, club_size = $11, updated_at = $12, last_activity_at = $12
          WHERE id = $1::uuid`,
        [id, d.name, d.billing?.billingName ?? null, d.billing?.billingEmail ?? null, d.billing?.billingAddress ?? null, d.abn, d.notes,
          d.contactName, d.contactEmail, d.contactPhone, d.memberCount, now],
      );
      if (venueChanged) {
        await q.query(
          `UPDATE clubs SET suburb = $2, venue_postcode = $3, fulfilment_default = $4, area_version = $5, area_review = $6 WHERE id = $1::uuid`,
          [id, d.venue?.suburb ?? null, d.venue?.postcode ?? null, fulfilmentDefault, area ? SERVICE_AREA_VERSION : null, area?.needsReview ?? false],
        );
      }
      // Key fields first; personal details as "changed" only.
      const change: Details = {};
      const note = (key: string, before: unknown, after: unknown, personal = false) => {
        const v = fieldChange(before, after, personal);
        if (v !== undefined) change[key] = v;
      };
      note('name', was.name, d.name);
      note('suburb', was.suburb, d.venue?.suburb ?? null);
      note('postcode', was.venue_postcode, d.venue?.postcode ?? null);
      note('members', was.club_size === null ? null : Number(was.club_size), d.memberCount);
      note('serviceArea', was.fulfilment_default, fulfilmentDefault);
      note('abn', was.abn, d.abn);
      note('billingName', was.billing_name, d.billing?.billingName ?? null, true);
      note('billingEmail', was.billing_email, d.billing?.billingEmail ?? null, true);
      note('billingAddress', was.billing_address, d.billing?.billingAddress ?? null, true);
      note('contactName', was.contact_name, d.contactName, true);
      note('contactEmail', was.contact_email, d.contactEmail, true);
      note('contactPhone', was.contact_phone, d.contactPhone, true);
      note('notes', was.notes, d.notes, true);
      if (Object.keys(change).length) await logClubChange(q, id, 'club_details', 'admin', change, now);
      if (d.fulfilment !== was.fulfilment_override) {
        await q.query('UPDATE clubs SET fulfilment_override = $2, fulfilment_override_at = $3 WHERE id = $1::uuid', [id, d.fulfilment, d.fulfilment ? now : null]);
        await logClubChange(q, id, 'method', 'admin', { from: was.fulfilment_override ?? 'default', to: d.fulfilment ?? 'default' }, now);
      }
      await enqueueClubCrmSync(q, id, now);
      // SCRUM-130: a changed billing or enquiry email may mean someone has left, so the page offers to Replace the link.
      const contactEmailChanged = 'billingEmail' in change || 'contactEmail' in change;
      return { venueChanged, overridden: !!d.fulfilment && d.fulfilment !== (fulfilmentDefault ?? ''), contactEmailChanged };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new ClubError('duplicate_name', 'There’s already a club with that name.');
    throw err;
  }
}
