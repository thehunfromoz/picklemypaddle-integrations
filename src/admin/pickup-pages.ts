/**
 * SCRUM-96: the admin's pickup pages. Pickups lists the requests waiting for an answer and the
 * confirmed ones; a request's page is where it is accepted (date, the window typed, turnaround),
 * rejected with a reason, or cancelled. A club's page lists its own.
 */
import {
  MAX_PICKUP_REASON, MAX_PICKUP_WINDOW, PICKUP_STATUS_LABELS, PICKUP_WINDOW_LABELS, type PickupRequest, type PickupStatus,
} from '../clubs/pickups.js';
import { TURNAROUND_BUSINESS_DAYS, TURNAROUND_MAX, TURNAROUND_MIN } from '../orders/dates.js';
import { MAX_BATCH_PADDLES, MAX_CLUB_NOTE } from '../clubs/clubs.js';
import { calendarDay, html, type Html, when } from './html.js';
import { layout, type Flash, type PageContext } from './pages.js';

const csrfField = (ctx: PageContext) => html`<input type="hidden" name="_csrf" value="${ctx.admin.csrf}">`;
const flashBox = (flash?: Flash) =>
  flash ? html`<p class="flash ${flash.kind}" role="${flash.kind === 'error' ? 'alert' : 'status'}">${flash.text}</p>` : '';

const BADGE: Record<PickupStatus, string> = { requested: ' due', accepted: '', rejected: '', cancelled: '', collected: '' };
/** Admin's own words for the statuses (the club sees PICKUP_STATUS_LABELS). */
const ADMIN_STATUS: Record<PickupStatus, string> = { requested: 'To answer', accepted: 'Confirmed', rejected: 'Rejected', cancelled: 'Cancelled', collected: 'Picked up' };
export const pickupBadge = (s: PickupStatus) => html`<span class="badge${BADGE[s]}">${ADMIN_STATUS[s]}</span>`;

const days = (p: PickupRequest) => p.preferredDays.map(calendarDay).join(', ');
const windows = (p: PickupRequest) => p.windows.map((w) => PICKUP_WINDOW_LABELS[w]).join(', ');
const confirmed = (p: PickupRequest) => (p.pickupOn ? html`${calendarDay(p.pickupOn)}, ${p.pickupWindow ?? ''}` : '—');

/** The requests table (Pickups page, with the club; a club's page, without). */
export function pickupRows(list: PickupRequest[], withClub: boolean): Html {
  return html`<table class="list">
<thead><tr><th scope="col">Request</th>${withClub ? html`<th scope="col">Club</th>` : ''}<th scope="col">Asked</th><th scope="col" class="num">Paddles</th><th scope="col">Days that suit</th><th scope="col">Confirmed for</th><th scope="col">Status</th></tr></thead>
<tbody>${list.map(
    (p) => html`<tr data-testid="pickup-row"><td><a href="/admin/pickups/${p.reference}"><span class="ref">${p.reference}</span></a></td>${
      withClub ? html`<td><a href="/admin/clubs/${p.clubId}">${p.clubName}</a></td>` : ''
    }<td>${when(p.requestedAt)}</td><td class="num">${p.paddleEstimate}</td><td>${days(p)} <span class="small">(${windows(p)})</span></td><td>${confirmed(p)}</td><td>${pickupBadge(p.status)}${
      p.batchReference ? html` <a href="/admin/batches/${p.batchReference}">${p.batchReference}</a>` : ''
    }</td></tr>`,
  )}</tbody></table>`;
}

export function pickupsPage(ctx: PageContext, list: PickupRequest[]): string {
  const toAnswer = list.filter((p) => p.status === 'requested');
  const upcoming = list.filter((p) => p.status === 'accepted');
  return layout(
    ctx,
    'Pickups',
    html`<h1>Pickups</h1>
<p class="small">Requests from clubs’ private pages. Accept with a date and time, or reject with a reason (the club sees it). Older ones are on each club’s page.</p>
<h2>To answer</h2>
${toAnswer.length ? pickupRows(toAnswer, true) : html`<p class="empty">No requests waiting.</p>`}
<h2>Confirmed</h2>
${upcoming.length ? pickupRows(upcoming, true) : html`<p class="empty">No confirmed pickups.</p>`}`,
  );
}

export interface PickupPageExtras {
  /** Agreement 7.5: the club has an invoice unpaid more than 5 business days after it was sent. */
  overdueInvoice: boolean;
  today: string;
}

export function pickupPage(ctx: PageContext, p: PickupRequest, extras: PickupPageExtras, flash?: Flash): string {
  const answer =
    p.status === 'requested'
      ? html`<h2>Answer</h2>
${extras.overdueInvoice ? html`<p class="flash warn" role="status" data-testid="overdue-warning">This club has an invoice still unpaid more than 5 business days after it was sent. Agreement 7.5 lets you pause pickups until it’s paid; you can still accept.</p>` : ''}
<details class="action" open><summary>Accept</summary>
<form method="post" action="/admin/pickups/${p.reference}/accept">
  ${csrfField(ctx)}
  <label>Pickup date<input type="date" name="pickupOn" required min="${extras.today}" value="${p.preferredDays.find((d) => d >= extras.today) ?? ''}"></label>
  <label>Time window, as the club will see it (for example “9:00 to 10:30”)<input name="window" required maxlength="${MAX_PICKUP_WINDOW}" autocomplete="off"></label>
  <label>Turnaround: business days to re-grit and invoice (${TURNAROUND_MIN} to ${TURNAROUND_MAX}; it becomes the batch’s)
  <input type="number" name="turnaround" min="${TURNAROUND_MIN}" max="${TURNAROUND_MAX}" step="1" value="${TURNAROUND_BUSINESS_DAYS}" required inputmode="numeric"></label>
  <button type="submit">Accept and email the club</button>
</form></details>
<details class="action"><summary>Reject</summary>
<form method="post" action="/admin/pickups/${p.reference}/reject">
  ${csrfField(ctx)}
  <label>Reason (the club sees it as you type it; you can suggest other days)<textarea name="reason" required maxlength="${MAX_PICKUP_REASON}" rows="3"></textarea></label>
  <button type="submit" class="danger">Reject and email the club</button>
</form></details>`
      : p.status === 'accepted'
        ? html`<details class="action" open><summary>Picked up: record the batch</summary>
<form method="post" action="/admin/pickups/${p.reference}/collect">
  ${csrfField(ctx)}
  <label>Picked up on<input type="date" name="collectedOn" required max="${extras.today}" value="${p.pickupOn && p.pickupOn <= extras.today ? p.pickupOn : extras.today}"></label>
  <label>Paddles counted with the club (1 to ${MAX_BATCH_PADDLES})<input name="paddleCount" required inputmode="numeric" pattern="\\d{1,3}" value="${p.paddleEstimate}"></label>
  <label>Notes (optional, only you see them)<textarea name="notes" maxlength="${MAX_CLUB_NOTE}" rows="2"></textarea></label>
  <p class="small">This records the batch (picked up, turnaround ${p.turnaroundDays} business days from the pickup) and emails the club’s contacts their receipt.</p>
  <button type="submit">Record the batch</button>
</form></details>
<details class="action"><summary>Cancel this pickup</summary>
<form method="post" action="/admin/pickups/${p.reference}/cancel">
  ${csrfField(ctx)}
  <label>Reason (optional; the club sees it)<textarea name="reason" maxlength="${MAX_PICKUP_REASON}" rows="3"></textarea></label>
  <button type="submit" class="danger">Cancel and email the club</button>
</form></details>`
        : '';
  return layout(
    ctx,
    `Pickup ${p.reference}`,
    html`<p><a href="/admin/pickups">← Pickups</a></p>
${flashBox(flash)}
<h1><span class="ref">${p.reference}</span> ${pickupBadge(p.status)}</h1>
<dl class="facts">
  <dt>Club</dt><dd><a href="/admin/clubs/${p.clubId}">${p.clubName}</a></dd>
  <dt>Asked</dt><dd>${when(p.requestedAt)}</dd>
  <dt>Paddles (their estimate)</dt><dd>${p.paddleEstimate}</dd>
  <dt>Days that suit</dt><dd data-testid="preferred-days">${days(p)}</dd>
  <dt>Times that suit</dt><dd>${windows(p)}</dd>
  <dt>Their note</dt><dd>${p.note ?? '—'}</dd>
  ${p.pickupOn ? html`<dt>Confirmed for</dt><dd data-testid="confirmed-for">${confirmed(p)}</dd><dt>Turnaround</dt><dd>${p.turnaroundDays} business days</dd>` : ''}
  ${p.reason ? html`<dt>${p.status === 'rejected' ? 'Reason given' : 'Cancellation reason'}</dt><dd>${p.reason}</dd>` : ''}
  ${p.batchReference ? html`<dt>Batch</dt><dd><a href="/admin/batches/${p.batchReference}">${p.batchReference}</a></dd>` : ''}
</dl>
<p class="small">The club sees this request on its page as “${PICKUP_STATUS_LABELS[p.status]}”.</p>
${answer}`,
  );
}
