/**
 * HubSpot implementation of the CRM mirror (SCRUM-74), over HubSpot's CRM v3 REST API with a
 * service key. Free CRM: the single default deal pipeline, with one stage per order status, and
 * three custom deal properties. Both are defined here as code and applied by
 * `src/cli/hubspot-setup.ts` (AC5).
 *
 * Errors carry an HTTP status or network error name only, never HubSpot's message, which can
 * quote the request (an email address, say).
 */
import { PIPELINE_STAGES, type ClubIds, type CrmAdapter, type CrmBatchDeal, type CrmClubContact, type CrmCompany, type CrmContact, type CrmDeal, type CrmIds } from './crm.js';

export class HubSpotError extends Error {
  constructor(
    readonly status: number | null,
    readonly code: string,
    readonly permanent: boolean,
  ) {
    super(`HubSpot request failed: ${code}`);
    this.name = 'HubSpotError';
  }
}

export interface HubSpotClient {
  request<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T>;
}

/**
 * Why a request never got an answer, as a short code: Node's fetch only says "TypeError: fetch
 * failed" and keeps the reason (ENOTFOUND, ECONNREFUSED, a timeout, a certificate error) in
 * `cause`. Codes and error names only: never a message, which could quote a URL or header.
 */
export function networkCause(err: unknown): string {
  const e = err as { name?: string; code?: string; cause?: { code?: string; name?: string; cause?: { code?: string } } } | null;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timeout';
  const code = e?.cause?.code ?? e?.cause?.cause?.code ?? e?.code ?? e?.cause?.name ?? e?.name ?? 'error';
  return String(code).replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'error';
}

export function hubspotClient(token: string, base = 'https://api.hubapi.com', fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): HubSpotClient {
  const root = base.replace(/\/$/, '');
  return {
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      let res: Response;
      try {
        res = await fetchImpl(`${root}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            'User-Agent': 'picklemypaddle-integrations',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new HubSpotError(null, `network:${networkCause(err)}`, false);
      }
      if (res.status === 204) return undefined as T;
      if (res.ok) return (await res.json()) as T;
      // 429 (rate limit: 100 requests per 10 s) and 5xx are worth retrying; other 4xx are not.
      throw new HubSpotError(res.status, `http:${res.status}${await errorCodes(res)}`, !(res.status === 429 || res.status >= 500));
    },
  };
}

/**
 * Why HubSpot refused, as its own codes only: the category (VALIDATION_ERROR) and any error codes in
 * the message (INVALID_EMAIL), like ":VALIDATION_ERROR:INVALID_EMAIL". Never the message itself, which
 * can hold the customer's address. Empty if the body says nothing usable.
 */
export async function errorCodes(res: Response): Promise<string> {
  let body: { category?: unknown; message?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return '';
  }
  const codes: string[] = [];
  if (typeof body?.category === 'string' && /^[A-Z_]{2,40}$/.test(body.category)) codes.push(body.category);
  if (typeof body?.message === 'string') {
    for (const m of body.message.matchAll(/\\?"error\\?"\s*:\s*\\?"([A-Z_]{2,40})\\?"/g)) if (!codes.includes(m[1]!)) codes.push(m[1]!);
  }
  return codes.slice(0, 4).map((c) => `:${c}`).join('');
}

// ── What we define in HubSpot (AC5) ───────────────────────────────────────────

export const PIPELINE_ID = 'default';
export const PROPERTY_GROUP = { name: 'picklemypaddle', label: 'PickleMyPaddle' } as const;

export interface PropertyDef {
  name: string;
  label: string;
  type: 'string' | 'number' | 'bool' | 'date';
  fieldType: 'text' | 'textarea' | 'number' | 'booleancheckbox' | 'date';
  description: string;
  options?: { label: string; value: string; displayOrder: number }[];
}

/** The HubSpot objects we keep properties on. */
export type CrmObject = 'deals' | 'contacts' | 'companies';

const yesNo = [
  { label: 'Yes', value: 'true', displayOrder: 0 },
  { label: 'No', value: 'false', displayOrder: 1 },
];

export const DEAL_PROPERTIES: readonly PropertyDef[] = [
  { name: 'pmp_reference', label: 'Order reference', type: 'string', fieldType: 'text', description: 'PickleMyPaddle order reference (PMP-…). Set by the integrations service.' },
  { name: 'pmp_paddle_count', label: 'Paddles', type: 'number', fieldType: 'number', description: 'Number of paddles in the order. Set by the integrations service.' },
  {
    name: 'pmp_is_test',
    label: 'Test order',
    type: 'bool',
    fieldType: 'booleancheckbox',
    description: 'A TEST order placed outside production. Set by the integrations service.',
    options: yesNo,
  },
  // SCRUM-63 follow-up (3 Nov 2026): how the amount is made up, for sales figures by discount code.
  { name: 'pmp_regrit_aud', label: 'Re-grit (A$)', type: 'number', fieldType: 'number', description: 'Re-grit price for all paddles before any discount, A$. Fixed at Accept (an estimate before). Set by the integrations service.' },
  { name: 'pmp_discount_code', label: 'Discount code', type: 'string', fieldType: 'text', description: 'The discount code on the order, if any. Set by the integrations service.' },
  { name: 'pmp_discount_aud', label: 'Discount (A$)', type: 'number', fieldType: 'number', description: 'Taken off the re-grit by the discount code, A$. Fixed at Accept (an estimate before). Set by the integrations service.' },
  { name: 'pmp_postage_aud', label: 'Return postage (A$)', type: 'number', fieldType: 'number', description: 'Return postage charged, A$. Empty until Accept. Set by the integrations service.' },
  { name: 'pmp_gst_aud', label: 'GST included (A$)', type: 'number', fieldType: 'number', description: 'GST included in the amount, A$ (0 while not GST-registered). Empty until Accept. Set by the integrations service.' },
  // SCRUM-80: whether the customer left a review for this order.
  {
    name: 'pmp_reviewed',
    label: 'Reviewed',
    type: 'bool',
    fieldType: 'booleancheckbox',
    description: 'The customer left a review for this order. Set by the integrations service.',
    options: yesNo,
  },
  // SCRUM-85 UAT (6 Nov 2026): a deal's created date is when the sync made it, not when the club's batch was collected.
  { name: 'pmp_collected_on', label: 'Collected on', type: 'date', fieldType: 'date', description: 'The day the club batch was collected. Set by the integrations service.' },
];

/** SCRUM-80: on the contact, so a later "discount for reviewers" can key on the customer. */
export const CONTACT_PROPERTIES: readonly PropertyDef[] = [
  {
    name: 'pmp_has_reviewed',
    label: 'Has reviewed',
    type: 'bool',
    fieldType: 'booleancheckbox',
    description: 'This customer has left a review for at least one PickleMyPaddle order. Set by the integrations service.',
    options: yesNo,
  },
];

/** SCRUM-85: on the club's company, so a lost company ID can be found again. */
export const COMPANY_PROPERTIES: readonly PropertyDef[] = [
  { name: 'pmp_club_id', label: 'Club ID', type: 'string', fieldType: 'text', description: 'PickleMyPaddle club ID. Set by the integrations service.' },
  { name: 'pmp_club_stage', label: 'Club stage', type: 'string', fieldType: 'text', description: 'Where the club is in the pipeline: Lead, Meeting arranged, Agreement sent, Active or Inactive. Set by the integrations service.' },
  { name: 'pmp_club_meeting', label: 'Club meeting', type: 'string', fieldType: 'text', description: 'The meeting arranged with the club: date, then time and length if set. Set by the integrations service.' },
  { name: 'pmp_club_fulfilment', label: 'Club pickup or post', type: 'string', fieldType: 'text', description: 'How the club\'s batches travel: local pickup and drop-off, or post. From the service area, or Attila\'s override. Set by the integrations service.' },
  // SCRUM-125: the enquiry's own words, here rather than on the admin club page.
  { name: 'pmp_club_enquiry_message', label: 'Club enquiry message', type: 'string', fieldType: 'textarea', description: 'What the club wrote in the "Talk to us about your club" form. Set by the integrations service.' },
  { name: 'pmp_club_preferred_times', label: 'Club preferred meeting times', type: 'string', fieldType: 'textarea', description: 'When the club said it would like to meet, from the "Talk to us about your club" form. Set by the integrations service.' },
  {
    name: 'pmp_is_test',
    label: 'Test club',
    type: 'bool',
    fieldType: 'booleancheckbox',
    description: 'A TEST club made outside production. Set by the integrations service.',
    options: yesNo,
  },
];

export const PROPERTIES: Readonly<Record<CrmObject, readonly PropertyDef[]>> = { deals: DEAL_PROPERTIES, contacts: CONTACT_PROPERTIES, companies: COMPANY_PROPERTIES };
const OBJECT_WORD: Record<CrmObject, string> = { deals: 'deal', contacts: 'contact', companies: 'company' };

/** HubSpot's own association type: deal → contact. */
const DEAL_TO_CONTACT = 3;

// ── The adapter ───────────────────────────────────────────────────────────────

interface Stage {
  id: string;
  label: string;
  displayOrder: number;
  metadata?: { probability?: string };
}
interface Pipeline {
  id: string;
  stages: Stage[];
}

const norm = (s: string) => s.trim().toLowerCase();

export function hubspotAdapter(client: HubSpotClient): CrmAdapter & { stageIds(scope?: 'order' | 'club' | 'all'): Promise<Record<string, string>> } {
  let cached: Record<string, string> | null = null;

  /**
   * Stage IDs by key: an order status, or `club:<batch status>` (SCRUM-85). Only the stages the
   * caller needs must exist, so a portal set up before clubs keeps mirroring orders, and a club
   * sync fails on its own until the setup script has added the club stages.
   */
  async function stageIds(scope: 'order' | 'club' | 'all' = 'all'): Promise<Record<string, string>> {
    const wanted = PIPELINE_STAGES.filter((s) => scope === 'all' || s.key.startsWith('club:') === (scope === 'club'));
    if (cached && wanted.every((s) => cached![s.key])) return cached;
    const pipeline = await client.request<Pipeline>('GET', `/crm/v3/pipelines/deals/${PIPELINE_ID}`);
    const byLabel = new Map(pipeline.stages.map((s) => [norm(s.label), s.id]));
    const out: Record<string, string> = {};
    for (const stage of PIPELINE_STAGES) {
      const id = byLabel.get(norm(stage.label));
      if (id) out[stage.key] = id;
    }
    // A wanted stage missing from HubSpot means the setup script hasn't run against this portal.
    if (!wanted.every((s) => out[s.key])) throw new HubSpotError(null, 'stage_missing', true);
    cached = out;
    return out;
  }

  const contactProperties = (c: CrmContact) => ({
    email: c.email,
    firstname: c.firstName,
    lastname: c.lastName,
    phone: c.phone ?? '',
    city: c.suburb,
    state: c.state,
    zip: c.postcode,
    pmp_has_reviewed: String(c.hasReviewed),
  });

  /** Cents → "11.70": always two decimals, never rounded to whole dollars. */
  const aud = (cents: number) => (cents / 100).toFixed(2);
  const dealProperties = (d: CrmDeal, stageId: string) => ({
    dealname: d.name,
    amount: aud(d.amountCents),
    pipeline: PIPELINE_ID,
    dealstage: stageId,
    pmp_reference: d.reference,
    pmp_paddle_count: String(d.paddleCount),
    pmp_is_test: String(d.isTest),
    pmp_reviewed: String(d.reviewed),
    pmp_regrit_aud: aud(d.regritCents),
    pmp_discount_code: d.discountCode ?? '',
    pmp_discount_aud: aud(d.discountCents),
    pmp_postage_aud: d.postageCents === null ? '' : aud(d.postageCents),
    pmp_gst_aud: d.gstCents === null ? '' : aud(d.gstCents),
  });

  async function upsertContact(c: CrmContact): Promise<string> {
    const r = await client.request<{ results: { id: string }[] }>('POST', '/crm/v3/objects/contacts/batch/upsert', {
      inputs: [{ idProperty: 'email', id: c.email, properties: contactProperties(c) }],
    });
    const id = r.results?.[0]?.id;
    if (!id) throw new HubSpotError(null, 'contact_upsert_empty', false);
    return id;
  }

  async function findDeal(reference: string): Promise<string | null> {
    const r = await client.request<{ results: { id: string }[] }>('POST', '/crm/v3/objects/deals/search', {
      filterGroups: [{ filters: [{ propertyName: 'pmp_reference', operator: 'EQ', value: reference }] }],
      properties: ['pmp_reference'],
      limit: 1,
    });
    return r.results?.[0]?.id ?? null;
  }

  const associate = (dealId: string, contactId: string) =>
    client.request('PUT', `/crm/v4/objects/deals/${dealId}/associations/default/contacts/${contactId}`);
  /** HubSpot's default association between two records (no type IDs to keep in step). */
  const link = (from: 'deals' | 'companies', fromId: string, to: 'contacts' | 'companies', toId: string) =>
    client.request('PUT', `/crm/v4/objects/${from}/${fromId}/associations/default/${to}/${toId}`);

  /** Removes every link between a record and a contact; a record or link already gone is fine. */
  const unlink = async (from: 'deals' | 'companies', fromId: string, contactId: string) => {
    try {
      await client.request('DELETE', `/crm/v4/objects/${from}/${fromId}/associations/contacts/${contactId}`);
    } catch (err) {
      if (!(err instanceof HubSpotError && err.status === 404)) throw err;
    }
  };

  // ── SCRUM-85: clubs ──
  async function upsertClubContact(c: CrmClubContact): Promise<string> {
    if (c.fromPublicForm) {
      // A name typed into the public form never overwrites one that's already in HubSpot.
      const existing = await client.request<{ results: { id: string }[] }>('POST', '/crm/v3/objects/contacts/search', {
        filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: c.email }] }],
        properties: ['email'],
        limit: 1,
      });
      if (existing.results?.[0]?.id) return existing.results[0].id;
    }
    // Name and email only: a billing contact who is also a customer keeps their other details.
    const r = await client.request<{ results: { id: string }[] }>('POST', '/crm/v3/objects/contacts/batch/upsert', {
      inputs: [{ idProperty: 'email', id: c.email, properties: { email: c.email, firstname: c.firstName, lastname: c.lastName } }],
    });
    const id = r.results?.[0]?.id;
    if (!id) throw new HubSpotError(null, 'contact_upsert_empty', false);
    return id;
  }

  async function findCompany(clubId: string): Promise<string | null> {
    const r = await client.request<{ results: { id: string }[] }>('POST', '/crm/v3/objects/companies/search', {
      filterGroups: [{ filters: [{ propertyName: 'pmp_club_id', operator: 'EQ', value: clubId }] }],
      properties: ['pmp_club_id'],
      limit: 1,
    });
    return r.results?.[0]?.id ?? null;
  }

  /** Update the record we know about, else find it again, else create it. Returns its ID. */
  async function upsert(object: 'companies' | 'deals', known: string | undefined, find: () => Promise<string | null>, properties: Record<string, string>): Promise<{ id: string; isNew: boolean }> {
    if (known) {
      try {
        await client.request('PATCH', `/crm/v3/objects/${object}/${known}`, { properties });
        return { id: known, isNew: false };
      } catch (err) {
        if (!(err instanceof HubSpotError && err.status === 404)) throw err;
      }
    }
    const found = await find();
    if (found) {
      await client.request('PATCH', `/crm/v3/objects/${object}/${found}`, { properties });
      return { id: found, isNew: true };
    }
    const created = await client.request<{ id: string }>('POST', `/crm/v3/objects/${object}`, { properties });
    return { id: created.id, isNew: true };
  }

  const companyProperties = (c: CrmCompany) => ({ name: c.name, pmp_club_id: c.clubId, pmp_club_stage: c.stage, pmp_club_meeting: c.meeting, pmp_club_fulfilment: c.fulfilment, pmp_club_enquiry_message: c.enquiryMessage, pmp_club_preferred_times: c.preferredTimes, pmp_is_test: String(c.isTest) });
  const batchDealProperties = (d: CrmBatchDeal, stageId: string) => ({
    dealname: d.name,
    amount: aud(d.amountCents),
    pipeline: PIPELINE_ID,
    dealstage: stageId,
    pmp_reference: d.reference,
    pmp_paddle_count: String(d.paddleCount),
    pmp_collected_on: d.collectedOn,
    pmp_is_test: String(d.isTest),
  });

  return {
    name: 'hubspot',
    stageIds,

    async syncClub(company, contact, deals, known) {
      const stages = await stageIds('club');
      const contactId = await upsertClubContact(contact);
      const co = await upsert('companies', known.companyId, () => findCompany(company.clubId), companyProperties(company));
      const contactChanged = Boolean(known.contactId) && known.contactId !== contactId;
      if (co.isNew || known.contactId !== contactId) await link('companies', co.id, 'contacts', contactId);
      // The billing contact changed: the former one is no longer tied to the club or its batches.
      if (contactChanged) await unlink('companies', co.id, known.contactId!);
      const dealIds: Record<string, string> = {};
      for (const d of deals) {
        const deal = await upsert('deals', known.dealIds[d.reference], () => findDeal(d.reference), batchDealProperties(d, stages[`club:${d.status}`]!));
        if (deal.isNew || co.isNew) await link('deals', deal.id, 'companies', co.id);
        if (deal.isNew || known.contactId !== contactId) await link('deals', deal.id, 'contacts', contactId);
        if (contactChanged) await unlink('deals', deal.id, known.contactId!);
        dealIds[d.reference] = deal.id;
      }
      return { companyId: co.id, contactId, dealIds } satisfies ClubIds;
    },

    async sync(contact, deal, known) {
      const contactId = await upsertContact(contact);
      const properties = dealProperties(deal, (await stageIds('order'))[deal.status]!);

      // Update the deal we know about; if it was deleted in HubSpot, find it again or recreate it.
      let dealId = known.dealId ?? null;
      if (dealId) {
        try {
          await client.request('PATCH', `/crm/v3/objects/deals/${dealId}`, { properties });
        } catch (err) {
          if (!(err instanceof HubSpotError && err.status === 404)) throw err;
          dealId = null;
        }
      }
      // Not known (or gone): one may exist from a sync that crashed before saving its ID.
      let found = false;
      if (!dealId) {
        dealId = await findDeal(deal.reference);
        found = dealId !== null;
        if (dealId) await client.request('PATCH', `/crm/v3/objects/deals/${dealId}`, { properties });
      }
      if (!dealId) {
        const created = await client.request<{ id: string }>('POST', '/crm/v3/objects/deals', {
          properties,
          associations: [{ to: { id: contactId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: DEAL_TO_CONTACT }] }],
        });
        return { contactId, dealId: created.id } satisfies CrmIds;
      }
      if (found || known.contactId !== contactId) await associate(dealId, contactId);
      return { contactId, dealId };
    },

    async deleteContact(id) {
      // GDPR delete: permanent, and HubSpot also blocks the address from being re-created by forms.
      try {
        await client.request('POST', '/crm/v3/objects/contacts/gdpr-delete', { objectId: id });
      } catch (err) {
        if (!(err instanceof HubSpotError && err.status === 404)) throw err;
      }
    },

    async findContactId(email) {
      const r = await client.request<{ results: { id: string }[] }>('POST', '/crm/v3/objects/contacts/search', {
        filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email.trim().toLowerCase() }] }],
        properties: ['email'],
        limit: 1,
      });
      return r.results[0]?.id ?? null;
    },

    async stripDeal(id) {
      // Everything but the name (the reference), the amount and the stage. Its contact is deleted
      // by the same erasure, which removes the association too.
      try {
        await client.request('PATCH', `/crm/v3/objects/deals/${id}`, { properties: { pmp_paddle_count: '', pmp_reviewed: '' } });
      } catch (err) {
        if (!(err instanceof HubSpotError && err.status === 404)) throw err;
      }
    },

    async deleteCompany(id) {
      try {
        await client.request('DELETE', `/crm/v3/objects/companies/${id}`);
      } catch (err) {
        if (!(err instanceof HubSpotError && err.status === 404)) throw err;
      }
    },

    async deleteDeal(id) {
      try {
        await client.request('DELETE', `/crm/v3/objects/deals/${id}`);
      } catch (err) {
        if (!(err instanceof HubSpotError && err.status === 404)) throw err;
      }
    },
  };
}

/** The portal (account) a key belongs to, so staging can prove it's talking to the test portal. */
export async function portalIdOf(client: HubSpotClient): Promise<string> {
  const r = await client.request<{ portalId: number | string }>('GET', '/account-info/v3/details');
  return String(r.portalId);
}

// ── Setup as code (AC5) ───────────────────────────────────────────────────────

export type SetupChange =
  | { kind: 'create_group'; object: CrmObject }
  | { kind: 'create_property'; object: CrmObject; property: PropertyDef }
  | { kind: 'update_property'; object: CrmObject; property: PropertyDef; differences: string[] }
  | { kind: 'create_stage'; status: string; label: string; displayOrder: number; probability: number }
  | { kind: 'update_stage'; status: string; id: string; label: string; displayOrder: number; probability: number; differences: string[] };

export interface SetupPlan {
  changes: SetupChange[];
  /** Stages in the pipeline that aren't ours: left alone, listed so Attila can remove them. */
  unusedStages: string[];
}

interface RemoteProperty {
  name: string;
  label: string;
  type: string;
  fieldType: string;
  groupName: string;
}

export async function planSetup(client: HubSpotClient): Promise<SetupPlan> {
  const changes: SetupChange[] = [];

  for (const object of Object.keys(PROPERTIES) as CrmObject[]) {
    const groups = await client.request<{ results: { name: string }[] }>('GET', `/crm/v3/properties/${object}/groups`);
    if (!groups.results.some((g) => g.name === PROPERTY_GROUP.name)) changes.push({ kind: 'create_group', object });

    for (const p of PROPERTIES[object]) {
      let remote: RemoteProperty | null = null;
      try {
        remote = await client.request<RemoteProperty>('GET', `/crm/v3/properties/${object}/${p.name}`);
      } catch (err) {
        if (!(err instanceof HubSpotError && err.status === 404)) throw err;
      }
      if (!remote) {
        changes.push({ kind: 'create_property', object, property: p });
        continue;
      }
      const differences = [
        remote.label !== p.label ? `label "${remote.label}" → "${p.label}"` : null,
        remote.type !== p.type ? `type ${remote.type} → ${p.type} (HubSpot may refuse; delete the property first)` : null,
        remote.fieldType !== p.fieldType ? `field type ${remote.fieldType} → ${p.fieldType}` : null,
        remote.groupName !== PROPERTY_GROUP.name ? `group ${remote.groupName} → ${PROPERTY_GROUP.name}` : null,
      ].filter((d): d is string => d !== null);
      if (differences.length) changes.push({ kind: 'update_property', object, property: p, differences });
    }
  }

  const pipeline = await client.request<Pipeline>('GET', `/crm/v3/pipelines/deals/${PIPELINE_ID}`);
  const ours = new Set(PIPELINE_STAGES.map((s) => norm(s.label)));
  // Position is checked as order, not as exact numbers: HubSpot numbers stages across the whole
  // pipeline (its own default stages included), so ours land at 1..11 rather than 0..10.
  const found = PIPELINE_STAGES.map((want) => pipeline.stages.find((s) => norm(s.label) === norm(want.label)));
  const present = found.filter((s): s is Stage => s !== undefined);
  const inOrder = present.every((s, i) => i === 0 || present[i - 1]!.displayOrder < s.displayOrder);
  PIPELINE_STAGES.forEach((want, displayOrder) => {
    const status = want.key;
    const have = found[displayOrder];
    if (!have) {
      changes.push({ kind: 'create_stage', status, label: want.label, displayOrder, probability: want.probability });
      return;
    }
    const prob = Number(have.metadata?.probability ?? NaN);
    const differences = [
      have.label !== want.label ? `label "${have.label}" → "${want.label}"` : null,
      !inOrder && have.displayOrder !== displayOrder ? `position ${have.displayOrder} → ${displayOrder}` : null,
      prob !== want.probability ? `probability ${have.metadata?.probability ?? 'unset'} → ${want.probability}` : null,
    ].filter((d): d is string => d !== null);
    if (differences.length) {
      changes.push({ kind: 'update_stage', status, id: have.id, label: want.label, displayOrder, probability: want.probability, differences });
    }
  });
  const unusedStages = pipeline.stages.filter((s) => !ours.has(norm(s.label))).map((s) => s.label);
  return { changes, unusedStages };
}

export async function applySetup(client: HubSpotClient, plan: SetupPlan): Promise<void> {
  for (const c of plan.changes) {
    switch (c.kind) {
      case 'create_group':
        await client.request('POST', `/crm/v3/properties/${c.object}/groups`, { ...PROPERTY_GROUP, displayOrder: -1 });
        break;
      case 'create_property':
        await client.request('POST', `/crm/v3/properties/${c.object}`, { ...c.property, groupName: PROPERTY_GROUP.name });
        break;
      case 'update_property': {
        const { name, ...rest } = c.property;
        await client.request('PATCH', `/crm/v3/properties/${c.object}/${name}`, { ...rest, groupName: PROPERTY_GROUP.name });
        break;
      }
      case 'create_stage':
        await client.request('POST', `/crm/v3/pipelines/deals/${PIPELINE_ID}/stages`, {
          label: c.label,
          displayOrder: c.displayOrder,
          metadata: { probability: String(c.probability) },
        });
        break;
      case 'update_stage':
        await client.request('PATCH', `/crm/v3/pipelines/deals/${PIPELINE_ID}/stages/${c.id}`, {
          label: c.label,
          displayOrder: c.displayOrder,
          metadata: { probability: String(c.probability) },
        });
        break;
    }
  }
}

export function describeChange(c: SetupChange): string {
  switch (c.kind) {
    case 'create_group':
      return `create ${OBJECT_WORD[c.object]} property group "${PROPERTY_GROUP.label}"`;
    case 'create_property':
      return `create ${OBJECT_WORD[c.object]} property ${c.property.name} ("${c.property.label}", ${c.property.type})`;
    case 'update_property':
      return `update ${OBJECT_WORD[c.object]} property ${c.property.name}: ${c.differences.join('; ')}`;
    case 'create_stage':
      return `create stage "${c.label}" at position ${c.displayOrder} (probability ${c.probability})`;
    case 'update_stage':
      return `update stage "${c.label}": ${c.differences.join('; ')}`;
  }
}
