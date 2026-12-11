/**
 * The admin's club pages (SCRUM-85): clubs and their billing details, each club's batches, and a
 * batch's page, where it is invoiced, paid, returned or cancelled.
 */
import { versionByNumber } from '../clubs/agreement-versions.js';
import { FREE_RETURN_MIN_REGRITTED, RETURN_POSTAGE_FROM_LABEL, RETURN_POSTAGE_FROM_VERSION, returnPostageCase } from '../clubs/return-postage.js';
import { BATCH_STATUS_LABELS, MAX_RETURN_POSTAGE_REASON, effectiveFulfilment, expectedBackBy, postcodeFromAddress, POSTAGE_ALLOWANCE_MIN, isOverdue, MAX_BATCH_PADDLES, MAX_TRACKING, MAX_CLUB_NOTE, type Batch, type BatchEmail, type BatchStatus, type Club, type ClubStatus } from '../clubs/clubs.js';
import type { AgreementVersion } from '../clubs/agreement-versions.js';
import { BULK_AGREEMENT_STATUSES, MAX_ACCEPTED_BY, MAX_ACCEPTED_NOTE, type AgreementStanding, type ClubAgreement } from '../clubs/agreements.js';
import { MOVES } from '../clubs/leads.js';
import { FULFILMENT_LABELS } from '../clubs/service-area.js';
import { meetingText, STATUS_LABELS } from '../clubs/model.js';
import { CLUB_PROBLEMS, MAX_PAYMENT_REFERENCE, METHOD_LABELS, refundQuestionCents, undecidedRefundIds, type ClubPayment, type ClubRefund } from '../clubs/payments.js';
import { PROBLEM_TEXT } from '../payments/payments.js';
import { documentDate } from '../documents/documents.js';
import { sydneyDate, TURNAROUND_BUSINESS_DAYS, TURNAROUND_MAX, TURNAROUND_MIN } from '../orders/dates.js';
import { type ClubLinkFacts, LINK_EVENT_LABELS, LINK_REQUEST_DAYS, LINK_REQUEST_LOG_PER_DAY, LINK_REQUEST_OUTCOME_LABELS, LINK_REQUEST_OUTCOMES, type ClubLinkEvent, type LinkRequestDay, type LoggedLinkRequest } from '../clubs/link.js';
import { calendarDay, dollars, html, type Html, when } from './html.js';
import { layout, type Flash, type PageContext } from './pages.js';
import { pickupRows } from './pickup-pages.js';
import type { PickupRequest } from '../clubs/pickups.js';
import { ACTOR_LABELS, CHANGE_TYPE_LABELS, detailsLine, matchesLogSearch, MAX_LOG_SEARCH, type ChangeEntry } from '../clubs/change-log.js';
import { detailsFormOf, type DetailsForm } from '../clubs/details.js';
import { pageOf, ROWS_CHOICES, tableBlock } from './table.js';
import { MAX_WRITE_OFF_REASON, type DisputedInvoice, type InvoiceLineStanding, type WriteOff } from '../clubs/write-offs.js';

const csrfField = (ctx: PageContext) => html`<input type="hidden" name="_csrf" value="${ctx.admin.csrf}">`;
const flashBox = (flash?: Flash) =>
  flash ? html`<p class="flash ${flash.kind}" role="${flash.kind === 'error' ? 'alert' : 'status'}">${flash.text}</p>` : '';
const testBadge = (isTest: boolean) => (isTest ? html` <span class="badge test">TEST</span>` : '');
const clubBadge = (c: Club) => html`<span class="badge${c.status === 'lead' || c.status === 'meeting' || c.status === 'agreement_sent' ? ' due' : ''}">${STATUS_LABELS[c.status]}</span>`;

const BATCH_BADGE: Record<BatchStatus, string> = { expected: 'due', collected: 'due', returned: '', invoiced: 'due', paid: '', cancelled: '' };
/** A paid batch that hasn't gone back yet is still the admin's to do (SCRUM-102: the club pays before its batch is returned). */
const toReturn = (b: Pick<Batch, 'status' | 'returnedOn'>) => b.status === 'paid' && !b.returnedOn;
/** SCRUM-101: back with the club, but a refund left money owing again. */
const owingAgain = (b: Pick<Batch, 'status' | 'invoice'>) => b.status === 'returned' && !!b.invoice && b.invoice.balanceCents > 0;
/** SCRUM-116 UAT: written off in full with nothing paid reads "Settled", not "Paid". */
const paidWord = (b: Pick<Batch, 'invoice'>) => (b.invoice?.settledByNote ? 'Settled' : 'Paid');
export const batchStatusLabel = (b: Pick<Batch, 'status' | 'invoice'>) =>
  (b.status === 'paid' ? paidWord(b) : BATCH_STATUS_LABELS[b.status]);
const batchBadge = (b: Pick<Batch, 'status' | 'returnedOn' | 'invoice'>) =>
  toReturn(b)
    ? html`<span class="badge due">${paidWord(b)}: to return</span>`
    : owingAgain(b)
      ? html`<span class="badge due">Returned: ${dollars(b.invoice!.balanceCents)} owing</span>`
      : html`<span class="badge${BATCH_BADGE[b.status] ? ` ${BATCH_BADGE[b.status]}` : ''}">${batchStatusLabel(b)}</span>`;
const overdueBadge = (b: Batch, today: string) => (isOverdue(b, today) ? html` <span class="badge overdue">Overdue</span>` : '');
const problemWords = (p: string) => CLUB_PROBLEMS[p] ?? PROBLEM_TEXT[p] ?? p;

function clubFields(c?: Partial<Club>): Html {
  return html`<label>Club name<input name="name" required maxlength="120" value="${c?.name ?? ''}"></label>
  <label>Billing contact’s name<input name="billingName" required maxlength="120" value="${c?.billingName ?? ''}" autocomplete="off"></label>
  <label>Billing email (invoices go here)<input type="email" name="billingEmail" required maxlength="254" value="${c?.billingEmail ?? ''}" autocomplete="off"></label>
  <label>Billing address<textarea name="billingAddress" required maxlength="400" rows="3">${c?.billingAddress ?? ''}</textarea></label>
  <label>ABN (optional)<input name="abn" inputmode="numeric" maxlength="14" value="${c?.abn ?? ''}" autocomplete="off"></label>
  <label>Notes (only you see them)<textarea name="notes" maxlength="${MAX_CLUB_NOTE}" rows="3">${c?.notes ?? ''}</textarea></label>`;
}

const returnTrackingField = (b: Batch): Html | string =>
  b.method === 'post' ? html`<label>Tracking number for the box back (optional)<input name="returnTracking" maxlength="${MAX_TRACKING}" autocomplete="off"></label>` : '';

/** Where a disputed invoice's entry is: on its club's page, under Disputed invoices. */
export const disputedAnchor = (invoiceNumber: string) => `disputed-${invoiceNumber}`;

const amount = (cents: number | undefined) => (cents ? dollars(cents) : '—');

/**
 * A club's batches (SCRUM-116 UAT): the invoice as issued, what adjustment notes took off it, what the
 * club is charged and has paid (less money paid back), and what is owing; a disputed invoice links to
 * its entry under Disputed invoices.
 */
function batchRows(batches: Batch[], withClub: boolean, today: string): Html {
  return html`<table class="list" data-testid="batch-rows">
<thead><tr><th scope="col">Batch</th>${withClub ? html`<th scope="col">Club</th>` : ''}<th scope="col">Collected</th><th scope="col" class="num">Paddles</th><th scope="col">Status</th><th scope="col">Invoice</th><th scope="col" class="num">Invoiced</th><th scope="col" class="num">Written off</th><th scope="col" class="num">Charged</th><th scope="col" class="num">Paid</th><th scope="col" class="num">Owing</th></tr></thead>
<tbody>${batches.map((b) => {
    const i = b.invoice;
    return html`<tr><td><a href="/admin/batches/${b.reference}"><span class="ref">${b.reference}</span></a></td>${
      withClub ? html`<td><a href="/admin/clubs/${b.clubId}">${b.clubName}</a></td>` : ''
    }<td>${calendarDay(b.collectedOn)}</td><td class="num">${b.paddleCount}</td><td>${batchBadge(b)}${overdueBadge(b, today)}</td><td>${
      i
        ? html`<a href="/admin/documents/${i.number}">${i.number}</a>${
            i.writtenOffCents > 0 ? html` <a class="badge due" href="/admin/clubs/${b.clubId}?inv=${i.number}#${disputedAnchor(i.number)}">Disputed</a>` : ''
          }`
        : '—'
    }</td><td class="num">${i ? dollars(i.totalCents) : '—'}</td><td class="num">${amount(i?.writtenOffCents)}</td><td class="num">${i ? dollars(i.chargedCents) : '—'}</td><td class="num">${
      i ? (i.paidCents > 0 ? dollars(i.paidCents) : '—') : '—'
    }</td><td class="num">${i && i.balanceCents > 0 ? dollars(i.balanceCents) : '—'}</td></tr>`;
  })}</tbody></table>`;
}

export interface ClubsPageExtras {
  /** SCRUM-111: each club's agreement standing, by club id. */
  standings: Map<string, AgreementStanding>;
  /** The version "Send latest agreement" sends; null when none is approved (production). */
  live: AgreementVersion | null;
  /** SCRUM-111: "Email me my club link" requests, per day, today first. */
  linkRequests: LinkRequestDay[];
  /** SCRUM-116: clubs with at least one disputed (written-off) invoice. */
  disputed?: Set<string>;
}

const isCustomer = (c: Club) => c.status === 'active' || c.status === 'inactive';
const isPipeline = (c: Club) => c.status === 'lead' || c.status === 'meeting';
/** On its way in: the club page shows the Pipeline (SCRUM-125). */
const isOpenLead = (c: Club) => c.status === 'lead' || c.status === 'meeting' || c.status === 'agreement_sent';

function agreementCells(c: Club, st: AgreementStanding | undefined): Html {
  const accepted = st?.accepted ? html`${st.accepted.label} <span class="small">recorded ${calendarDay(st.accepted.acceptedOn)}</span>` : html`<span class="small">None</span>`;
  const awaiting = st?.awaiting ? html`${st.awaiting.label} <span class="small">sent ${calendarDay(sydneyDate(st.awaiting.sentAt))}, no reply yet</span>` : '—';
  return html`<td>${accepted}</td><td>${awaiting}</td>`;
}

/** "Mon 7 Dec" for a YYYY-MM-DD calendar date. */
const weekDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Intl.DateTimeFormat('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d))).replace(',', '');
};

/**
 * SCRUM-111 E, SCRUM-114: "Email me my club link" by day, behind one line that opens the table (a
 * details element: no script needed; the Close button uses /admin/admin.js). Each day with requests
 * links to its log.
 */
function linkRequestsSection(days: LinkRequestDay[]): Html {
  const total = days.reduce((n, d) => n + LINK_REQUEST_OUTCOMES.reduce((m, o) => m + d[o], 0), 0);
  const dayTotal = (d: LinkRequestDay) => LINK_REQUEST_OUTCOMES.reduce((m, o) => m + d[o], 0);
  return html`<details class="link-requests" data-testid="link-requests-toggle">
<summary><h2>“Email me my club link”: ${total} ${total === 1 ? 'request' : 'requests'} in the last ${LINK_REQUEST_DAYS} days</h2></summary>
<p class="small">How many requests came from the club page each day, by what happened. Click a day to see its newest ${LINK_REQUEST_LOG_PER_DAY} requests with the address typed (kept ${LINK_REQUEST_DAYS} days). A run of “No club matched” or “Refused by the limit” is worth a look.</p>
<table class="list" data-testid="link-requests">
<thead><tr><th scope="col">Day</th>${LINK_REQUEST_OUTCOMES.map((o) => html`<th scope="col" class="num">${LINK_REQUEST_OUTCOME_LABELS[o]}</th>`)}</tr></thead>
<tbody>${days.map(
    (d) =>
      html`<tr><td>${dayTotal(d) > 0 ? html`<a href="/admin/link-requests/${d.day}">${weekDay(d.day)}</a>` : weekDay(d.day)}</td>${LINK_REQUEST_OUTCOMES.map((o) => html`<td class="num">${d[o] || '·'}</td>`)}</tr>`,
  )}</tbody>
</table>
<p><button type="button" class="secondary" data-close-details>Close</button></p>
</details>`;
}

/** SCRUM-114: one day's logged "Email me my club link" requests, newest first. */
export function linkRequestDayPage(ctx: PageContext, day: string, rows: LoggedLinkRequest[], counted: number): string {
  const title = `“Email me my club link”: ${weekDay(day)}`;
  return layout(
    ctx,
    title,
    html`<p><a href="/admin/clubs">← Clubs</a></p>
<h1>${title}</h1>
<p class="small">${counted} ${counted === 1 ? 'request' : 'requests'} that day. The newest ${LINK_REQUEST_LOG_PER_DAY} are kept with the address as typed, for ${LINK_REQUEST_DAYS} days.</p>
${
  rows.length === 0
    ? html`<p class="empty">No requests are logged for this day.</p>`
    : html`<table class="list" data-testid="link-request-log">
<thead><tr><th scope="col">Time</th><th scope="col">Address typed</th><th scope="col">What happened</th><th scope="col">Club</th></tr></thead>
<tbody>${rows.map((r) => html`<tr><td>${when(r.at)}</td><td>${r.email || html`<span class="small">(empty)</span>`}</td><td>${LINK_REQUEST_OUTCOME_LABELS[r.outcome]}</td><td>${r.clubs ?? '—'}</td></tr>`)}</tbody>
</table>`
}`,
  );
}

export function clubsPage(ctx: PageContext, clubs: (Club & { openBatches: number })[], extras: ClubsPageExtras, flash?: Flash, form?: Partial<Club>): string {
  const leads = clubs.filter(isPipeline);
  const customers = clubs.filter((c) => !isPipeline(c));
  const { standings, live } = extras;
  // Can be ticked: Active or Agreement sent, and not yet accepted the latest version (decided 8 Dec 2026).
  const tickable = (c: Club) => !!live && BULK_AGREEMENT_STATUSES.includes(c.status) && (standings.get(c.id)?.accepted?.version ?? 0) < live.version;
  const anyTickable = customers.some(tickable);
  return layout(
    ctx,
    'Clubs',
    html`${flashBox(flash)}
<h1>Clubs</h1>
<p class="small">Clubs keep their members’ details: only the club’s name and billing details are held here. Clubs never get discount codes.</p>
<h2>Leads and pipeline</h2>
${
  leads.length
    ? html`<ul class="orders">${leads.map(
        (c) => html`<li><a href="/admin/clubs/${c.id}"><span><span class="ref">${c.name}</span>${testBadge(c.isTest)} <span class="small">${c.contactName ?? '—'}${c.suburb ? ` · ${c.suburb}` : ''}${
          c.meetingOn ? ` · meeting ${meetingText(c)}` : ''
        } · asked ${when(c.createdAt)}</span></span>${clubBadge(c)}</a></li>`,
      )}</ul>`
    : html`<p class="empty">No leads yet. Clubs ask from the “Talk to us about your club” form on the Clubs page.</p>`
}
<h2>Clubs</h2>
${
  customers.length
    ? html`<form method="post" action="/admin/agreements/send" id="agreement-send" autocomplete="off">
${csrfField(ctx)}
<p class="small">${
        live
          ? html`Latest club agreement: <strong>${live.label}</strong> (dated ${calendarDay(live.dated)}). Tick the clubs to send it to; clubs that have already accepted it can’t be ticked. Sending doesn’t change a club’s status.`
          : html`There’s no approved club agreement to send yet.`
      }</p>
<table class="list clubs">
<thead><tr><th scope="col" class="tick">${
        anyTickable ? html`<label class="tick"><input type="checkbox" id="all-clubs" data-testid="all-clubs"><span>All clubs</span></label>` : ''
      }</th><th scope="col">Club</th><th scope="col">Status</th><th scope="col">Agreement accepted</th><th scope="col">Newer version sent</th><th scope="col" class="num">Open batches</th></tr></thead>
<tbody>${customers.map(
        (c) => html`<tr><td class="tick">${
          tickable(c) ? html`<input type="checkbox" name="club" value="${c.id}" aria-label="Send the agreement to ${c.name}" data-testid="club-tick">` : ''
        }</td><td><a href="/admin/clubs/${c.id}"><span class="ref">${c.name}</span></a>${extras.disputed?.has(c.id) ? html`<span class="disputed-mark" data-testid="disputed-mark" title="Has a disputed invoice"><span aria-hidden="true">*</span><span class="vh"> (has a disputed invoice)</span></span>` : ''}${testBadge(c.isTest)}${c.billingName ? html`<br><span class="small">${c.billingName}</span>` : ''}</td><td>${clubBadge(c)}</td>${agreementCells(c, standings.get(c.id))}<td class="num">${c.openBatches}</td></tr>`,
      )}</tbody>
</table>
${extras.disputed?.size ? html`<p class="small">* has a disputed invoice: see “Disputed invoices” on the club’s page.</p>` : ''}
${anyTickable && live ? html`<p><button type="submit" data-testid="send-agreements">Send agreement ${live.label} to the ticked clubs</button></p>` : ''}
</form>`
    : html`<p class="empty">No clubs yet.</p>`
}
<details class="action"${form ? html` open` : ''}><summary>Add a club</summary>
<form method="post" action="/admin/clubs">
  ${csrfField(ctx)}
  ${clubFields(form)}
  <button type="submit">Add club</button>
</form></details>
${linkRequestsSection(extras.linkRequests)}`,
  );
}

const CRM_STATE: Record<BatchEmail['state'], string> = { pending: 'Queued', sending: 'Syncing', sent: 'Up to date', failed: 'Failed', suppressed: 'Not synced' };

function crmLine(ctx: PageContext, sync: BatchEmail | null | undefined): Html | string {
  if (!sync) return '';
  return html`<p class="small outbox ${sync.state}">HubSpot: <strong>${CRM_STATE[sync.state]}</strong> (${when(sync.createdAt)}${sync.lastError ? ` · ${sync.lastError}` : ''})${
    sync.state === 'failed'
      ? html` <form class="inline" method="post" action="/admin/outbox/${sync.id}/retry">${csrfField(ctx)}<button type="submit" class="secondary">Retry</button></form>`
      : ''
  }</p>`;
}

const FORWARD: Partial<Record<ClubStatus, ClubStatus>> = { lead: 'meeting', meeting: 'agreement_sent', agreement_sent: 'active' };
const moveLabel = (from: ClubStatus, to: ClubStatus): string =>
  to === 'inactive' ? 'Not going ahead (Inactive)' : from === 'inactive' ? 'Reopen as a lead' : FORWARD[from] === to ? `Move to ${STATUS_LABELS[to]}` : `Back to ${STATUS_LABELS[to]}`;

/** SCRUM-125: the page's tables are paged and scroll both ways; this is what the address asks to see. */
export const PER_PAGE_CHOICES = ROWS_CHOICES;
export const DEFAULT_PER_PAGE = { batches: 10, agreement: 3, disputed: 3, log: 3 } as const;
type TableKey = keyof typeof DEFAULT_PER_PAGE;
const PARAMS: Record<TableKey, { page: string; per: string }> = { batches: { page: 'bp', per: 'bn' }, agreement: { page: 'ap', per: 'an' }, disputed: { page: 'dp', per: 'dn' }, log: { page: 'lp', per: 'ln' } };
const ANCHORS: Record<TableKey, string> = { batches: 'batches', agreement: 'agreement', disputed: 'disputed', log: 'change-log' };

export interface ClubPageQuery {
  page: Record<TableKey, number>;
  per: Record<TableKey, number>;
  /** The Change Log's search. */
  search: string;
  /** A disputed invoice to show (its page, opened): the Disputed links from the batch rows. */
  invoice: string | null;
  /** SCRUM-125 UAT: the Agreement section is closed unless its table is being paged. */
  agreementOpen: boolean;
  /** SCRUM-130: just saved a changed contact email: offer to Replace the club link. */
  replacePrompt: boolean;
  /** SCRUM-130 UAT: back from one of the Edit section's own actions, so it is drawn open. */
  editOpen: boolean;
}

/** SCRUM-130 UAT: the "done" results of the actions inside "Edit the club's details". */
export const EDIT_SECTION_DONE = [
  'club_saved', 'club_saved_venue', 'club_saved_override', 'link_sent', 'link_replaced', 'agreement_sent',
  'agreement_accepted', 'agreement_accepted_active', 'club_inactive', 'club_active', 'club_reopened',
] as const;

export function parseClubPageQuery(get: (name: string) => string | undefined): ClubPageQuery {
  const num = (v: string | undefined) => (v && /^\d{1,5}$/.test(v) ? Number(v) : NaN);
  const page = {} as Record<TableKey, number>;
  const per = {} as Record<TableKey, number>;
  for (const k of Object.keys(PARAMS) as TableKey[]) {
    const p = num(get(PARAMS[k].page));
    page[k] = p >= 1 ? p : 1;
    const n = num(get(PARAMS[k].per));
    per[k] = (PER_PAGE_CHOICES as readonly number[]).includes(n) ? n : DEFAULT_PER_PAGE[k];
  }
  const inv = get('inv') ?? '';
  return {
    page, per, search: (get('lq') ?? '').trim().slice(0, MAX_LOG_SEARCH), invoice: /^PMP-INV-\d{1,10}$/.test(inv) ? inv : null,
    agreementOpen: get(PARAMS.agreement.page) !== undefined || get(PARAMS.agreement.per) !== undefined,
    replacePrompt: get('replace') === '1',
    editOpen: (EDIT_SECTION_DONE as readonly string[]).includes(get('done') ?? ''),
  };
}

/** The address of this club's page with some of the query changed, at one of its tables. */
function clubHref(clubId: string, q: ClubPageQuery, change: { table?: TableKey; page?: number; per?: number; search?: string } = {}): string {
  const p = new URLSearchParams();
  for (const k of Object.keys(PARAMS) as TableKey[]) {
    const pg = change.table === k && change.page !== undefined ? change.page : change.table === k && change.per !== undefined ? 1 : q.page[k];
    const per = change.table === k && change.per !== undefined ? change.per : q.per[k];
    // The Agreement section's own links always carry its page, so it stays open.
    if (pg !== 1 || (k === 'agreement' && (change.table === 'agreement' || q.agreementOpen))) p.set(PARAMS[k].page, String(pg));
    if (per !== DEFAULT_PER_PAGE[k]) p.set(PARAMS[k].per, String(per));
  }
  const search = change.search ?? q.search;
  if (search) p.set('lq', search);
  const s = p.toString();
  return `/admin/clubs/${clubId}${s ? `?${s}` : ''}${change.table ? `#${ANCHORS[change.table]}` : ''}`;
}

/** The hidden fields that keep the rest of the query when one table's form is sent. */
function keepFields(q: ClubPageQuery, except: TableKey | 'search'): Html {
  const out: Html[] = [];
  for (const k of Object.keys(PARAMS) as TableKey[]) {
    // A new search starts at the log's first page.
    if ((q.page[k] !== 1 || (k === 'agreement' && q.agreementOpen)) && k !== except && !(except === 'search' && k === 'log')) out.push(html`<input type="hidden" name="${PARAMS[k].page}" value="${String(q.page[k])}">`);
    if (q.per[k] !== DEFAULT_PER_PAGE[k] && k !== except) out.push(html`<input type="hidden" name="${PARAMS[k].per}" value="${String(q.per[k])}">`);
  }
  if (q.search && except !== 'search') out.push(html`<input type="hidden" name="lq" value="${q.search}">`);
  return html`${out}`;
}

/** A club-page table in the shared pattern (src/admin/table.ts): this club's address, anchor and parameter names. */
function pagedTable(clubId: string, q: ClubPageQuery, key: TableKey, label: string, table: Html, shown: { page: number; pages: number }, total: number): Html {
  return tableBlock({
    label, id: key, table, shown, total,
    pageHref: (n) => clubHref(clubId, q, { table: key, page: n }),
    rows: { action: `/admin/clubs/${clubId}#${ANCHORS[key]}`, name: PARAMS[key].per, value: q.per[key], hidden: keepFields(q, key) },
  });
}

/**
 * SCRUM-130 UAT: everything that edits the club, together. The details keep their one form and one Save
 * (SCRUM-125); the Replace prompt sits right under Save; then the club link, the agreement, and making the
 * club inactive (or back), each its own form beside the details form, never inside it.
 */
function editSection(ctx: PageContext, club: Club, data: ClubPageData, form: DetailsForm | undefined): Html {
  const q = data.query;
  const open = !!form || q.replacePrompt || q.agreementOpen || q.editOpen || !!data.openEdit;
  const standing = [
    agreementStanding(club, data.agreements),
    club.status === 'active' ? `club link last sent ${data.link.lastSent ? calendarDay(sydneyDate(data.link.lastSent)) : 'never'}` : '',
  ].filter(Boolean).join(' · ');
  return html`<details class="section" id="details"${open ? html` open` : ''} data-testid="edit-section"><summary><h2>Edit the club’s details</h2>${standing ? html` <span class="small" data-testid="edit-standing">${standing[0]!.toUpperCase() + standing.slice(1)}</span>` : ''}</summary>
${detailsForm(ctx, club, form)}
${replacePrompt(ctx, club, data.link, q.replacePrompt)}
${linkSection(ctx, club, data.link)}
${agreementSection(ctx, club, data.agreements, data.live, data.today, q)}
${activeSection(ctx, club)}
</details>`;
}

/**
 * SCRUM-130: an offer, never automatic: a save never revokes anything. Only for a working link. Drawn right
 * under Save, and the save's redirect points at it (#replace-prompt), so it is on screen without scrolling.
 */
function replacePrompt(ctx: PageContext, club: Club, facts: ClubLinkFacts, prompt: boolean): Html | string {
  if (!prompt || !facts.working || club.status !== 'active') return '';
  return html`<div class="flash warn" role="status" id="replace-prompt" data-testid="replace-prompt">
<p><strong>A contact’s email changed.</strong> Replace the club link so the old copy stops working? Anyone who still has it, such as someone who has left the committee, can see the club’s batches and invoices and ask for pickups.</p>
<form method="post" action="/admin/clubs/${club.id}/link/replace" class="inline">${csrfField(ctx)}<button type="submit" class="danger">Replace club link</button></form>
</div>`;
}

/** SCRUM-125: the details, contact, venue, size and Method, in one form with one Save. */
function detailsForm(ctx: PageContext, club: Club, form: DetailsForm | undefined): Html {
  const v = form ?? detailsFormOf(club);
  const billingNeeded = isCustomer(club);
  const eff = effectiveFulfilment(club);
  const req = billingNeeded ? html` required` : '';
  return html`<form method="post" action="/admin/clubs/${club.id}" class="details" data-testid="club-details">
  ${csrfField(ctx)}
  <label>Club name<input name="name" required maxlength="120" value="${v.name ?? ''}"></label>
  <fieldset><legend>Billing${billingNeeded ? '' : ' (needed before the club becomes Active; leave all three empty until then)'}</legend>
  <label>Billing contact’s name<input name="billingName"${req} maxlength="120" value="${v.billingName ?? ''}" autocomplete="off"></label>
  <label>Billing email (invoices go here)<input type="email" name="billingEmail"${req} maxlength="254" value="${v.billingEmail ?? ''}" autocomplete="off"></label>
  <label>Billing address<textarea name="billingAddress"${req} maxlength="400" rows="3">${v.billingAddress ?? ''}</textarea></label>
  <label>ABN (optional)<input name="abn" inputmode="numeric" maxlength="14" value="${v.abn ?? ''}" autocomplete="off"></label>
  </fieldset>
  <fieldset><legend>Contact (from the enquiry; optional)</legend>
  <label>Contact’s name<input name="contactName" maxlength="120" value="${v.contactName ?? ''}" autocomplete="off"></label>
  <label>Contact’s email<input type="email" name="contactEmail" maxlength="254" value="${v.contactEmail ?? ''}" autocomplete="off"></label>
  <label>Contact’s phone<input name="contactPhone" maxlength="25" value="${v.contactPhone ?? ''}" autocomplete="off"></label>
  </fieldset>
  <fieldset><legend>Venue and size</legend>
  <p class="small">Where the club plays. It sets the pickup-or-post default and the standard postage on a posted batch’s invoice.${!club.venuePostcode && postcodeFromAddress(club.billingAddress) ? ` No venue postcode is saved, so invoices use the ${postcodeFromAddress(club.billingAddress)} at the end of the billing address.` : ''}</p>
  <label>Venue suburb<input name="suburb" maxlength="100" value="${v.suburb ?? ''}"></label>
  <label>Postcode<input name="postcode" inputmode="numeric" pattern="\\d{4}" maxlength="4" value="${v.postcode ?? ''}"></label>
  <label>Rough size (members who play)<input name="memberCount" inputmode="numeric" pattern="\\d{1,6}" maxlength="6" value="${v.memberCount ?? ''}"></label>
  </fieldset>
  <fieldset><legend>Pickup or post</legend>
  <p class="small" data-testid="method-now">Now: <strong>${eff ? FULFILMENT_LABELS[eff] : 'not set'}</strong>${club.fulfilmentOverride ? html` (your override${club.fulfilmentOverrideAt ? `, ${calendarDay(sydneyDate(club.fulfilmentOverrideAt))}` : ''})` : club.fulfilmentDefault ? ' (from the service area)' : ''}.
  ${club.fulfilmentDefault ? html`The service area (list ${club.areaVersion ?? '—'}) gives ${FULFILMENT_LABELS[club.fulfilmentDefault]} for ${club.suburb ?? '—'} ${club.venuePostcode ?? ''}.` : 'With no venue on file the service area isn’t used: choose below.'}</p>
  ${club.areaReview ? html`<p class="flash error" role="note">The suburb is on our list but with a different postcode. Several NSW suburb names exist in more than one place: check the venue.</p>` : ''}
  <label>Method
    <select name="fulfilment">
      <option value=""${v.fulfilment ? '' : html` selected`}>Use the service area’s default</option>
      <option value="local"${v.fulfilment === 'local' ? html` selected` : ''}>Local pickup and drop-off</option>
      <option value="postal"${v.fulfilment === 'postal' ? html` selected` : ''}>Post</option>
    </select>
  </label>
  </fieldset>
  <label>Notes (only you see them)<textarea name="notes" maxlength="${MAX_CLUB_NOTE}" rows="3">${v.notes ?? ''}</textarea></label>
  <p class="small">Invoices already issued keep the details they were issued with. Each save is in the Change Log (names, emails and phone numbers as “changed” only).</p>
  <button type="submit" data-testid="details-save">Save</button>
</form>`;
}

/** The pipeline (SCRUM-93): the meeting and the stage buttons, only while the club is on its way in (SCRUM-125). */
function pipelineSection(ctx: PageContext, club: Club): Html | string {
  if (!isOpenLead(club)) return '';
  return html`<h2>Pipeline</h2>
<p>Now: <strong>${STATUS_LABELS[club.status]}</strong>${club.meetingOn ? html`, meeting <strong>${meetingText(club)}</strong>` : ''}.</p>
<form method="post" action="/admin/clubs/${club.id}/meeting" class="inline">
  ${csrfField(ctx)}
  <label>Meeting date<input type="date" name="meetingOn" value="${club.meetingOn ?? ''}"></label>
  <label>Time (optional, Sydney)<input type="time" name="meetingTime" value="${club.meetingTime ?? ''}"></label>
  <label>Length in minutes (optional)<input name="meetingMinutes" inputmode="numeric" pattern="\\d{1,3}" value="${club.meetingMinutes ?? ''}"></label>
  <button type="submit" class="secondary">Save meeting</button>
</form>
<p class="small">Set the date first and add the time and length later. The meeting shows on the club’s company in HubSpot (“Club meeting”). Clearing the date clears all three.</p>
${stageButtons(ctx, club, MOVES[club.status])}`;
}

function stageButtons(ctx: PageContext, club: Club, moves: readonly ClubStatus[]): Html {
  return html`<div class="actions">${moves.map(
    (s) => html`<form method="post" action="/admin/clubs/${club.id}/stage" class="inline">${csrfField(ctx)}<input type="hidden" name="to" value="${s}"><button type="submit"${
      s === 'inactive' ? html` class="danger"` : html` class="secondary"`
    }>${moveLabel(club.status, s)}</button></form>`,
  )}</div>`;
}

/** Make inactive, or bring an inactive club back: as Active (it had been one) or as a lead. */
function activeSection(ctx: PageContext, club: Club): Html | string {
  if (club.status === 'active') {
    return html`<h3>Active or inactive</h3>
<form method="post" action="/admin/clubs/${club.id}/active">
  ${csrfField(ctx)}<input type="hidden" name="active" value="no">
  <button type="submit" class="danger">Make inactive</button>
</form>
<p class="small">An inactive club keeps its batches and invoices; it just can’t have new batches.</p>`;
  }
  if (club.status !== 'inactive') return '';
  return html`<h3>Active or inactive</h3>
<div class="actions"><form method="post" action="/admin/clubs/${club.id}/active" class="inline">
  ${csrfField(ctx)}<input type="hidden" name="active" value="yes"><button type="submit">Reactivate</button>
</form>${stageButtons(ctx, club, ['lead'])}</div>
<p class="small">Reactivate a club that had agreed; reopen one that never did as a lead.</p>`;
}

/** Where the agreement stands, in a few words (SCRUM-125 UAT). */
function standingText(agreements: ClubAgreement[]): string {
  const waiting = agreements.filter((a) => !a.acceptedOn);
  const accepted = agreements.filter((a) => a.acceptedOn).sort((a, b) => b.version - a.version)[0];
  return accepted
    ? `${accepted.label} accepted ${calendarDay(accepted.acceptedOn!)}${waiting.length ? `; ${waiting.map((a) => a.label).join(', ')} waiting for “I agree”` : ''}`
    : waiting.length ? `${waiting.map((a) => a.label).join(', ')} sent, waiting for “I agree”` : 'not sent yet';
}

/** SCRUM-130 UAT: the agreement's standing for the Edit section's line, when the page shows an Agreement part. */
function agreementStanding(club: Club, agreements: ClubAgreement[]): string {
  const canSend = club.status === 'meeting' || club.status === 'agreement_sent' || club.status === 'active';
  return canSend || agreements.length ? `agreement ${standingText(agreements)}` : '';
}

/** The club agreement: send the live version, and record the reply (SCRUM-94). */
function agreementSection(ctx: PageContext, club: Club, agreements: ClubAgreement[], live: AgreementVersion | null, today: string, q: ClubPageQuery): Html | string {
  const canSend = club.status === 'meeting' || club.status === 'agreement_sent' || club.status === 'active';
  if (!canSend && agreements.length === 0) return '';
  const waiting = agreements.filter((a) => !a.acceptedOn);
  const sendable = live && !agreements.some((a) => a.version === live.version && a.acceptedOn);
  // SCRUM-125 UAT: closed by default, with where things stand on its one line.
  const standing = standingText(agreements);
  const shown = pageOf(agreements, q.per.agreement, q.page.agreement);
  const table = html`<table class="list" data-testid="agreements"><thead><tr><th scope="col">Version</th><th scope="col">Sent</th><th scope="col">To</th><th scope="col">Accepted</th></tr></thead><tbody>${shown.rows.map(
    (a) => html`<tr><td>${a.label}</td><td>${when(a.sentAt)}</td><td>${a.sentTo}</td><td>${
      a.acceptedOn ? html`${calendarDay(a.acceptedOn)}, ${a.acceptedBy}${a.acceptedNote ? html` <span class="small">(${a.acceptedNote})</span>` : ''}` : 'Waiting for “I agree”'
    }</td></tr>`,
  )}</tbody></table>`;
  return html`<details class="section" id="agreement"${q.agreementOpen ? html` open` : ''} data-testid="agreement-section"><summary><h3>Agreement</h3> <span class="small" data-testid="agreement-standing">${standing}</span></summary>
${agreements.length ? pagedTable(club.id, { ...q, page: { ...q.page, agreement: shown.page } }, 'agreement', 'Agreements sent', table, shown, agreements.length) : html`<p class="empty">Not sent yet.</p>`}
${
  canSend && sendable
    ? html`<form method="post" action="/admin/clubs/${club.id}/agreement/send" class="inline">
  ${csrfField(ctx)}
  <button type="submit" class="secondary">${agreements.some((a) => a.version === live.version) ? `Send agreement ${live.label} again` : `Send agreement ${live.label}`}</button>
</form>
<p class="small">The email has the full text, a printable page and asks the club to reply “I agree”.${live.approvedOn ? '' : ' This version isn’t approved yet: only staging sends it.'}</p>`
    : canSend && !live
      ? html`<p class="small">There’s no approved agreement to send yet.</p>`
      : ''
}
${
  waiting.length && (club.status === 'agreement_sent' || club.status === 'active')
    ? html`<details class="action"><summary>Record an “I agree” reply</summary>
<form method="post" action="/admin/clubs/${club.id}/agreement/accept">
  ${csrfField(ctx)}
  <label>Version<select name="version">${waiting.map((a) => html`<option value="${a.version}">${a.label}</option>`)}</select></label>
  <label>Date of the reply<input type="date" name="acceptedOn" required max="${today}" value="${today}"></label>
  <label>Who replied<input name="acceptedBy" required maxlength="${MAX_ACCEPTED_BY}" autocomplete="off"></label>
  <label>Note (optional, only you see it)<textarea name="note" maxlength="${MAX_ACCEPTED_NOTE}" rows="2"></textarea></label>
  <p class="small">${club.status === 'agreement_sent' ? 'The club becomes Active (it needs its billing details first).' : 'The club stays Active.'}</p>
  <button type="submit">Record acceptance</button>
</form></details>`
    : ''
}
</details>`;
}

/** The club's private link (SCRUM-95): send it or replace it. What happened to it is in the Change Log (SCRUM-125). */
function linkSection(ctx: PageContext, club: Club, facts: ClubLinkFacts): Html | string {
  if (club.status === 'inactive') return html`<h3 id="club-link">Club link</h3>
<p class="small">The club isn’t Active, so its link shows “this link is no longer active”.</p>`;
  if (club.status !== 'active') return '';
  const day = (d: Date | null) => (d ? calendarDay(sydneyDate(d)) : 'never');
  return html`<h3 id="club-link">Club link</h3>
<p class="small">The club’s private page, /club#…, shows its batches, invoices and when to expect each batch back. It goes to ${
    [club.billingEmail, club.contactEmail].filter((e, i, a) => e && a.indexOf(e) === i).join(' and ') || 'the club’s contacts'
  }. Clubs can ask for it again from that page.</p>
<div class="actions">
<form method="post" action="/admin/clubs/${club.id}/link/send" class="inline">${csrfField(ctx)}<button type="submit" class="secondary">Send club link</button></form>
<form method="post" action="/admin/clubs/${club.id}/link/replace" class="inline">${csrfField(ctx)}<button type="submit" class="danger">Replace club link</button></form>
</div>
<p class="small">Replace stops every earlier link at once and emails a new one: use it if a link has gone to the wrong person, and when the committee changes, and at least once a year.</p>
<p class="small" data-testid="link-dates">Last sent: ${day(facts.lastSent)}. Last replaced: ${day(facts.lastReplaced)}.</p>`;
}

/** SCRUM-125: one row per disputed invoice; opening it shows its notes and the reasons (for Attila only). */
function disputedSection(club: Club, disputed: DisputedInvoice[], q: ClubPageQuery): Html | string {
  if (!disputed.length) return '';
  // A Disputed link from a batch row asks for its invoice: show the page it is on, opened.
  const at = q.invoice ? disputed.findIndex((d) => d.invoiceNumber === q.invoice) : -1;
  const page = at >= 0 ? Math.floor(at / q.per.disputed) + 1 : q.page.disputed;
  const shown = pageOf(disputed, q.per.disputed, page);
  const table = html`<table class="list" data-testid="disputed-table">
<thead><tr><th scope="col">Invoice</th><th scope="col">Batch</th><th scope="col">Issued</th><th scope="col" class="num">Original</th><th scope="col" class="num">Written off</th><th scope="col" class="num">Charged</th><th scope="col">Notes and reasons</th></tr></thead>
<tbody>${shown.rows.map(
    (d) => html`<tr id="${disputedAnchor(d.invoiceNumber)}" data-testid="disputed-invoice"><td><a href="/admin/documents/${d.invoiceNumber}">${d.invoiceNumber}</a></td><td><a href="/admin/batches/${d.batchReference}">${d.batchReference}</a></td><td>${calendarDay(d.issuedOn)}</td><td class="num">${dollars(d.originalCents)}</td><td class="num">${dollars(d.writtenOffCents)}</td><td class="num">${dollars(d.chargedCents)}</td><td><details${d.invoiceNumber === q.invoice ? html` open` : ''}><summary>${d.writeOffs.length} ${d.writeOffs.length === 1 ? 'write-off' : 'write-offs'}</summary>${writeOffRows(d.writeOffs)}</details></td></tr>`,
  )}</tbody></table>`;
  return html`<h2 id="disputed">Disputed invoices</h2>
<p class="small">What was written off and why, including GST where charged. For you only: the club sees the adjustment notes, never the reasons.</p>
${pagedTable(club.id, { ...q, page: { ...q.page, disputed: shown.page } }, 'disputed', 'Disputed invoices', table, shown, disputed.length)}`;
}

/** SCRUM-125: the Club Change Log, newest first, searchable by type and details. */
function changeLogSection(club: Club, entries: ChangeEntry[], q: ClubPageQuery): Html {
  const matching = entries.filter((e) => matchesLogSearch(e, q.search));
  const shown = pageOf(matching, q.per.log, q.page.log);
  const table = html`<table class="list log" data-testid="change-log">
<thead><tr><th scope="col">When</th><th scope="col">Type</th><th scope="col">By</th><th scope="col">Details</th></tr></thead>
<tbody>${shown.rows.map((e) => html`<tr data-testid="change-log-row"><td>${when(e.at)}</td><td>${CHANGE_TYPE_LABELS[e.type]}</td><td>${ACTOR_LABELS[e.actor]}</td><td><code>${detailsLine(e.details)}</code></td></tr>`)}</tbody></table>`;
  return html`<h2 id="change-log">Club Change Log</h2>
<p class="small">What happened to this club, newest first: what changed (names, emails and phone numbers as “changed” only), the agreement, the club link. Status moves and Method changes before 10 December 2026 weren’t recorded.</p>
<form class="list-options" method="get" action="/admin/clubs/${club.id}#change-log" role="search">${keepFields(q, 'search')}
  <label>Search <input type="search" name="lq" value="${q.search}" maxlength="${MAX_LOG_SEARCH}" placeholder="Type or details, like Status or postcode" data-testid="change-log-search"></label>
  <button type="submit">Search</button>${q.search ? html` <a href="${clubHref(club.id, q, { table: 'log', page: 1, search: '' })}">Clear</a>` : ''}
</form>
${
  matching.length
    ? pagedTable(club.id, { ...q, page: { ...q.page, log: shown.page } }, 'log', 'Club Change Log', table, shown, matching.length)
    : html`<p class="empty">${q.search ? 'Nothing in the log matches that.' : 'Nothing logged yet.'}</p>`
}`;
}

export interface ClubPageData {
  batches: Batch[];
  today: string;
  sync?: BatchEmail | null;
  agreements: ClubAgreement[];
  live: AgreementVersion | null;
  pickups: PickupRequest[];
  disputed: DisputedInvoice[];
  log: ChangeEntry[];
  /** SCRUM-130: whether the club's link works and when it was last sent and replaced. */
  link: ClubLinkFacts;
  query: ClubPageQuery;
  /** SCRUM-130 UAT: an error from one of the Edit section's actions: draw it open. */
  openEdit?: boolean;
}

export function clubPage(ctx: PageContext, club: Club, data: ClubPageData, flash?: Flash, form?: DetailsForm): string {
  const { batches, today, query: q } = data;
  const shownBatches = pageOf(batches, q.per.batches, q.page.batches);
  return layout(
    ctx,
    club.name,
    html`<p><a href="/admin/clubs">← Clubs</a></p>
${flashBox(flash)}
<h1>${club.name}${testBadge(club.isTest)} ${clubBadge(club)}</h1>
<p class="small">Added ${when(club.createdAt)}. ${
  club.billingEmail ? html`Invoices go to ${club.billingName}, ${club.billingEmail}.` : html`No billing details yet: add them (Edit the club’s details) before making it Active.`
}</p>
${crmLine(ctx, data.sync)}
${pipelineSection(ctx, club)}
${editSection(ctx, club, data, form)}
${club.status === 'active' || data.pickups.length ? html`<h2>Pickup requests</h2>
${data.pickups.length ? pickupRows(data.pickups, false) : html`<p class="empty">No pickup requests yet. The club asks from its private page${effectiveFulfilment(club) === 'local' ? '' : ' once Method is local pickup'}.</p>`}` : ''}
${
  club.status === 'active'
    ? html`<details class="action"><summary>Record a batch received</summary>
<form method="post" action="/admin/clubs/${club.id}/batches">
  ${csrfField(ctx)}
  <label>How it reached us
    <select name="method"><option value="pickup"${effectiveFulfilment(club) === 'postal' ? '' : html` selected`}>I picked it up</option><option value="post"${effectiveFulfilment(club) === 'postal' ? html` selected` : ''}>It arrived by post</option></select>
  </label>
  <label>Received on (the day it was picked up or arrived)<input type="date" name="collectedOn" required max="${today}" value="${today}"></label>
  <label>Tracking number for the box to us (post only, optional)<input name="inboundTracking" maxlength="${MAX_TRACKING}" autocomplete="off"></label>
  <label class="check"><input type="checkbox" name="returnLabel" value="yes" data-testid="return-label"> The club included a prepaid return label (post only)</label>
  <label>Number of paddles (1 to ${MAX_BATCH_PADDLES})<input name="paddleCount" required inputmode="numeric" pattern="\\d{1,3}"></label>
  <label>Turnaround: business days to get it back (${TURNAROUND_MIN} to ${TURNAROUND_MAX}; can’t be changed later)
  <input type="number" name="turnaround" min="${TURNAROUND_MIN}" max="${TURNAROUND_MAX}" step="1" value="${TURNAROUND_BUSINESS_DAYS}" required inputmode="numeric"></label>
  <label>Notes (optional, only you see them)<textarea name="notes" maxlength="${MAX_CLUB_NOTE}" rows="2"></textarea></label>
  <button type="submit">Record batch</button>
</form></details>`
    : club.status === 'inactive'
      ? html`<p class="small">This club is inactive: reactivate it to record a new batch.</p>`
      : html`<p class="small">Batches can be recorded once the club is Active.</p>`
}
<h2 id="batches">Batches</h2>
${batches.length ? pagedTable(club.id, { ...q, page: { ...q.page, batches: shownBatches.page } }, 'batches', 'Batches', batchRows(shownBatches.rows, false, today), shownBatches, batches.length) : html`<p class="empty">No batches yet.</p>`}
${disputedSection(club, data.disputed, q)}
${changeLogSection(club, data.log, q)}`,
  );
}

export function batchesPage(ctx: PageContext, batches: Batch[], all: boolean, today: string): string {
  return layout(
    ctx,
    'Batches',
    html`<p><a href="/admin/clubs">← Clubs</a></p>
<h1>${all ? 'All batches' : 'Open batches'}</h1>
<p class="small">${all ? html`<a href="/admin/batches">Show open batches only</a>` : html`Collected, invoiced, or paid and not yet returned. <a href="/admin/batches?all=1">Show all</a>`}</p>
${batches.length ? batchRows(batches, true, today) : html`<p class="empty">${all ? 'No batches yet.' : 'No open batches.'}</p>`}`,
  );
}

const EMAIL_LABELS: Record<string, string> = { club_invoice: 'Invoice email', club_adjustment: 'Adjustment note email', club_returned: 'Returned email' };
const EMAIL_STATE: Record<BatchEmail['state'], string> = { pending: 'Queued', sending: 'Sending', sent: 'Sent', failed: 'Failed', suppressed: 'Not sent (test allow-list)' };

function emailsSection(ctx: PageContext, emails: BatchEmail[]): Html | string {
  if (!emails.length) return '';
  return html`<h2>Emails</h2><ul class="outbox">${emails.map(
    (e) => html`<li class="${e.state}">${EMAIL_LABELS[e.template] ?? e.template}: <strong>${EMAIL_STATE[e.state]}</strong> <span class="small">${when(e.createdAt)}${
      e.lastError ? ` · ${e.lastError}` : ''
    }</span>${
      e.state === 'failed'
        ? html` <form class="inline" method="post" action="/admin/outbox/${e.id}/retry">${csrfField(ctx)}<button type="submit" class="secondary">Retry</button></form>`
        : ''
    }</li>`,
  )}</ul>`;
}

export interface BatchPayments {
  payments: ClubPayment[];
  /** SCRUM-101: money paid back, by card (from Stripe) or PayID and cash (by hand). */
  refunds: ClubRefund[];
  /** SCRUM-116: the invoice's lines with a charge, what is left of each, and the write-offs so far. */
  lines: InvoiceLineStanding[];
  writeOffs: WriteOff[];
  /** What the invoice can still be written off by in all (before GST once registered). */
  capacityCents: number;
  /** SCRUM-116 UAT: "Write off the refunded A$x" was chosen: the write-off form opens with these amounts by line, for these refunds. */
  suggestion?: Map<number, number>;
  suggestionRefundIds?: string[];
  flagged: { paymentIntentId: string | null; amountCents: number; problem: string | null; refundedCents: number; livemode: boolean }[];
}

/**
 * SCRUM-116 UAT (10 Dec 2026): money owing only because of a refund. A refund on its own doesn't change
 * what the club owes (SCRUM-101), so ask: was it a concession (write it off), or does the club owe it again?
 */
function refundQuestion(ctx: PageContext, b: Batch, p: BatchPayments): Html | string {
  const cents = refundQuestionCents(b.invoice?.balanceCents ?? 0, p.refunds);
  if (!cents) return '';
  const ids = undecidedRefundIds(p.refunds).join(',');
  return html`<div class="flash warn" role="note" data-testid="refund-question">
<p><strong>${dollars(cents)} is owing because money was paid back to the club.</strong> A refund on its own doesn’t change what the club owes. Was it a concession, or does the club owe it again?</p>
<div class="actions">
<form method="get" action="/admin/batches/${b.reference}#write-off" class="inline"><input type="hidden" name="writeOff" value="refund"><input type="hidden" name="refunds" value="${ids}"><button type="submit" data-testid="write-off-refund">Write off the refunded ${dollars(cents)}</button></form>
<form method="post" action="/admin/batches/${b.reference}/refunds/owed-again" class="inline">${csrfField(ctx)}<input type="hidden" name="refunds" value="${ids}"><button type="submit" class="secondary" data-testid="owed-again">The club owes this again</button></form>
</div>
<p class="small">Writing it off issues an adjustment note to the club (you give the reason, which only you see) and brings the balance to zero. “Owes this again” leaves it owing and stops this question.</p>
</div>`;
}

function paymentsSection(ctx: PageContext, b: Batch, p: BatchPayments, today: string): Html | string {
  if (!b.invoice) return '';
  const owing = b.invoice.balanceCents;
  const received = p.payments.reduce((n, x) => n + x.amountCents, 0) - p.refunds.reduce((n, x) => n + x.amountCents, 0);
  return html`<h2>Payments</h2>
${
  p.payments.length
    ? html`<table class="list"><thead><tr><th scope="col">Received</th><th scope="col">Method</th><th scope="col">Reference</th><th scope="col" class="num">Amount</th></tr></thead><tbody>${p.payments.map(
        (x) => html`<tr><td>${calendarDay(x.paidOn)}</td><td>${METHOD_LABELS[x.method]}</td><td>${x.reference ?? '—'}</td><td class="num">${dollars(x.amountCents)}</td></tr>`,
      )}</tbody></table>`
    : html`<p class="empty">No payments yet.</p>`
}
${
  p.refunds.length
    ? html`<h3>Paid back to the club</h3><table class="list" data-testid="refunds"><thead><tr><th scope="col">Paid back</th><th scope="col">Method</th><th scope="col">Reference</th><th scope="col" class="num">Amount</th></tr></thead><tbody>${p.refunds.map(
        (x) => html`<tr><td>${calendarDay(x.refundedOn)}</td><td>${METHOD_LABELS[x.method]}${x.method === 'card' ? ' (refunded in Stripe)' : ''}</td><td>${x.reference ?? '—'}</td><td class="num">${dollars(x.amountCents)}</td></tr>`,
      )}</tbody></table>`
    : ''
}
<p data-testid="balance">${
  owing > 0
    ? html`${p.refunds.length ? 'Owing after a refund' : 'Unpaid'}: <strong>${dollars(owing)}</strong>${b.invoice.dueOn ? `, due ${documentDate(b.invoice.dueOn)}` : ''}${overdueBadge(b, today)}`
    : owing < 0
      ? html`<strong>Overpaid: ${dollars(-owing)} to refund to the club.</strong> Refund a card payment in the Stripe dashboard (it comes in by itself), or record PayID or cash paid back below.`
      : html`<strong>Paid in full.</strong>`
}</p>
${refundQuestion(ctx, b, p)}
${p.flagged.filter((f) => f.problem !== null).map(
  (f) =>
    html`<p class="flash error">A card payment of ${dollars(f.amountCents)}${f.paymentIntentId ? ` (Stripe ${f.paymentIntentId})` : ''} wasn’t applied: ${problemWords(f.problem!)}.${
          f.refundedCents >= f.amountCents ? ' It has been refunded.' : ' Refund it in the Stripe dashboard.'
        }</p>`,
)}
${
  (b.status === 'invoiced' || b.status === 'returned') && owing > 0
    ? html`<details class="action"><summary>Record a PayID or cash payment</summary>
<form method="post" action="/admin/batches/${b.reference}/payments">
  ${csrfField(ctx)}
  <label>Amount received (A$)<input name="amount" required inputmode="decimal" pattern="\\d{1,5}(\\.\\d{1,2})?" value="${(owing / 100).toFixed(2)}"></label>
  <label>Received on<input type="date" name="paidOn" required min="${b.collectedOn}" max="${today}" value="${today}"></label>
  <fieldset><legend>Method</legend>
    <label class="check"><input type="radio" name="method" value="payid" checked> PayID or bank transfer</label>
    <label class="check"><input type="radio" name="method" value="cash"> Cash</label>
  </fieldset>
  <label>Reference (optional), e.g. the bank’s transaction ID<input name="reference" maxlength="${MAX_PAYMENT_REFERENCE}" autocomplete="off"></label>
  <p class="small">Payment is in full: the amount must match the invoice. Card payments come in from Stripe by themselves.</p>
  <button type="submit">Record payment</button>
</form></details>`
    : ''
}
${
  received > 0
    ? html`<details class="action"><summary>Record PayID or cash paid back to the club</summary>
<form method="post" action="/admin/batches/${b.reference}/refunds">
  ${csrfField(ctx)}
  <label>Amount paid back (A$)<input name="amount" required inputmode="decimal" pattern="\\d{1,5}(\\.\\d{1,2})?" value="${owing < 0 ? (Math.min(-owing, received) / 100).toFixed(2) : ''}"></label>
  <label>Paid back on<input type="date" name="refundedOn" required max="${today}" value="${today}"></label>
  <fieldset><legend>Method</legend>
    <label class="check"><input type="radio" name="method" value="payid" checked> PayID or bank transfer</label>
    <label class="check"><input type="radio" name="method" value="cash"> Cash</label>
  </fieldset>
  <label>Reference (optional)<input name="reference" maxlength="${MAX_PAYMENT_REFERENCE}" autocomplete="off"></label>
  <p class="small">Up to ${dollars(received)}: what was received and not already paid back. A card payment is refunded in the Stripe dashboard instead. A refund reopens the balance: if it is a concession, also write the amount off.</p>
  <button type="submit">Record refund</button>
</form></details>`
    : ''
}`;
}

/**
 * SCRUM-116: the write-offs on an invoice, for Attila only (the reason never goes to the club). Shared
 * by the batch page, the club page's "Disputed invoices" and the invoice's admin page.
 */
export function writeOffRows(writeOffs: WriteOff[]): Html {
  return html`<table class="list" data-testid="write-offs"><thead><tr><th scope="col">Note</th><th scope="col">Line</th><th scope="col" class="num">Line amount</th><th scope="col" class="num">Written off</th><th scope="col">Reason (yours only)</th><th scope="col">By</th></tr></thead><tbody>${writeOffs.map(
    (w) => html`<tr><td><a href="/admin/documents/${w.noteNumber}">${w.noteNumber}</a><br><span class="small">${calendarDay(w.issuedOn)}</span></td><td>${w.lineDescription}</td><td class="num">${dollars(w.lineAmountCents)}</td><td class="num">${dollars(w.amountCents)}</td><td class="pre">${w.reason}</td><td class="small">${w.recordedBy}</td></tr>`,
  )}</tbody></table>`;
}

/** SCRUM-116: a disputed invoice in brief: original, written off, charged, then each write-off. */
export function disputedInvoiceBlock(d: DisputedInvoice, opts: { withBatch: boolean }): Html {
  return html`<section class="disputed" id="${disputedAnchor(d.invoiceNumber)}" data-testid="disputed-invoice">
<h3><a href="/admin/documents/${d.invoiceNumber}">${d.invoiceNumber}</a>${opts.withBatch ? html` · batch <a href="/admin/batches/${d.batchReference}">${d.batchReference}</a>` : ''} <span class="small">issued ${calendarDay(d.issuedOn)}</span></h3>
<p>Original <strong>${dollars(d.originalCents)}</strong> · written off <strong>${dollars(d.writtenOffCents)}</strong> · charged <strong>${dollars(d.chargedCents)}</strong>${d.writtenOffCents ? html` <span class="small">(including GST where charged)</span>` : ''}</p>
${writeOffRows(d.writeOffs)}
</section>`;
}

function writeOffSection(ctx: PageContext, b: Batch, p: BatchPayments): Html | string {
  if (!b.invoice) return '';
  // What the invoice can still take in all (before GST once registered): a line's "Left" can be more (a postage allowance).
  const capacity = p.capacityCents;
  const open = capacity > 0 ? p.lines.filter((l) => l.remainingCents > 0) : [];
  return html`<h2 id="write-off">Write-offs</h2>
${p.writeOffs.length ? writeOffRows(p.writeOffs) : html`<p class="empty">Nothing written off.</p>`}
${
  open.length
    ? html`<details class="action"${p.suggestion?.size ? html` open` : ''}><summary>Write off part of the invoice</summary>
<form method="post" action="/admin/batches/${b.reference}/write-off">
  ${csrfField(ctx)}
  ${p.suggestion?.size && p.suggestionRefundIds?.length ? html`<input type="hidden" name="forRefunds" value="${p.suggestionRefundIds.join(',')}"><p class="small">This write-off is for the refunded amount: once issued, the batch page stops asking about it.</p>` : ''}
  <table class="list"><thead><tr><th scope="col">Line</th><th scope="col" class="num">Amount</th><th scope="col" class="num">Left</th><th scope="col">Write off (A$)</th></tr></thead><tbody>${open.map(
    (l) => html`<tr><td>${l.description}</td><td class="num">${dollars(l.amountCents)}</td><td class="num">${dollars(Math.min(l.remainingCents, capacity))}</td><td><input name="line${l.index}" inputmode="decimal" pattern="\\d{1,5}(\\.\\d{1,2})?" aria-label="Write off from: ${l.description}" value="${p.suggestion?.get(l.index) ? (p.suggestion.get(l.index)! / 100).toFixed(2) : ''}" data-testid="write-off-line"></td></tr>`,
  )}</tbody></table>
  <label>Reason (required, up to ${MAX_WRITE_OFF_REASON} characters, kept for you only: the club never sees it)<textarea name="reason" required maxlength="${MAX_WRITE_OFF_REASON}" rows="3"></textarea></label>
  <p class="small">Amounts are as on the invoice (before GST once registered). This issues an adjustment note against ${b.invoice.number} and emails it to the club’s billing contact; the note says “Adjustment to:” and the line, never your reason. A write-off can’t be undone: a mistake needs a new entry. If the club has already paid, refund the difference afterwards.</p>
  <button type="submit">Write off and issue the note</button>
</form></details>`
    : ''
}`;
}

const agreementLabel = (n: number) => versionByNumber(n)?.label ?? `v${n}`;

/** SCRUM-115: the return postage facts the batch page shows (see returnPostageFacts). */
export interface ReturnPostageView {
  acceptedVersion: number | null;
  standard: { cents: number } | { reason: string };
}

/**
 * SCRUM-115: what the invoice form says about return postage, and its fields when the club would pay
 * it (posted, no label, agreement 0.6 or later, if fewer than 2 paddles turn out re-gritted).
 */
function returnPostageFields(b: Batch, rp: ReturnPostageView | undefined): Html | string {
  if (b.method !== 'post') return '';
  if (b.returnLabel) return html`<p class="small">The club included a prepaid return label: no return postage is charged.</p>`;
  const onOld = (rp?.acceptedVersion ?? 0) < RETURN_POSTAGE_FROM_VERSION;
  if (onOld) {
    return html`<p class="flash warn" data-testid="old-agreement-postage">This club ${rp?.acceptedVersion ? html`has accepted agreement ${agreementLabel(rp.acceptedVersion)}` : 'hasn’t accepted an agreement'}, before ${RETURN_POSTAGE_FROM_LABEL}: the return postage is ours even if fewer than ${FREE_RETURN_MIN_REGRITTED} paddles are re-gritted. Send it the latest agreement to change that.</p>`;
  }
  const std = rp && 'cents' in rp.standard ? rp.standard.cents : null;
  return html`<fieldset data-testid="return-postage"><legend>Return postage (agreement 5.3A)</legend>
  <p class="small">Charged only if fewer than ${FREE_RETURN_MIN_REGRITTED} paddles are re-gritted: the club has no return label. ${
    std !== null ? html`The standard price for ${b.paddleCount} ${b.paddleCount === 1 ? 'paddle' : 'paddles'} is <strong>${dollars(std)}</strong>; leave the amount empty to charge that.` : html`The standard price can’t be worked out (${rp && 'reason' in rp.standard ? rp.standard.reason : 'no postcode'}): enter it.`
  }</p>
  <label>Return postage, A$ (optional)<input name="returnPostage" inputmode="decimal" pattern="\\d{1,3}(\\.\\d{1,2})?" autocomplete="off"></label>
  <label>Reason, if it isn’t the standard price<input name="returnPostageReason" maxlength="${MAX_RETURN_POSTAGE_REASON}" autocomplete="off"></label>
</fieldset>`;
}

export function batchPage(ctx: PageContext, b: Batch, today: string, flash?: Flash, emails: BatchEmail[] = [], pays?: BatchPayments, rp?: ReturnPostageView): string {
  const charged = b.paddleCount - b.unchangedCount;
  // SCRUM-115: with every paddle unchanged, the club still owes the return postage (no label, agreement 0.6+).
  const postageOwedIfNone = returnPostageCase({ method: b.method, returnLabel: b.returnLabel, regritted: 0 }, rp?.acceptedVersion ?? null) === 'charged';
  return layout(
    ctx,
    b.reference,
    html`<p><a href="/admin/clubs/${b.clubId}">← ${b.clubName}</a> · <a href="/admin/batches">Open batches</a></p>
${flashBox(flash)}
<h1><span class="ref">${b.reference}</span> ${batchBadge(b)}${overdueBadge(b, today)}</h1>
<dl class="facts">
  <dt>Club</dt><dd><a href="/admin/clubs/${b.clubId}">${b.clubName}</a></dd>
  ${b.status === 'expected'
    ? html`<dt>Posted by the club</dt><dd>${calendarDay(b.postedOn ?? b.collectedOn)}: ${b.paddleCount} ${b.paddleCount === 1 ? 'paddle' : 'paddles'} (their count)</dd>`
    : html`<dt>${b.method === 'post' ? 'Received by post' : 'Picked up'}</dt><dd>${calendarDay(b.collectedOn)}: ${b.paddleCount} ${b.paddleCount === 1 ? 'paddle' : 'paddles'}</dd>`}
  ${b.postedOn && b.status !== 'expected' ? html`<dt>Posted by the club</dt><dd>${calendarDay(b.postedOn)}</dd>` : ''}
  ${b.cancelReason ? html`<dt>Rejected</dt><dd>${b.cancelReason}</dd>` : ''}
  ${b.status === 'expected' ? '' : html`<dt>Turnaround</dt><dd>${b.turnaroundDays ?? TURNAROUND_BUSINESS_DAYS} business days${b.turnaroundDays === null ? ' (the default: recorded before turnarounds were kept)' : ''}${
    expectedBackBy(b) ? `: expected back by ${calendarDay(expectedBackBy(b)!)}` : ''
  }</dd>`}
  ${b.inboundTracking ? html`<dt>Tracking to us</dt><dd>${b.inboundTracking}</dd>` : ''}
  ${b.method === 'post' ? html`<dt>Return label</dt><dd data-testid="return-label-fact">${b.returnLabel ? 'The club included a prepaid return label' : 'None: we post it back'}${
    b.status === 'collected'
      ? html` <form class="inline" method="post" action="/admin/batches/${b.reference}/return-label">${csrfField(ctx)}<input type="hidden" name="returnLabel" value="${b.returnLabel ? 'no' : 'yes'}"><button type="submit" class="secondary">${b.returnLabel ? 'No label after all' : 'The club included one'}</button></form>`
      : ''
  }</dd>` : ''}
  ${b.returnPostageReason ? html`<dt>Return postage changed</dt><dd>${b.returnPostageReason}</dd>` : ''}
  ${b.returnTracking ? html`<dt>Tracking back to the club</dt><dd>${b.returnTracking}</dd>` : ''}
  ${b.returnedOn ? html`<dt>Returned</dt><dd>${calendarDay(b.returnedOn)}</dd>` : ''}
  ${b.unchangedCount ? html`<dt>Unchanged</dt><dd>${b.unchangedCount} not re-gritted (not charged), ${charged} re-gritted</dd>` : ''}
  ${b.invoice ? html`<dt>Invoice</dt><dd><a href="/admin/documents/${b.invoice.number}">${b.invoice.number}</a>, ${dollars(b.invoice.totalCents)}${b.invoice.dueOn ? `, due ${documentDate(b.invoice.dueOn)}` : ', due before the batch goes back'}</dd>` : ''}
</dl>
${
  b.status === 'expected'
    ? html`<details class="action" open><summary>The box arrived</summary>
<form method="post" action="/admin/batches/${b.reference}/arrived">
  ${csrfField(ctx)}
  <label>Arrived on<input type="date" name="arrivedOn" required min="${b.postedOn ?? b.collectedOn}" max="${today}" value="${today}"></label>
  <label>Paddles in the box (1 to ${MAX_BATCH_PADDLES})<input name="paddleCount" required inputmode="numeric" pattern="\\d{1,3}" value="${b.paddleCount}"></label>
  <label>Turnaround: business days to get it back (${TURNAROUND_MIN} to ${TURNAROUND_MAX}; counts from arrival; can’t be changed later)
  <input type="number" name="turnaround" min="${TURNAROUND_MIN}" max="${TURNAROUND_MAX}" step="1" value="${TURNAROUND_BUSINESS_DAYS}" required inputmode="numeric"></label>
  <label class="check"><input type="checkbox" name="returnLabel" value="yes" data-testid="arrival-return-label"> The club included a prepaid return label</label>
  <p class="small">The batch becomes Collected and the club’s contacts are emailed their receipt, as for a batch you record.</p>
  <button type="submit">Confirm it arrived</button>
</form></details>
<details class="action"><summary>It isn’t coming, or wasn’t agreed: reject</summary>
<form method="post" action="/admin/batches/${b.reference}/reject-box">
  ${csrfField(ctx)}
  <label>Reason (the club’s contacts are emailed it as you type it)<textarea name="reason" required maxlength="500" rows="3"></textarea></label>
  <button type="submit" class="danger">Reject and email the club</button>
</form></details>`
    : b.status === 'collected'
    ? html`<details class="action" open><summary>Re-gritted: invoice the club</summary>
<form method="post" action="/admin/batches/${b.reference}/invoice">
  ${csrfField(ctx)}
  <label>Paddles that can’t be re-gritted (unsuitable, returned unchanged, not charged)<input name="unchangedCount" required inputmode="numeric" pattern="\\d{1,3}" value="0"></label>
  ${
    b.method === 'post' && b.paddleCount >= POSTAGE_ALLOWANCE_MIN
      ? html`<label>Postage allowance, A$ (the club’s postage to us; leave empty for the standard cost)<input name="postageAllowance" inputmode="decimal" pattern="\\d{1,3}(\\.\\d{1,2})?" autocomplete="off"></label>
  <p class="small">${b.paddleCount} paddles is ${POSTAGE_ALLOWANCE_MIN} or more, so agreement 5.3 takes the standard cost of the postage off the invoice, as its own line. Left empty, it is Australia Post’s price for this many paddles at the club’s venue postcode (or, with none saved, the postcode ending its billing address) today; if that can’t be worked out, enter it.</p>`
      : b.method === 'post'
        ? html`<p class="small">Fewer than ${POSTAGE_ALLOWANCE_MIN} paddles: no postage is taken off the invoice (agreement 5.3).</p>`
        : ''
  }
  ${returnPostageFields(b, rp)}
  <p class="small">This issues the invoice for the paddles re-gritted, at the club price on today’s terms, and emails it to the club’s billing contact. The club pays before the batch goes back (agreement 7.3). An invoice can’t be edited afterwards: a mistake needs a credit note.</p>
  <button type="submit">Invoice the club</button>
</form></details>
${
  postageOwedIfNone
    ? html`<p class="small" data-testid="postage-owed-note">If every paddle came back unchanged, the club still pays the return postage (no label, agreement 5.3A): invoice it above with all ${b.paddleCount} as unchanged, and the batch goes back once it is paid.</p>`
    : html`<details class="action"><summary>Every paddle came back unchanged: return with no invoice</summary>
<form method="post" action="/admin/batches/${b.reference}/return">
  ${csrfField(ctx)}
  <input type="hidden" name="unchangedCount" value="${b.paddleCount}">
  <label>Returned on<input type="date" name="returnedOn" required min="${b.collectedOn}" max="${today}" value="${today}"></label>
  ${returnTrackingField(b)}
  <button type="submit" class="secondary">Return, nothing to invoice</button>
</form></details>`
}
<form method="post" action="/admin/batches/${b.reference}/cancel">
  ${csrfField(ctx)}
  <button type="submit" class="danger">Cancel this batch</button>
</form>
<p class="small">Cancel only a batch that won’t be returned through us (recorded by mistake, say). Nothing is invoiced.</p>`
    : b.status === 'invoiced'
      ? html`<p class="small">Waiting for payment: the club pays before the batch goes back (agreement 7.3). Record the payment below, or the club can pay by card from its invoice page.</p>`
      : toReturn(b)
        ? html`<details class="action" open><summary>Paid: mark returned</summary>
<form method="post" action="/admin/batches/${b.reference}/return">
  ${csrfField(ctx)}
  <label>Returned on (dropped off or posted)<input type="date" name="returnedOn" required min="${b.collectedOn}" max="${today}" value="${today}"></label>
  ${returnTrackingField(b)}
  <button type="submit">Mark returned</button>
</form></details>`
        : b.status === 'returned' && !b.invoice
          ? html`<p class="small">Every paddle came back unchanged, so there was nothing to invoice.</p>`
          : ''
}
${pays ? paymentsSection(ctx, b, pays, today) : ''}
${pays ? writeOffSection(ctx, b, pays) : ''}
${emailsSection(ctx, emails)}
<form method="post" action="/admin/batches/${b.reference}/notes">
  ${csrfField(ctx)}
  <label>Notes (only you see them)<textarea name="notes" maxlength="${MAX_CLUB_NOTE}" rows="3">${b.notes ?? ''}</textarea></label>
  <button type="submit" class="secondary">Save notes</button>
</form>`,
  );
}
